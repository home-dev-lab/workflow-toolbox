#!/usr/bin/env node
// Warn by default while precision is measured on real traffic. Explicit
// WT_PGREP_GUARD_MODE=enforce refuses; WT_GUARD_MODE=observe mutes notices.
// Does not cover aliases/functions, generated code, sourced scripts, external shell
// script files, or every shell dialect. This is a bounded text scanner, not a shell.
import { readFileSync } from 'node:fs'
import { runFailOpenHook } from './lib/fail-open-trace.mjs'
import { emitGuardNotice, guardMode, recordGuardEvent } from './lib/guard-journal.mjs'
import { commandName, simpleCommands } from './lib/command-invocation.mjs'

function readInput() {
  try { return JSON.parse(readFileSync(0, 'utf8')) || {} } catch { return {} }
}

const NOTICE = '[workflow-toolbox pgrep-env-dump guard] A full-listing pgrep/ps can dump ' +
  'exported environment values from process command lines into the transcript. Use ' +
  '`pgrep -f <pattern>` (PIDs only), `pgrep -c -f <pattern>` (count only), or for one ' +
  'already-identified PID: `ps -o args= -p <pid> | cut -c1-120`.'

function pgrepFull(args) {
  const flags = new Set()
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === '--') break
    if (PGREP_VALUES.has(arg)) { index++; continue }
    if (pgrepOption(flags, arg)) index++
  }
  return flags.has('a') || flags.has('l') && flags.has('f')
}

function pgrepOption(flags, arg) {
  if (/^--list-f(?:u(?:l(?:l)?)?)?$/.test(arg)) flags.add('a')
  if (arg === '--list-name') flags.add('l')
  if (arg === '--full') flags.add('f')
  if (!/^-[^-]/.test(arg)) return false
  for (let index = 1; index < arg.length; index++) {
    const flag = arg[index]
    if ('alf'.includes(flag)) flags.add(flag)
    if ('dDPgGsuUtOF'.includes(flag)) return index === arg.length - 1
  }
  return false
}

const PGREP_VALUES = new Set(['--delimiter', '--pid', '--parent', '--pgroup', '--group', '--session',
  '--euid', '--uid', '--terminal', '--older', '--pidfile', '--runstates', '--ns', '--nslist'])
const PS_SELECTORS = new Set(['--ppid', '--sid', '--user', '--User', '--group', '--Group', '--tty'])
const PS_WIDE = new Set(['--everyone', '--all', '--deselect'])
const PS_PIDS = new Set(['--pid', '--quick-pid'])
const PS_LONG_VALUES = new Set([...PS_PIDS, ...PS_SELECTORS, '--format', '--Format', '--sort', '--help',
  '--cols', '--columns', '--width', '--rows', '--lines'])
const COMMAND_FORMAT = /(?:^|[,\s])(?:args|cmd|command|environ)(?=[:=,\s]|$)|%a/
const SINGLE_PID = /^\d+$/
const PID_LIST = /^\d+(?:,\d+)*$/
const PS_UNIX_VALUES = 'poOCUugGtqsDk'
const PS_BSD_VALUES = 'poOUtqk'

function psOption(state, arg, value) {
  if (arg.startsWith('--')) return psLongOption(state, arg, value)
  return psCluster(state, arg, value)
}

function psLongOption(state, arg, value) {
  const [option] = arg.split('=')
  const attached = arg.includes('=')
  const argument = attached ? arg.slice(arg.indexOf('=') + 1) : value
  if (PS_PIDS.has(option)) notePid(state, argument)
  if (option === '--format') noteFormat(state, argument)
  if (option === '--Format') state.forced = true
  if (['--help', '--version'].includes(option)) state.help = true
  if (PS_SELECTORS.has(option) || PS_WIDE.has(option)) state.wide = true
  return !attached && PS_LONG_VALUES.has(option)
}

