#!/usr/bin/env node
import { readStdinJson } from './lib/host/read-stdin-json.mjs'
import { AGENT_EFFORT_DEFAULTS } from './lib/executor-defaults.mjs'
import { runFailOpenHookAsync } from './lib/fail-open-trace.mjs'

async function main() {
  const input = readStdinJson()
  if (input?.hook_event_name !== 'PreToolUse' || input.tool_name !== 'Agent') return
  const call = input.tool_input
  const type = call?.subagent_type
  if (typeof type !== 'string' || !type.startsWith('workflow-toolbox:')) return
  if (!Object.hasOwn(AGENT_EFFORT_DEFAULTS, type.slice('workflow-toolbox:'.length))) return
  if (Object.hasOwn(call, 'effort')) return
  const { agentEffortDecision } = await import(new URL('./lib/agent-effort.mjs', import.meta.url).href)
  const { resolveWorkflowToolboxOption } = await import(new URL('./lib/plugin-options.mjs', import.meta.url).href)
  const result = agentEffortDecision(call, key => resolveWorkflowToolboxOption(key).value)
  if (result) process.stdout.write(JSON.stringify(result))
}

await runFailOpenHookAsync('wt-agent-effort-hook.mjs', main)
