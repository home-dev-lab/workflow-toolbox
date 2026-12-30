// Shared by model routing, effort resolution, and the options display.
export const AGENT_EFFORT_DEFAULTS = Object.freeze({
  'index-groomer': 'low',
  'opencode-envelope': 'low',
  'opencode-verifier': 'low',
  'fidelity-checker': 'medium',
  'wave-fidelity-checker': 'medium',
  'wave-preparer': 'medium',
  'wt-implementer-opus': 'medium',
  'wt-implementer-sonnet': 'medium',
  'wt-reviewer': 'xhigh',
  leaf: '',
  'leaf-readonly': '',
  lean: '',
})

export const agentEffortOption = (name) => `${name.replaceAll('-', '_')}_effort`

export const COMPONENT_MODEL_DEFAULTS = Object.freeze({
  second_opinion_model: 'gpt-6.3-astra',
  second_opinion_claude_model: 'opus',
  opencode_verify_model: 'openai/gpt-6.1-sol',
  opencode_verify_fallback_model: 'openai/gpt-6.1-sol',
  opencode_envelope_model: 'openai/gpt-6-luna',
  opencode_envelope_fallback_model: 'openai/gpt-6-luna',
  observer_model: 'openai/gpt-6-luna',
  envelope_intercept_model: 'openai/gpt-6-luna',
})

export const PILOT_MODEL_DEFAULTS = Object.freeze({
  pilot: 'opus', pilotHard: 'opus', orchestrator: 'opus',
  sdkPilot: 'opus', sdkPilotHard: 'opus', sdkOrchestrator: 'opus',
})

export const MODEL_VARIANT_CEILINGS = Object.freeze({ 'openai/gpt-5.6-luna': 'xhigh' })
export const CODE_MODEL_VARIANT_PROFILE = /gpt-5\.6-sol/i

// Historical census evidence, not a model selection. Keep the exact statement fingerprint.
export const FIXED_WAIT_MODEL_FINGERPRINT = "packages/build/test/lane-host-state.integration.test.ts:short-deadline:spawnSync timeout: 2000 ms:const result = spawnSync(process.execPath, [launcher, '--dir', worktree, '--model', 'openai/gpt-5.6-luna', '--brief', fifo, '--allow-no-git'], { encoding: 'utf8"

export function executorFamilyForModel(model) {
  if (typeof model !== 'string') return null
  if (/^[^/\s]+\/[^/\s]+$/.test(model)) return 'gpt-lane'
  if (['haiku', 'sonnet', 'opus', 'fable'].includes(model)) return 'claude-sdk'
  return null
}

// The ONE definition of the default external-lane model allow-list. plugin-options.mjs derives the
// lane_models option default from it and lane-model-allowlist.mjs re-exports it; the manifest
// (plugin.json, which cannot import) is held equal by the plugin-options resolver-default lock.
export const DEFAULT_LANE_MODELS = Object.freeze([
  'openai/gpt-5.6-luna',
  'openai/gpt-5.6-terra',
  'openai/gpt-5.6-sol',
  'openai/gpt-6-luna',
  'openai/gpt-6-sol',
  'openai/gpt-6-astra',
  'openai/gpt-6.3-astra',
  'openai/gpt-6.1-sol',
])

export const EXECUTOR_DEFAULTS = Object.freeze({
  'gpt-lane': {
    standard: { critic: 'openai/gpt-6-sol', code: 'openai/gpt-6.1-sol', review: 'openai/gpt-6.3-astra', refutation: 'openai/gpt-6.3-astra' },
    hard: { critic: 'openai/gpt-6.3-astra', code: 'openai/gpt-6.1-sol', review: 'openai/gpt-6.3-astra', refutation: 'openai/gpt-6.3-astra' },
  },
  'claude-sdk': {
    standard: { critic: 'opus', code: 'sonnet', review: 'opus', refutation: 'opus' },
    hard: { critic: 'opus', code: 'opus', review: 'opus', refutation: 'opus' },
  },
})

export const EXECUTOR_VARIANT_BASES = Object.freeze({
  openai: { critic: 'max', code: 'high', review: 'medium', refutation: 'medium' },
  claude: { critic: 'xhigh', code: 'medium', review: 'xhigh', refutation: 'xhigh' },
})
