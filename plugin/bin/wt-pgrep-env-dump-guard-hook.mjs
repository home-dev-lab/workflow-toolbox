#!/usr/bin/env node
// Warn by default while precision is measured on real traffic. Explicit
// WT_PGREP_GUARD_MODE=enforce refuses; WT_GUARD_MODE=observe mutes notices.
// Does not cover aliases/functions, generated code, sourced scripts, external shell
// script files, or every shell dialect. This is a bounded text scanner, not a shell.
import { readFileSync } from 'node:fs'
import { runFailOpenHook } from './lib/fail-open-trace.mjs'
import { emitGuardNotice, recordGuardEvent } from './lib/guard-journal.mjs'
import { commandName, simpleCommands } from './lib/command-invocation.mjs'

function readInput() {
  try { return JSON.parse(readFileSync(0, 'utf8')) || {} } catch { return {} }
}

const NOTICE = '[workflow-toolbox pgrep-env-dump guard] A full-listing pgrep/ps can dump ' +
  'exported environment values from process command lines into the transcript. Use ' +
  '`pgrep -f <pattern>` (PIDs only), `pgrep -c -f <pattern>` (count only), or for one ' +
  'already-identified PID: `ps -o args= -p <pid> | cut -c1-120`.'

function pgrepFull(args) {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === '--') break
    if (['--list-full', '--list-name'].includes(arg)) return true
    if (PGREP_VALUES.has(arg)) { index++; continue }
    if (!/^-[^-]/.test(arg)) continue
    const cluster = pgrepCluster(arg)
    if (cluster.full) return true
    if (cluster.value) index++
  }
  return false
}

function pgrepCluster(arg) {
  for (let index = 1; index < arg.length; index++) {
    const flag = arg[index]
    if ('al'.includes(flag)) return { full: true }
    if ('dDPgGsuUtOF'.includes(flag)) return { value: index === arg.length - 1 }
  }
  return {}
}

const PGREP_VALUES = new Set(['--delimiter', '--pid', '--parent', '--pgroup', '--group', '--session',
  '--euid', '--uid', '--terminal', '--older', '--pidfile', '--runstates', '--ns', '--nslist'])
const PS_SELECTORS = new Set(['--ppid', '--sid', '--user', '--User', '--group', '--Group',
  '--tty', '--quick-pid'])
const PS_WIDE = new Set(['--everyone', '--all', '--deselect'])
const COMMAND_FORMAT = /(?:^|[,\s])(?:args|cmd|command)(?=[:=,\s]|$)/
const SINGLE_PID = /^(?:\d+|\$[A-Za-z_]\w*|\$\{[A-Za-z_]\w*\})$/

function psOption(state, arg, value) {
  if (arg.startsWith('--')) return psLongOption(state, arg, value)
  return psCluster(state, arg, value)
}

function psLongOption(state, arg, value) {
  const [option] = arg.split('=')
  const attached = arg.includes('=')
  const argument = attached ? arg.slice(arg.indexOf('=') + 1) : value
  if (option === '--pid') state.pids.push(argument)
  if (option === '--format' || option === '--Format') noteFormat(state, argument)
  if (PS_SELECTORS.has(option) || PS_WIDE.has(option)) state.wide = true
  return !attached && (['--pid', '--format', '--Format', '--sort'].includes(option) || PS_SELECTORS.has(option))
}

function noteFormat(state, value) {
  if (COMMAND_FORMAT.test(value)) state.full = true
}

function bsdCluster(state, arg, value) {
  if (/^[poOUt]/.test(arg)) {
    psValue(state, arg[0], arg.slice(1) || value)
    return arg.length === 1
  }
  if (!/^[a-zA-Z]+$/.test(arg)) return false
  if (/[ax]/.test(arg)) state.wide = true
  if (/[axfw]/.test(arg)) state.full = true
  if (arg.includes('e')) state.environment = true
  return false
}

function psCluster(state, arg, value) {
  if (!/^-[A-Za-z]/.test(arg)) return bsdCluster(state, arg, value)
  for (let index = 1; index < arg.length; index++) {
    const flag = arg[index]
    if ('eAadN'.includes(flag)) state.wide = true
    if ('fFw'.includes(flag)) state.full = true
    if (!'poOCUugGtqsk'.includes(flag)) continue
    const attached = arg.slice(index + 1)
    psValue(state, flag, attached || value)
    return !attached
  }
  return false
}

function psValue(state, flag, value) {
  if (flag === 'p') state.pids.push(value)
  else if ('oO'.includes(flag)) noteFormat(state, value)
  else if (flag !== 'k') state.wide = true
}

function psFull(args) {
  const state = { full: false, wide: false, environment: false, pids: [] }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === '--') break
    if (psOption(state, arg, args[index + 1] || '')) index++
  }
  return psVerdict(state)
}

function psVerdict(state) {
  const single = state.pids.length === 1 && SINGLE_PID.test(state.pids[0]) && !state.wide
  return state.environment || !single && state.full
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
    outcome = refuse ? 'refused' : 'fired'
    decision = refuse ? 'blocked' : 'warned'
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
    /\bps\s+(?:-[A-Za-z]*f|aux\b)/.test(command) || /\bps\s+-o\s+args=/.test(command)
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
