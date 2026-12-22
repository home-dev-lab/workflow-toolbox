#!/usr/bin/env node
import path from 'node:path'
import { modelWarnings, requestedFromMeta } from './lib/model-fallback-core.mjs'
import { CALL_BYTES, MIN_PARENT_BYTES, cachedTargets, cachedTranscript } from './lib/model-fallback-cache.mjs'
import { expandHome, readStdin } from './lib/host/model-fallback-files.mjs'

// WT_MODEL_FALLBACK_CACHE_DEBUG=1 reports how each read went (cache hit, bytes range, whether it
// reached the end) on stderr: model-fallback-cache for the parent, model-fallback-agent for the agent.
const report = (label, stats) => {
  if (process.env.WT_MODEL_FALLBACK_CACHE_DEBUG === '1') process.stderr.write(`${label} ${JSON.stringify(stats)}\n`)
}

function fallbackTargets(file, usedBytes = 0) {
  const maxBytes = Math.max(MIN_PARENT_BYTES, CALL_BYTES - usedBytes)
  return file ? cachedTargets(file, { maxBytes, onStats: (stats) => report('model-fallback-cache', stats) }).fallbacks : []
}

function agentResult(file) {
  let bytes = 0
  const onStats = (stats) => { bytes = (stats.end ?? 0) - (stats.start ?? 0); report('model-fallback-agent', stats) }
  return { result: cachedTranscript(file, { requested: requestedFromMeta(file), onStats }), bytes }
}

function onSubagentStop(payload, parent) {
  const file = expandHome(payload.agent_transcript_path)
  if (!file || !/^agent-[A-Za-z0-9_-]+\.jsonl$/.test(path.basename(file))) return
  const { result, bytes } = agentResult(file)
  if (result.unknown) return
  const warnings = modelWarnings(result, { name: `agent ${payload.agent_id ?? path.basename(file, '.jsonl')}`, fallbacks: [...result.fallbacks, ...fallbackTargets(parent, bytes)] })
  if (warnings.length) process.stdout.write(`${JSON.stringify({ systemMessage: warnings.join(' ') })}\n`)
}

function onAgentSpawned(payload, parent) {
  const response = payload.tool_response ?? {}
  if (!response.resolvedModel) return
  const requested = payload.tool_input?.model ?? null
  const tracker = { requested, runs: [{ model: response.resolvedModel.replace(/\[\d+m\]$/, ''), calls: 1, time: new Date().toISOString() }], fallbacks: [], refusals: [], unknown: false, env: process.env }
  const warnings = modelWarnings(tracker, { name: `agent ${response.agentId ?? payload.agent_id ?? 'spawn'}`, fallbacks: fallbackTargets(parent) })
  if (!warnings.length) return
  const notice = warnings.join(' ')
  process.stdout.write(`${JSON.stringify({ systemMessage: notice, hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: notice } })}\n`)
}

function run(payload) {
  const parent = expandHome(payload.transcript_path)
  if (payload.hook_event_name === 'SubagentStop') onSubagentStop(payload, parent)
  else if (payload.hook_event_name === 'PostToolUse' && ['Agent', 'Task'].includes(payload.tool_name)) onAgentSpawned(payload, parent)
}

try { run(JSON.parse(readStdin())) } catch { /* fail open: transcripts may lag hook delivery */ }
