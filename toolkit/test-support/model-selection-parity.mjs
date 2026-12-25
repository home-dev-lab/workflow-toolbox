import assert from 'node:assert/strict'
import { writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { historicalModule } from './model-selection-history.mjs'
import { entryPointModels, profileModels, selectionRuntime } from './model-entry-selections.mjs'

const before = { ...await historicalModule('lib/lane-model-allowlist.mjs'), ...await historicalModule('wt-opencode-verify.mjs') }
const variants = await import('../../plugin/bin/lib/lane-model-allowlist.mjs')
const verifier = await import('../../plugin/bin/wt-opencode-verify.mjs')

export const DECLARED_DEFAULT_CHANGES = Object.freeze({
  verifier: ['openai/gpt-6-sol', 'openai/gpt-6.1-sol'],
  verifierRetry: ['openai/gpt-6-sol', 'openai/gpt-6.1-sol'],
  observer: ['openai/gpt-5.4', 'openai/gpt-6-luna'],
  intercept: ['openai/gpt-5.4', 'openai/gpt-6-luna'],
  directoryProbe: ['openai/gpt-5', 'openai/gpt-6-luna'],
  secondOpinion: ['gpt-6-astra', 'gpt-6.3-astra'],
  'true.true.critic': ['openai/gpt-6-astra', 'openai/gpt-6.3-astra'],
  'true.false.review': ['openai/gpt-6-astra', 'openai/gpt-6.3-astra'],
  'true.true.review': ['openai/gpt-6-astra', 'openai/gpt-6.3-astra'],
  'true.false.refutation': ['openai/gpt-6-astra', 'openai/gpt-6.3-astra'],
  'true.true.refutation': ['openai/gpt-6-astra', 'openai/gpt-6.3-astra'],
  'sdkWake.review': ['openai/gpt-6-astra', 'openai/gpt-6.3-astra'],
  'sdkWake.refutation': ['openai/gpt-6-astra', 'openai/gpt-6.3-astra'],
  'orchestrator.variant': ['high', 'medium'],
})

// A role's details also hold its effort: a declared effort change is checked on its own pair, then everything
// else in the details must still be equal.
function withDeclaredVariant(site, oldValue, newValue) {
  const variantSite = site.replace(/\.details$/, '.variant')
  if (variantSite === site || !DECLARED_DEFAULT_CHANGES[variantSite]) return newValue
  assertDeclaredSelection(variantSite, oldValue.variant.value, newValue.variant.value)
  return { ...newValue, variant: { ...newValue.variant, value: oldValue.variant.value } }
}

export function assertDeclaredSelection(site, oldValue, newValue) {
  const expected = DECLARED_DEFAULT_CHANGES[site]
  if (expected) assert.deepEqual([oldValue, newValue], expected, `${site}: default change must match its declaration`)
  else assert.deepEqual(withDeclaredVariant(site, oldValue, newValue), oldValue, `${site}: undeclared default change`)
}

function recorded(run) {
  const trace = []
  const watch = (value, label) => new Proxy(value, {
    get(target, key, receiver) { trace.push(`${label}:get:${String(key)}`); return Reflect.get(target, key, receiver) },
    getOwnPropertyDescriptor(target, key) { trace.push(`${label}:own:${String(key)}`); return Reflect.getOwnPropertyDescriptor(target, key) },
  })
  try { return { value: run(trace, watch), trace } }
  catch (error) { return { error: { name: error.name, message: error.message }, trace } }
}

function variantCase(run, role, model, plugin, envValue, settingsValue) {
  return recorded((trace, watch) => {
    const key = `WT_${role === 'code' || role === 'critic' || role === 'review' || role === 'refutation' ? `EXECUTOR_${role.toUpperCase()}` : 'PILOT'}_VARIANT`
    const bag = value => value === undefined ? {} : { [key]: value }
    return run(role, model, { env: watch(bag(envValue), 'env'), settingsEnv: watch(bag(settingsValue), 'settings'),
      readPluginOption(option) { trace.push(`plugin:${option}`); return watch(plugin, 'plugin') } })
  })
}

function compareVariants(current) {
  let count = 0
  for (const role of ['code', 'critic', 'review', 'refutation', 'pilot', 'unknown']) {
    for (const model of ['openai/gpt-5.6-sol', 'openai/gpt-5.6-luna', 'openai/custom', 'opus', '', null]) {
      for (const plugin of [{ present: false }, { present: true, value: 'medium' }, { present: true, value: '' }]) {
        for (const env of [undefined, '', 'high', 'max', 'invalid', 1]) {
          for (const settings of [undefined, 'low']) {
            assert.deepEqual(variantCase(current, role, model, plugin, env, settings), variantCase(before.resolveRoleVariant, role, model, plugin, env, settings), 'variant extraction must preserve outputs, errors and property-read order')
            count++
          }
        }
      }
    }
  }
  return count
}

function compareArgs(current, configDir) {
  const prefix = ['--dir', '/synthetic', '--id', 'one', '--stdin']
  const cases = [[], prefix, ['--dir'], ['--unknown'], [...prefix, '--task-file', 'task'], [...prefix, '--model'],
    ...['--dir', '--task-file', '--id', '-m', '--model', '--fallback-model', '--variant'].flatMap(flag => [
      [...prefix, flag, 'synthetic/custom'], [...prefix, flag], [...prefix, flag, '', flag, 'synthetic/second'],
    ])]
  let count = 0
  for (const argv of cases) {
    for (const model of [undefined, '', 'synthetic/legacy']) {
      const run = fn => recorded((_trace, watch) => fn(watch(argv, 'argv'), watch({ CLAUDE_CONFIG_DIR: configDir, OPENCODE_MODEL: model }, 'env')))
      const oldResult = run(before.parseArgs), newResult = run(current)
      if (oldResult.value && newResult.value && usesVerifierDefault(argv, model)) {
        assertDeclaredSelection('verifier', oldResult.value.model, newResult.value.model)
        oldResult.value.model = newResult.value.model
      }
      // Resolution adds settings reads; compare parser outputs/errors separately from variant traces.
      assert.deepEqual({ value: newResult.value, error: newResult.error }, { value: oldResult.value, error: oldResult.error }, 'argument selection must preserve outputs and errors except declared defaults')
      count++
    }
  }
  return count
}

function usesVerifierDefault(argv, legacy) {
  if (legacy) return false
  return !argv.includes('-m') && !argv.includes('--model') || ['-m', '--model'].includes(argv.at(-1))
}

export function compareModelSelection(configDir, current = {}) {
  return { variants: compareVariants(current.resolveRoleVariant ?? variants.resolveRoleVariant),
    arguments: compareArgs(current.parseArgs ?? verifier.parseArgs, configDir) }
}

export const COMPONENT_SELECTION_OPTIONS = Object.freeze({
  opencode_verify_model: 'verifier', opencode_verify_fallback_model: 'verifierRetry',
  opencode_envelope_model: 'envelope', opencode_envelope_fallback_model: 'envelopeRetry',
  observer_model: 'observer', envelope_intercept_model: 'intercept',
  second_opinion_model: 'secondOpinion', second_opinion_claude_model: 'claudeOpinion',
})

function compareSelections(oldModels, newModels, configured = {}) {
  assert.deepEqual(Object.keys(newModels).sort(), Object.keys(oldModels).sort(), 'selection call sites must remain closed')
  for (const [site, oldModel] of Object.entries(oldModels)) {
    if (site in configured) assert.equal(newModels[site], configured[site], `${site}: configured selection must reach the entry point`)
    else assertDeclaredSelection(site, oldModel, newModels[site])
  }
  return Object.keys(oldModels).length
}

export async function historicalEntryPointModels(env, inputs) {
  return entryPointModels(await selectionRuntime(true, env), inputs)
}

export async function compareComponentSettings(configDir, keys = Object.keys(COMPONENT_SELECTION_OPTIONS)) {
  let count = 0
  for (const key of keys) {
    const site = COMPONENT_SELECTION_OPTIONS[key]
    for (const source of ['env', 'plugin']) {
      const env = { CLAUDE_CONFIG_DIR: configDir }, value = 'synthetic/configured'
      if (source === 'env') env[`WT_${key.toUpperCase()}`] = value
      else writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ pluginConfigs: { 'workflow-toolbox@fixture': { options: { [key]: value } } } }))
      const oldModels = await historicalEntryPointModels(env)
      const newModels = await entryPointModels(await selectionRuntime(false, env))
      // New options did not exist historically. Observer's legacy env option did.
      if (site !== 'observer' || source !== 'env') assertDeclaredSelection(site, oldModels[site], (await entryPointModels(await selectionRuntime(false, { CLAUDE_CONFIG_DIR: configDir + '/absent' })))[site])
      count += compareSelections(oldModels, newModels, { [site]: value })
      rmSync(join(configDir, 'settings.json'), { force: true })
    }
  }
  return count
}

