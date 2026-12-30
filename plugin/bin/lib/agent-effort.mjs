import { AGENT_EFFORT_DEFAULTS, agentEffortOption } from './executor-defaults.mjs'
import { variantRefusal } from './lane-model-allowlist.mjs'

export function configuredEffortAgent(input) {
  const type = input?.subagent_type
  if (typeof type !== 'string' || !type.startsWith('workflow-toolbox:')) return null
  const name = type.slice('workflow-toolbox:'.length)
  return Object.hasOwn(AGENT_EFFORT_DEFAULTS, name) ? name : null
}

function invalidEffortMessage(option, value, refusal) {
  // Ask the existing validator for its own known-level guidance, including for Claude's max.
  const guidance = variantRefusal('', 'claude-')
  return `${option}: ignoring effort ${String(value)}; ${refusal} ${guidance}`.replace(/[\r\n]+/g, ' ')
}

export function agentEffortDecision(input, readOption) {
  const name = configuredEffortAgent(input)
  if (!name || Object.hasOwn(input, 'effort')) return null
  const option = agentEffortOption(name)
  const value = readOption(option)
  if (value === AGENT_EFFORT_DEFAULTS[name]) return null
  const refusal = variantRefusal(value, 'claude-')
  if (refusal) return { systemMessage: invalidEffortMessage(option, value, refusal) }
  return { hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    updatedInput: { ...input, effort: value },
  } }
}
