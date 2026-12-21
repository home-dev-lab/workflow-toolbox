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
const PS_VALUES = new Set(['-C', '-u', '-U', '-g', '-G', '-t', '-q', '-s', '-k', '--sort', '--ppid', '--sid'])
const COMMAND_FORMAT = /(?:^|,)(?:args|cmd|command)(?:=|,|$)/
const SINGLE_PID = /^(?:\d+|\$[A-Za-z_]\w*|\$\{[A-Za-z_]\w*\})$/

function psOption(state, arg, value) {
  if (/^(?:-p|--pid)$/.test(arg)) { state.pids.push(value); return true }
  if (/^(?:-p.+|--pid=)/.test(arg)) { state.pids.push(arg.replace(/^(?:-p|--pid=)/, '')); return false }
  if (PS_VALUES.has(arg)) return true
  if (arg === '--format') { noteFormat(state, value); return true }
  if (arg.startsWith('--format=')) { noteFormat(state, arg.slice(9)); return false }
  return psCluster(state, arg, value)
}

function noteFormat(state, value) {
  if (COMMAND_FORMAT.test(value)) state.full = true
}

function bsdCluster(state, arg) {
  if (state.bsdSeen || !/^[a-zA-Z]+$/.test(arg)) return
  state.bsdSeen = true
  if (/[ax]/.test(arg)) state.wide = true
  if (/[ef]/.test(arg)) state.full = true
}

function psCluster(state, arg, value) {
  bsdCluster(state, arg)
  if (!/^-[A-Za-z]/.test(arg)) return false
  const flags = arg.slice(1).split('o')[0]
  if (/[eA]/.test(flags)) state.wide = true
  if (/[fF]/.test(flags)) state.full = true
  if (arg.includes('o')) {
    const format = arg.slice(arg.indexOf('o') + 1)
    noteFormat(state, format || value)
    return !format
  }
  return false
}

function psFull(args) {
  const state = { full: false, wide: false, bsdSeen: false, pids: [] }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === '--') break
    if (psOption(state, arg, args[index + 1] || '')) index++
  }
  return psVerdict(state)
}

function psVerdict(state) {
  const single = state.pids.length === 1 && SINGLE_PID.test(state.pids[0]) && !state.wide
  return !single && (state.full || state.wide && state.bsdSeen || state.pids.length > 0)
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
