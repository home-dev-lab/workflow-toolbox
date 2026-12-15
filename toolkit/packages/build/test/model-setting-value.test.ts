import { expect, it } from 'vitest'
// @ts-expect-error Standalone plugin resolver.
import { modelSettingValue, resolveModelSetting } from '../../../../plugin/bin/lib/model-setting-value.mjs'
// @ts-expect-error Standalone plugin profiles.
import { resolveExecutorProfile, resolvePilotModels } from '../../../../plugin/bin/lib/pilot-model-config.mjs'
// @ts-expect-error Committed-source evaluator injects all settings readers.
import { sourceFunctions } from '../../../test-support/source-functions.mjs'

const { modelResolution } = sourceFunctions(new URL('../../../../plugin/bin/lib/plugin-options.mjs', import.meta.url), ['modelResolution'], {
  resolveModelSetting, readWorkflowToolboxSettingsEnv: () => { throw new Error('unexpected settings read') },
})

it.each([true, false])('preserves verifier legacy env precedence with plugin present=%s', present => {
  expect(modelResolution('opencode_verify_model', { envKey: 'WT_OPENCODE_VERIFY_MODEL' },
    { present, value: 'synthetic/plugin' },
    { OPENCODE_MODEL: 'synthetic/legacy', WT_OPENCODE_VERIFY_MODEL: 'synthetic/environment' }, undefined, {}))
    .toEqual({ value: 'synthetic/legacy', source: 'env' })
})

it('preserves the existing observer env override before the new plugin option', () => {
  expect(modelResolution('observer_model', { envKey: 'WT_OBSERVER_MODEL' },
    { present: true, value: 'synthetic/plugin' }, { WT_OBSERVER_MODEL: 'synthetic/environment' }, undefined, {}))
    .toEqual({ value: 'synthetic/environment', source: 'env' })
})

const pilotKeys = ['pilot', 'pilot_hard', 'orchestrator', 'sdk_pilot', 'sdk_pilot_hard', 'sdk_orchestrator']
const executorKeys = ['executor_critic', 'executor_code', 'executor_review', 'executor_refutation']

it.each([...pilotKeys, ...executorKeys])('names malformed plugin option %s_model and its boolean type', prefix => {
  const key = `${prefix}_model`
  const options = {
    env: { [`WT_${key.toUpperCase()}`]: 'sonnet' }, settingsEnv: {},
    readPluginOption: (option: string) => option === key ? { present: true, value: false } : { present: false },
  }
  const run = () => prefix.startsWith('executor_')
    ? resolveExecutorProfile({ ...options, worktree: '/synthetic', route: 'FULL', resolveConsentImpl: () => ({ outcome: 'not_true' }) })
    : resolvePilotModels(options)
  expect(run).toThrow(`invalid model value for plugin option ${key}: boolean false`)
})

it.each(['env', 'settings'] as const)('names a malformed %s setting and its type', source => {
  expect(() => resolveModelSetting({ key: 'WT_PILOT_MODEL',
    [source === 'env' ? 'env' : 'settingsEnv']: { WT_PILOT_MODEL: false },
  })).toThrow(`invalid model value for ${source} WT_PILOT_MODEL: boolean false`)
})

// An explicit choice (a CLI flag, a task's own model) goes to the provider as given: the provider owns
// which names exist, and bare names stay runnable. Only its type is checked here.
it.each(['primary', 'does-not-exist', ' ollama/llama3.2:latest '])('passes an explicit model choice through to the provider: %s', value => {
  expect(resolveModelSetting({ key: 'WT_OPENCODE_VERIFY_MODEL', explicit: value, env: { WT_OPENCODE_VERIFY_MODEL: 'synthetic/environment' } }))
    .toEqual({ value: value.trim(), source: 'explicit' })
})

it('names a malformed explicit value and its type', () => {
  expect(() => resolveModelSetting({ key: 'WT_OPENCODE_VERIFY_MODEL', explicit: 7 }))
    .toThrow('invalid model value for explicit WT_OPENCODE_VERIFY_MODEL: number 7')
})

it.each(['openai/gpt-6\n--help', 'openai/gpt-6\u0000', 'a\tb', 'x\u007f'])('refuses an explicit value holding a control character: %j', value => {
  expect(() => resolveModelSetting({ key: 'WT_OPENCODE_VERIFY_MODEL', explicit: value, env: { WT_OPENCODE_VERIFY_MODEL: 'synthetic/environment' } }))
    .toThrow('invalid model value for explicit WT_OPENCODE_VERIFY_MODEL: control character')
})

it('lets a blank explicit value fall through to the settings', () => {
  expect(resolveModelSetting({ key: 'WT_OPENCODE_VERIFY_MODEL', explicit: '  ', env: { WT_OPENCODE_VERIFY_MODEL: 'synthetic/environment' } }))
    .toEqual({ value: 'synthetic/environment', source: 'env' })
})

it.each(['ollama/llama3.2:latest', 'openrouter/anthropic/claude-opus-5'])('documents rejection by the existing identifier grammar: %s', value => {
  expect(() => modelSettingValue(value)).toThrow('invalid model value')
})

it.each([
  ['explicit', { explicit: 'synthetic/cli' }, 'synthetic/cli', 'explicit'],
  ['legacy', {}, 'synthetic/legacy', 'env'],
  ['plugin', { env: {} }, 'synthetic/plugin', 'plugin option'],
  ['canonical env', { env: { WT_OPENCODE_VERIFY_MODEL: 'synthetic/environment' }, plugin: { present: false } }, 'synthetic/environment', 'env'],
  ['settings', { env: {}, plugin: { present: false } }, 'synthetic/settings', 'settings'],
  ['legacy settings', { env: {}, plugin: { present: false }, settingsEnv: { OPENCODE_MODEL: 'synthetic/settings-legacy' } }, 'synthetic/settings-legacy', 'settings'],
  ['default', { env: {}, plugin: { present: false }, settingsEnv: {} }, 'synthetic/default', 'default'],
] as const)('selects the verifier %s precedence tier', (_name, overrides, value, source) => {
  expect(resolveModelSetting({ key: 'WT_OPENCODE_VERIFY_MODEL', legacyKey: 'OPENCODE_MODEL',
    explicit: undefined, plugin: { present: true, value: 'synthetic/plugin' },
    env: { OPENCODE_MODEL: 'synthetic/legacy', WT_OPENCODE_VERIFY_MODEL: 'synthetic/environment' },
    settingsEnv: { WT_OPENCODE_VERIFY_MODEL: 'synthetic/settings', OPENCODE_MODEL: 'synthetic/settings-legacy' },
    fallback: 'synthetic/default', ...overrides,
  })).toEqual({ value, source })
})
