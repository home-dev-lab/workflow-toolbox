import { platform as runtimePlatform } from 'node:process'
import { claudeExecutorEnv } from './claude-executor-env.mjs'
import { resolveConsent } from './lane-consent-check-core.mjs'
import { resolveRoleVariant } from './lane-model-allowlist.mjs'
import { readWorkflowToolboxPluginOption, readWorkflowToolboxSettingsEnv } from './plugin-options.mjs'
import { resolveModelSetting } from './model-setting-value.mjs'
import { EXECUTOR_DEFAULTS, executorFamilyForModel, HARNESS_MODEL_ALIASES as ALIASES, PILOT_MODEL_DEFAULTS } from './executor-defaults.mjs'

// Owner decision 2026-09-22: every harness and SDK pilot/orchestrator cell runs on Opus. The 0.3.280
// SDK floor makes the alias resolve to Opus 5.5, so hard cards no longer need a separate Fable route.
const DEFAULT_MODELS = PILOT_MODEL_DEFAULTS
const MODEL_KEYS = {
  pilot: ['pilot_model', 'WT_PILOT_MODEL'],
  pilotHard: ['pilot_hard_model', 'WT_PILOT_HARD_MODEL'],
  orchestrator: ['orchestrator_model', 'WT_ORCHESTRATOR_MODEL'],
  sdkPilot: ['sdk_pilot_model', 'WT_SDK_PILOT_MODEL'],
  sdkPilotHard: ['sdk_pilot_hard_model', 'WT_SDK_PILOT_HARD_MODEL'],
  sdkOrchestrator: ['sdk_orchestrator_model', 'WT_SDK_ORCHESTRATOR_MODEL'],
}

// A pilot's model is always a HARNESS alias (or a full claude-* id). A GPT pilot is not a
// different runner: it is the same alias launched under a profile whose env remaps it —
// `ANTHROPIC_DEFAULT_SONNET_MODEL=gpt-5.6-terra` behind a local proxy is how GPT sessions run on
// the owner's machines (Frederic, wt-suite #1536, 2026-09-09). So a raw provider model in a
// WT_*_MODEL key is refused with THAT remedy, and the resolver reports the EFFECTIVE model the
// profile will actually run, so the spawn line never claims "sonnet" about a terra pilot.
const GPT_PILOT_MESSAGE =
  'a raw provider model is not a harness model: keep the alias (sonnet, opus, fable) and remap it in the profile env with ANTHROPIC_DEFAULT_<ALIAS>_MODEL, the way GPT sessions run here'

function remapKey(alias) {
  return `ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`
}

/** The model a harness alias resolves to under this env/settings profile, with its provenance. */
export function effectiveModel(value, { env = {}, settingsEnv = {} } = {}) {
  if (!ALIASES.includes(value)) return { effective: value, remappedBy: null }
  const key = remapKey(value)
  for (const [bag, name] of [[env, 'env'], [settingsEnv, 'settings']]) {
    const mapped = bag[key]
    if (typeof mapped === 'string' && mapped.trim()) return { effective: mapped.trim(), remappedBy: `${key} (${name})` }
  }
  return { effective: value, remappedBy: null }
}

export function assertHarnessModel(value) {
  if (
    typeof value !== 'string'
    || !value
    || !ALIASES.includes(value)
    && !value.startsWith('claude-')
  ) {
    throw new Error(`${GPT_PILOT_MESSAGE}; refused model value: ${String(value)}`)
  }
  return value
}

export function assertHarnessAlias(value) {
  if (!ALIASES.includes(value)) throw new Error(`executor Claude override must be a harness model alias (${ALIASES.join(', ')}); refused model value: ${String(value)}`)
  return value
}

function resolveModelInput(plugin, key, env, settingsEnv, fallback) {
  return resolveModelSetting({ plugin, key, env, settingsEnv, fallback })
}

export function resolvePilotModels({ env = {}, settingsEnv = readWorkflowToolboxSettingsEnv(env), readPluginOption = readWorkflowToolboxPluginOption } = {}) {
  return Object.fromEntries(
    Object.entries(MODEL_KEYS).map(([role, [option, key]]) => {
      const plugin = readPluginOption(option, { env })
      const { value, source } = resolveModelInput(plugin, key, env, settingsEnv, DEFAULT_MODELS[role])
      assertHarnessModel(value)
      const effective = effectiveModel(value, { env, settingsEnv })
      return [role, { value, source, ...effective, variant: resolveRoleVariant(role, effective.effective, { env, settingsEnv, readPluginOption }) }]
    }),
  )
}