function noteFormat(state, value) {
  state.format = true
  if (!value || /[$`]/.test(value)) state.formatFull = true
  if (value.split(',').some((column) => COMMAND_FORMAT.test(column.split('=')[0]))) state.formatFull = true
}

function bsdCluster(state, arg, value) {
  state.bsd = true
  if (!/^[a-zA-Z]/.test(arg)) { state.wide = true; return false }
  return scanPsCluster(state, arg, value, true)
}

function notePsFlag(state, flag, bsd) {
  if (bsd) {
    if ('axrTpUt'.includes(flag)) state.wide = true
    if (flag === 'e') state.environment = true
    if (flag === 'c') state.names = true
  } else {
    if ('eAadN'.includes(flag)) state.wide = true
    if ('fF'.includes(flag)) state.forced = true
    if (flag === 'E') state.environment = true
  }
}

function psClusterParts(cluster, bsd) {
  for (let index = 0; index < cluster.length; index++) {
    const flag = cluster[index]
    if (!(bsd ? PS_BSD_VALUES : PS_UNIX_VALUES).includes(flag)) continue
    return { flags: cluster.slice(0, index + 1), flag, attached: cluster.slice(index + 1) }
  }
  return { flags: cluster, flag: '', attached: '' }
}

function scanPsCluster(state, cluster, value, bsd) {
  const parts = psClusterParts(cluster, bsd)
  // Infer compatibility BSD flags only from flags, never from their arguments.
  const inferred = bsd || parts.flags.includes('x')
  if (inferred) state.bsd = true
  for (const flag of parts.flags) notePsFlag(state, flag, inferred)
  if (!parts.flag) return false
  psValue(state, parts.flag, parts.attached || value)
  return !parts.attached
}

function psCluster(state, arg, value) {
  if (!/^-[A-Za-z]/.test(arg)) return bsdCluster(state, arg, value)
  const cluster = arg.slice(1)
  // procps accepts the common -aux compatibility spelling as a BSD cluster.
  const bsd = /^(?:au?x|x)[aefhjlmnrsSTuvwx]*$/.test(cluster)
  return scanPsCluster(state, cluster, value, bsd)
}

function notePid(state, value) {
  state.pids.push(value)
  state.pidOperand = true
}

function psValue(state, flag, value) {
  if ('pq'.includes(flag)) notePid(state, value)
  else if (flag === 'o') noteFormat(state, value)
  else if (flag === 'O') state.forced = true
  else if (!'kD'.includes(flag)) state.wide = true
}

function psFull(args) {
  const state = { forced: false, bsd: false, format: false, formatFull: false,
    names: false, help: false, wide: false, environment: false, pids: [], pidOperand: false }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === '--') continue
    if (state.pidOperand && (PID_LIST.test(arg) || /^\$/.test(arg))) { notePid(state, arg); continue }
    state.pidOperand = false
    if (psOption(state, arg, args[index + 1] || '')) index++
  }
  return psVerdict(state)
}

function psVerdict(state) {
  const single = state.pids.length === 1 && SINGLE_PID.test(state.pids[0]) && !state.wide
  const full = state.forced || (state.format ? state.formatFull : state.bsd && !state.names)
  return !state.help && (state.environment || !single && full)
}

function fullListing(words) {
  const command = commandName(words[0])
  if (command === 'pgrep') return pgrepFull(words.slice(1))
  return command === 'ps' && psFull(words.slice(1))
}

function journal(input, hit, refuse, command, unparsed) {
  if (!journalNeeded(hit, unparsed, command)) return
  let outcome = unparsed ? 'unparsed' : 'silent-on-mention'
  let decision = 'silent'
  if (hit && !unparsed) {
    decision = guardMode() === 'observe' ? 'silent' : refuse ? 'blocked' : 'warned'
    outcome = decision === 'blocked' ? 'refused' : 'fired'
  }
  recordGuardEvent({
    guard: 'wt-pgrep-env-dump-guard-hook.mjs',
    decision,
    session: input.session_id, agent: input.agent_id, cwd: input.cwd,
    class: hit ? 'full-listing-pgrep-ps' : 'mention',
    evidence: { outcome, mode: refuse ? 'enforce' : 'warn' },
  })
}

function journalNeeded(hit, unparsed, command) {
  return hit || unparsed || /\b(?:pgrep|ps)\b/.test(command)
}

function legacyMatch(command) {
  return /\bpgrep\s+(?:-[A-Za-z]*[al][A-Za-z]*\s)/.test(command) ||
    /\bps\s+(?:-[A-Za-z]*f|-?aux\b)/.test(command) || /\bps\s+-o\s+args=/.test(command)
}

function classify(command) {
  try { return { hit: simpleCommands(command).some(fullListing), unparsed: false } }
  catch { return { hit: legacyMatch(command), unparsed: true } }
}

function main() {
  const input = readInput()
  if (input.hook_event_name !== 'PreToolUse' || input.tool_name !== 'Bash') return
  const command = input.tool_input?.command
  if (typeof command !== 'string' || !command) return
  const { hit, unparsed } = classify(command)
  const refuse = !unparsed && process.env.WT_PGREP_GUARD_MODE?.trim().toLowerCase() === 'enforce'
  journal(input, hit, refuse, command, unparsed)
  if (!hit) return
  const hookSpecificOutput = { hookEventName: 'PreToolUse', additionalContext: NOTICE,
    ...(refuse ? { permissionDecision: 'deny', permissionDecisionReason: NOTICE } : {}) }
  emitGuardNotice({ payload: input, stdoutJson: { hookSpecificOutput }, subagentDeny: refuse })
}

runFailOpenHook('wt-pgrep-env-dump-guard-hook.mjs', main)
