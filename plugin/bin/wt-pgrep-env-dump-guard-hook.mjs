#!/usr/bin/env node
// Warn by default while precision is measured on real traffic. Explicit
// WT_GUARD_MODE=enforce refuses; observe journals without emitting a notice.
import { readFileSync } from 'node:fs'
import { runFailOpenHook } from './lib/fail-open-trace.mjs'
import { emitGuardNotice, recordGuardEvent } from './lib/guard-journal.mjs'
import { simpleCommands } from './lib/command-invocation.mjs'

function readInput() {
  try { return JSON.parse(readFileSync(0, 'utf8')) || {} } catch { return {} }
}

const NOTICE = '[workflow-toolbox pgrep-env-dump guard] A full-listing pgrep/ps can dump ' +
  'exported environment values from process command lines into the transcript. Use ' +
  '`pgrep -f <pattern>` (PIDs only), `pgrep -c -f <pattern>` (count only), or for one ' +
  'already-identified PID: `ps -o args= -p <pid> | cut -c1-120`.'

function pgrepFull(args) {
  for (const arg of args) {
    if (arg === '--') break
    if (/^-[A-Za-z]+$/.test(arg) && /[al]/.test(arg)) return true
  }
  return false
}

function psFull(args) {
  const hasPid = args.some((arg) => /^-p(?:\d|$)/.test(arg) || /^--pid(?:=|$)/.test(arg))
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === '--') break
    if (['-o', '--format'].includes(arg)) {
      if (!hasPid && /(?:^|,)args(?:=|,|$)/.test(args[++index] || '')) return true
      continue
    }
    if (/^-(?=[A-Za-z]+$)[^f]*f/.test(arg)) return true
    if (/^-?aux[a-z]*$/.test(arg) || /^(?=[a-z]+$)[^e]*e/.test(arg)) return true
  }
  return false
}

function fullListing(words) {
  const command = words[0].split('/').at(-1)
  if (command === 'pgrep') return pgrepFull(words.slice(1))
  return command === 'ps' && psFull(words.slice(1))
}

function journal(input, hit, refuse, command) {
  const mention = /\b(?:pgrep|ps)\b/.test(command)
  let outcome = mention ? 'silent-on-mention' : 'no-match'
  let decision = 'silent'
  if (hit) {
    outcome = refuse ? 'refused' : 'fired'
    decision = refuse ? 'blocked' : 'warned'
  }
  recordGuardEvent({
    guard: 'wt-pgrep-env-dump-guard-hook.mjs',
    decision,
    session: input.session_id, agent: input.agent_id, cwd: input.cwd,
    class: 'full-listing-pgrep-ps', evidence: { outcome },
  })
}

function main() {
  const input = readInput()
  if (input.hook_event_name !== 'PreToolUse' || input.tool_name !== 'Bash') return
  const command = input.tool_input?.command
  if (typeof command !== 'string' || !command) return
  const hit = simpleCommands(command).some(fullListing)
  const refuse = process.env.WT_GUARD_MODE?.trim().toLowerCase() === 'enforce'
  journal(input, hit, refuse, command)
  if (!hit) return
  const hookSpecificOutput = { hookEventName: 'PreToolUse', additionalContext: NOTICE,
    ...(refuse ? { permissionDecision: 'deny', permissionDecisionReason: NOTICE } : {}) }
  emitGuardNotice({ payload: input, stdoutJson: { hookSpecificOutput }, subagentDeny: refuse })
}

runFailOpenHook('wt-pgrep-env-dump-guard-hook.mjs', main)