const EXECUTOR_KEYS = {
  critic: ['executor_critic_model', 'WT_EXECUTOR_CRITIC_MODEL'],
  code: ['executor_code_model', 'WT_EXECUTOR_CODE_MODEL'],
  review: ['executor_review_model', 'WT_EXECUTOR_REVIEW_MODEL'],
  refutation: ['executor_refutation_model', 'WT_EXECUTOR_REFUTATION_MODEL'],
}
function resolveExecutorModel(role, selected, consent) {
  const family = executorFamilyForModel(selected.value)
  if (!family) throw new Error(`executor ${role} model ${String(selected.value)} from ${selected.source}: expected a provider model (provider/model) or harness model alias (${ALIASES.join(', ')})`)
  if (family === 'gpt-lane' && consent !== 'true') {
    throw new Error(`executor ${role} model ${selected.value} from ${selected.source}: consent outcome ${consent}; grant lane consent or use a harness model alias`)
  }
  return family
}

function isClaudeModel(model) {
  const id = String(model).toLowerCase()
  return ALIASES.includes(id) || /(?:^|[/.:])claude-/.test(id)
}

export function executorEffectiveModel(alias, launchEnv, platform = runtimePlatform) {
  if (!ALIASES.includes(alias)) return { effective: alias, remappedBy: null }
  const key = remapKey(alias)
  const hits = Object.entries(launchEnv).filter(([name, value]) =>
    (platform === 'win32' ? name.toUpperCase() : name) === key && typeof value === 'string' && value.trim())
  const [name, value] = hits.find(([, mapped]) => !isClaudeModel(mapped.trim())) ?? hits[0] ?? []
  return name ? { effective: value.trim(), remappedBy: name } : { effective: alias, remappedBy: null }
}

export function assertClaudeExecutorModel(role, alias, env, { platform = runtimePlatform, source = 'arguments' } = {}) {
  const resolved = executorEffectiveModel(alias, claudeExecutorEnv(env, platform, { warn: () => {} }), platform)
  if (!isClaudeModel(resolved.effective)) {
    throw new Error(`executor ${role} model ${alias} from ${source} resolves to non-Claude model ${resolved.effective} via ${resolved.remappedBy}; use a Claude profile remap or select an explicit provider/model executor with lane consent`)
  }
  return resolved
}

function resolveExecutorEffectiveModel(role, selected, family, { env, settingsEnv, platform }) {
  if (family !== 'claude-sdk') return { effective: selected.value, remappedBy: null }
  const resolved = assertClaudeExecutorModel(role, selected.value, { ...env, ...settingsEnv }, { platform, source: selected.source })
  if (resolved.remappedBy) resolved.remappedBy = `${resolved.remappedBy} (${Object.hasOwn(settingsEnv, resolved.remappedBy) ? 'settings' : 'env'})`
  return resolved
}

export function resolveExecutorProfile({ worktree, route, hard = false, env = {}, settingsEnv = readWorkflowToolboxSettingsEnv(env), platform = runtimePlatform, resolveConsentImpl = resolveConsent, readPluginOption = readWorkflowToolboxPluginOption }) {
  if (!['LITE', 'FULL'].includes(route)) throw new Error(`unknown executor route: ${String(route)}`)
  const consent = resolveConsentImpl(worktree, env).outcome
  const executor = consent === 'true' ? 'gpt-lane' : 'claude-sdk'
  const defaults = EXECUTOR_DEFAULTS[executor][hard ? 'hard' : 'standard']
  const resolved = Object.fromEntries(Object.entries(EXECUTOR_KEYS).map(([role, [option, key]]) => {
    const plugin = readPluginOption(option, { env })
    const selected = resolveModelInput(plugin, key, env, settingsEnv, defaults[role])
    const family = resolveExecutorModel(role, selected, consent)
    const effective = resolveExecutorEffectiveModel(role, selected, family, { env, settingsEnv, platform })
    return [role, { value: selected.value, source: selected.source, family, ...effective, variant: resolveRoleVariant(role, selected.value, { env, settingsEnv, readPluginOption }) }]
  }))
  return {
    executor,
    executors: Object.fromEntries(Object.entries(resolved).map(([role, model]) => [role, model.family])),
    models: Object.fromEntries(Object.entries(resolved).map(([role, model]) => [role, model.value])),
    modelSources: Object.fromEntries(Object.entries(resolved).map(([role, model]) => [role, model.source])),
    effectiveModels: Object.fromEntries(Object.entries(resolved).map(([role, model]) => [role, model.effective])),
    modelRemappedBy: Object.fromEntries(Object.entries(resolved).map(([role, model]) => [role, model.remappedBy])),
    variants: Object.fromEntries(Object.entries(resolved).map(([role, model]) => [role, model.variant.value])),
    variantOrigins: Object.fromEntries(Object.entries(resolved).map(([role, model]) => [role, model.variant.origin])),
  }
}