export const PROFILE_SELECTION_OPTIONS = Object.freeze(['executor_critic_model', 'executor_code_model', 'executor_review_model', 'executor_refutation_model',
  'pilot_model', 'pilot_hard_model', 'orchestrator_model', 'sdk_pilot_model', 'sdk_pilot_hard_model', 'sdk_orchestrator_model'])

export async function compareProfiles(env, keys = PROFILE_SELECTION_OPTIONS) {
  const before = await selectionRuntime(true, env), after = await selectionRuntime(false, env)
  const oldModels = profileModels(before), newModels = profileModels(after)
  assert.deepEqual(Object.keys(newModels).sort(), Object.keys(oldModels).sort(), 'profile call sites must remain closed')
  for (const site of Object.keys(oldModels)) assertDeclaredSelection(site, oldModels[site], newModels[site])
  let count = Object.keys(oldModels).length
  for (const key of keys) {
    for (const source of ['env', 'plugin']) {
      const configured = { ...env }
      if (source === 'env') configured[`WT_${key.toUpperCase()}`] = 'sonnet'
      else writeFileSync(join(env.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify({ pluginConfigs: { 'workflow-toolbox@fixture': { options: { [key]: 'sonnet' } } } }))
      const old = profileModels(await selectionRuntime(true, configured)), current = profileModels(await selectionRuntime(false, configured))
      for (const site of Object.keys(old)) {
        if (old[site] === 'sonnet') assert.deepEqual(current[site], old[site])
        else assertDeclaredSelection(site, old[site], current[site])
      }
      count += Object.keys(old).length
      rmSync(join(env.CLAUDE_CONFIG_DIR, 'settings.json'), { force: true })
    }
  }
  return count
}

export async function compareHistoricalEntryPoints(configDir, { componentKeys, profileKeys } = {}) {
  const env = { CLAUDE_CONFIG_DIR: configDir }
  const defaults = compareSelections(await historicalEntryPointModels(env), await entryPointModels(await selectionRuntime(false, env)))
  const settings = await compareComponentSettings(configDir, componentKeys)
  const inputs = { argv: ['--model', 'synthetic/cli', '--fallback-model', 'synthetic/retry'], prompt: 'OPENCODE_MODEL: synthetic/prompt' }
  const explicit = compareSelections(await historicalEntryPointModels(env, inputs), await entryPointModels(await selectionRuntime(false, env), inputs),
    { verifier: 'synthetic/cli', verifierRetry: 'synthetic/retry', envelope: 'synthetic/cli', envelopeRetry: 'synthetic/retry', intercept: 'synthetic/prompt' })
  return { defaults, settings, explicit, profiles: await compareProfiles(env, profileKeys) }
}
