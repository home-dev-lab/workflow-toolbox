#!/usr/bin/env node
import path from 'node:path'
import { TIME_LIMIT_MS, spawnNotices, stopNotices } from './lib/model-fallback-notices.mjs'
import { expandHome, readStdin } from './lib/host/model-fallback-files.mjs'
import { recordGuardEvent } from './lib/guard-journal.mjs'

const started = performance.now()

// WT_MODEL_FALLBACK_CACHE_DEBUG=1 reports how the parent read went (cache hit, bytes range, whether it
// reached the end) on stderr.
const report = (stats) => {
  if (process.env.WT_MODEL_FALLBACK_CACHE_DEBUG === '1') process.stderr.write(`model-fallback-cache ${JSON.stringify(stats)}\n`)
}
const options = { env: process.env, report, expired: () => performance.now() - started >= TIME_LIMIT_MS }

// Nothing is shown to the user; the journal keeps that this agent was not judged.
function recordUnread(evidence, payload, agent) {
  recordGuardEvent({
    guard: 'wt-model-fallback-hook.mjs', decision: 'silent', class: 'time-limit',
    reason: `no time to read the ${evidence.transcript} transcript to its end: this agent was not checked for a model fallback`,
    cwd: payload.cwd, session: payload.session_id, agent, evidence,
  })
}

function print({ lines, unread }, payload, agent, output) {
  if (unread) recordUnread(unread, payload, agent)
  if (lines.length) process.stdout.write(`${JSON.stringify(output(lines.join(' ')))}\n`)
}

function onSubagentStop(payload, parent) {
  const file = expandHome(payload.agent_transcript_path)
  if (!file || !/^agent-[A-Za-z0-9_-]+\.jsonl$/.test(path.basename(file))) return
  const agent = payload.agent_id ?? path.basename(file, '.jsonl')
  print(stopNotices({ file, name: `agent ${agent}`, parent }, options), payload, agent, (systemMessage) => ({ systemMessage }))
}

function onAgentSpawned(payload, parent) {
  const response = payload.tool_response ?? {}
  if (!response.resolvedModel) return
  const agent = response.agentId ?? payload.agent_id ?? 'spawn'
  const spawned = { name: `agent ${agent}`, requested: payload.tool_input?.model ?? null, model: response.resolvedModel.replace(/\[\d+m\]$/, ''), time: new Date().toISOString(), parent }
  print(spawnNotices(spawned, options), payload, agent, (notice) => ({ systemMessage: notice, hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: notice } }))
}

function run(payload) {
  const parent = expandHome(payload.transcript_path)
  if (payload.hook_event_name === 'SubagentStop') onSubagentStop(payload, parent)
  else if (payload.hook_event_name === 'PostToolUse' && ['Agent', 'Task'].includes(payload.tool_name)) onAgentSpawned(payload, parent)
}

try { run(JSON.parse(readStdin())) } catch { /* fail open: transcripts may lag hook delivery */ }
