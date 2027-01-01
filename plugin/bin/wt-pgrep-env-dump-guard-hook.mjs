#!/usr/bin/env node
// Warn by default while precision is measured on real traffic. Explicit
// WT_PGREP_GUARD_MODE=enforce refuses; WT_GUARD_MODE=observe mutes notices.
// Does not cover aliases/functions, generated code, sourced scripts, external shell
// script files, or every shell dialect. This is a bounded text scanner, not a shell.
import { readFileSync } from 'node:fs'
import { runFailOpenHook } from './lib/fail-open-trace.mjs'
import { emitGuardNotice, guardMode, recordGuardEvent } from './lib/guard-journal.mjs'
import { commandName, simpleCommands } from './lib/command-invocation.mjs'
import { joinsPids, listingEnvironmentOverride, safePgrep, safePs } from './lib/process-listing-safe.mjs'

function readInput() {
  try { return JSON.parse(readFileSync(0, 'utf8')) || {} } catch { return {} }
}

const NOTICE = '[workflow-toolbox pgrep-env-dump guard] This command is outside the known-safe ' +
  'pgrep/ps forms (or could not be parsed). A full listing can dump ' +
  'exported environment values from process command lines into the transcript. Use ' +
  '`pgrep -f <pattern>` (PIDs only), `pgrep -c -f <pattern>` (count only), or for one ' +
  'already-identified PID: `ps -o comm= -p <pid>` (process identification). A literal `ps -o` field ' +
  'list without process arguments, such as `ps -eo pid,etime,comm`, is accepted for any selection.'

function fullListing(words, override, joinedPids) {
  // Unknown executable expansions are not evidence of a process-listing command.
  if (/[$`]/.test(words[0])) return false
  const command = commandName(words[0])
  if (!['ps', 'pgrep'].includes(command)) return false
  if (override) return true
  if (command === 'pgrep') return !safePgrep(words)
  return !safePs(words, { joinedPids })
}

function journal(input, hit, refuse, command, unparsed) {
  if (!journalNeeded(hit, unparsed, command)) return
  let outcome = 'silent-on-mention'
  let decision = 'silent'
  if (hit) {
    decision = refusalDecision(refuse)
    outcome = decision === 'blocked' ? 'refused' : 'fired'
  }
  recordGuardEvent({
    guard: 'wt-pgrep-env-dump-guard-hook.mjs',
    decision,
    session: input.session_id, agent: input.agent_id, cwd: input.cwd,
    class: hit ? 'full-listing-pgrep-ps' : 'mention',
    evidence: { outcome, mode: refuse ? 'enforce' : 'warn', ...(unparsed ? { unparsed: 'yes' } : {}) },
  })
}

function refusalDecision(refuse) {
  if (guardMode() === 'observe') return 'silent'
  return refuse ? 'blocked' : 'warned'
}

function journalNeeded(hit, unparsed, command) {
  return hit || unparsed || /\b(?:pgrep|ps)\b/.test(command)
}

function classify(command) {
  try { return { hit: listingHit(simpleCommands(command, 0, 'guard')), unparsed: false } }
  catch { return { hit: true, unparsed: true } }
}

function listingHit(commands) {
  let override = process.env.PS_FORMAT !== undefined || process.env.PS_PERSONALITY !== undefined
  let joinedPids = false
  for (const words of commands) {
    override ||= listingEnvironmentOverride(words)
    if (fullListing(words, override, joinedPids)) return true
    joinedPids ||= commandName(words[0]) === 'pgrep' && joinsPids(words)
  }
  return false
}

function main() {
  const input = readInput()
  if (input.hook_event_name !== 'PreToolUse' || input.tool_name !== 'Bash') return
  const command = input.tool_input?.command
  if (typeof command !== 'string' || !command) return
  const { hit, unparsed } = classify(command)
  const refuse = process.env.WT_PGREP_GUARD_MODE?.trim().toLowerCase() === 'enforce'
  journal(input, hit, refuse, command, unparsed)
  if (!hit) return
  const hookSpecificOutput = { hookEventName: 'PreToolUse', additionalContext: NOTICE,
    ...(refuse ? { permissionDecision: 'deny', permissionDecisionReason: NOTICE } : {}) }
  emitGuardNotice({ payload: input, stdoutJson: { hookSpecificOutput }, subagentDeny: refuse })
}

runFailOpenHook('wt-pgrep-env-dump-guard-hook.mjs', main)
