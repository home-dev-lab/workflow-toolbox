import { readWorkflowToolboxPluginOption, resolveWorkflowToolboxOption } from './plugin-options.mjs'
import { CODE_MODEL_VARIANT_PROFILE, DEFAULT_LANE_MODELS, EXECUTOR_VARIANT_BASES, MODEL_VARIANT_CEILINGS } from './executor-defaults.mjs'

export { DEFAULT_LANE_MODELS }

// Aide-memoire kept up to date with variants we have verified; never an authority on what providers expose.
const KNOWN_VARIANTS = Object.freeze(['none', 'low', 'medium', 'high', 'xhigh', 'max'])
const CLAUDE_MODEL = /^(?:opus|sonnet|haiku|fable|claude-)/i

// Owner decisions: hard pilots run at high, pilots and the harness orchestrator at medium (2026-09-20),
// implementation at medium (2026-09-24). The SDK orchestrator keeps high.
// Executor role bases split by model family: openai/* uses the 2026-09-26 GPT table
// (critic max, code high, review/refutation medium); every non-openai provider gets
// the Claude bases (critic/review/refutation xhigh, code medium). Pilot bases are unchanged.
const VARIANT_ROLES = Object.freeze({
  pilot: ['pilot_variant', 'WT_PILOT_VARIANT', 'medium'],
  pilotHard: ['pilot_hard_variant', 'WT_PILOT_HARD_VARIANT', 'high'],
  orchestrator: ['orchestrator_variant', 'WT_ORCHESTRATOR_VARIANT', 'medium'],
  sdkPilot: ['sdk_pilot_variant', 'WT_SDK_PILOT_VARIANT', 'medium'],
  sdkPilotHard: ['sdk_pilot_hard_variant', 'WT_SDK_PILOT_HARD_VARIANT', 'high'],
  sdkOrchestrator: ['sdk_orchestrator_variant', 'WT_SDK_ORCHESTRATOR_VARIANT', 'high'],
  critic: ['executor_critic_variant', 'WT_EXECUTOR_CRITIC_VARIANT'],
  code: ['executor_code_variant', 'WT_EXECUTOR_CODE_VARIANT'],
  review: ['executor_review_variant', 'WT_EXECUTOR_REVIEW_VARIANT'],
  refutation: ['executor_refutation_variant', 'WT_EXECUTOR_REFUTATION_VARIANT'],
})

export function variantRefusal(variant, model) {
  if (variant === 'max' && CLAUDE_MODEL.test(model)) return `wt-lane: Refused: model ${model}: max is never used on Claude; use xhigh.`
  if (KNOWN_VARIANTS.includes(variant)) return ceilingRefusal(variant, model)
  return `wt-lane: Refused: variant ${variant} is unknown for model ${model}; known variants: ${KNOWN_VARIANTS.join(', ')}. Choose a known variant, or pass --allow-unknown-variant to force it and leave an audit trace.`
}

function ceilingRefusal(variant, model) {
  const ceiling = MODEL_VARIANT_CEILINGS[model.toLowerCase()]
  if (!ceiling || KNOWN_VARIANTS.indexOf(variant) <= KNOWN_VARIANTS.indexOf(ceiling)) return null
  return `wt-lane: Refused: variant ${variant} is above the ${ceiling} ceiling for model ${model}; choose a supported variant.`
}

export function resolveRoleVariant(role, model, { env = process.env, settingsEnv = {}, readPluginOption = readWorkflowToolboxPluginOption } = {}) {
  const definition = VARIANT_ROLES[role]
  if (!definition) throw new Error(`unknown variant role: ${String(role)}`)
  if (typeof model !== 'string' || !model.trim()) throw new Error(`executor role ${role}: model is required`)
  const [option, envKey, pilotBase] = definition
  const base = roleVariantBase(pilotBase, role, model)
  const plugin = readPluginOption(option, { env })
  const override = roleVariantOverride(plugin, envKey, env, settingsEnv, model)
  if (override) return override
  return roleVariantDefault(role, model, base)
}

function roleVariantBase(pilotBase, role, model) {
  return pilotBase ?? EXECUTOR_VARIANT_BASES[/^openai\//i.test(model) ? 'openai' : 'claude'][role]
}

function roleVariantOverride(plugin, envKey, env, settingsEnv, model) {
  for (const [bag, source] of [[plugin.present && plugin.value ? { [envKey]: plugin.value } : {}, 'plugin option'], [env, 'env'], [settingsEnv, 'settings']]) {
    if (!Object.prototype.hasOwnProperty.call(bag, envKey)) continue
    const value = bag[envKey]
    if (typeof value !== 'string' || !value.trim()) throw new Error(`${envKey} must be a non-empty variant name`)
    const variant = value.trim()
    const refusal = variantRefusal(variant, model) ?? ceilingRefusal(variant, model)
    if (refusal) throw new Error(refusal)
    return { value: variant, origin: 'override', source, forced: false }
  }
  return null
}

function roleVariantDefault(role, model, base) {
  // Forced xhigh is kept ONLY for gpt-5.6-sol, where it was measured; gpt-6-sol code now falls
  // through to the role base ('high', owner table 2026-09-26).
  if (role === 'code' && CODE_MODEL_VARIANT_PROFILE.test(model)) return { value: 'xhigh', origin: 'model profile', source: 'profile', forced: false }
  const ceiling = MODEL_VARIANT_CEILINGS[model.toLowerCase()]
  if (ceiling && KNOWN_VARIANTS.indexOf(base) > KNOWN_VARIANTS.indexOf(ceiling)) {
    return { value: ceiling, origin: `role base (clamped from ${base})`, source: 'profile', forced: false }
  }
  return { value: base, origin: 'role base', source: 'profile', forced: false }
}

export function resolveLaneModelAllowlist({ env = process.env } = {}) {
  const configured = resolveWorkflowToolboxOption('lane_models', { env }).value.trim()
  if (!configured) return [...DEFAULT_LANE_MODELS]
  return [...new Set(configured.split(/[\s,]+/).filter(Boolean))]
}

export function laneModelRefusal(model, options) {
  const allowed = resolveLaneModelAllowlist(options)
  if (allowed.includes(model)) return null
  return `wt-lane: Refused: model ${model} is not in the lane model allow-list (${allowed.join(', ')}); set WT_LANE_MODELS to the full list to allow (it replaces the default).`
}
