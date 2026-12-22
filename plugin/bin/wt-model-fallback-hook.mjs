#!/usr/bin/env node
import path from 'node:path'
import { spawnNotices, stopNotices } from './lib/model-fallback-notices.mjs'
import { expandHome, readStdin } from './lib/host/model-fallback-files.mjs'

// WT_MODEL_FALLBACK_CACHE_DEBUG=1 reports how each read went (cache hit, bytes range, whether it
// reached the end) on stderr: model-fallback-cache for the parent, model-fallback-agent for the agent.
const report = (label, stats) => {
  if (process.env.WT_MODEL_FALLBACK_CACHE_DEBUG === '1') process.stderr.write(`${label} ${JSON.stringify(stats)}\n`)
}
const options = { env: process.env, report }

function print({ lines, forget }, output) {
  if (lines.length) process.stdout.write(`${JSON.stringify(output(lines.join(' ')))}\n`)
  forget()
}

function onSubagentStop(payload, parent) {
  const file = expandHome(payload.agent_transcript_path)
  if (!file || !/^agent-[A-Za-z0-9_-]+\.jsonl$/.test(path.basename(file))) return
  const name = `agent ${payload.agent_id ?? path.basename(file, '.jsonl')}`
  print(stopNotices({ file, name, parent }, options), (systemMessage) => ({ systemMessage }))
}

function onAgentSpawned(payload, parent) {
  const response = payload.tool_response ?? {}
  if (!response.resolvedModel) return
  const name = `agent ${response.agentId ?? payload.agent_id ?? 'spawn'}`
  const agent = { name, requested: payload.tool_input?.model ?? null, model: response.resolvedModel.replace(/\[\d+m\]$/, ''), time: new Date().toISOString(), parent }
  print(spawnNotices(agent, options), (notice) => ({ systemMessage: notice, hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: notice } }))
}

function run(payload) {
  const parent = expandHome(payload.transcript_path)
  if (payload.hook_event_name === 'SubagentStop') onSubagentStop(payload, parent)
  else if (payload.hook_event_name === 'PostToolUse' && ['Agent', 'Task'].includes(payload.tool_name)) onAgentSpawned(payload, parent)
}

try { run(JSON.parse(readStdin())) } catch { /* fail open: transcripts may lag hook delivery */ }
