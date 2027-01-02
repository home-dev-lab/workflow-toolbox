import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
// @ts-expect-error Standalone differential helper.
import { assertDeclaredSelection, DECLARED_DEFAULT_CHANGES, compareComponentSettings, compareHistoricalEntryPoints, compareModelSelection, compareProfiles, COMPONENT_SELECTION_OPTIONS, PROFILE_SELECTION_OPTIONS } from '../../../test-support/model-selection-parity.mjs'
// @ts-expect-error Standalone plugin defaults.
import { DEFAULT_LANE_MODELS } from '../../../../plugin/bin/lib/executor-defaults.mjs'
// @ts-expect-error Standalone committed-source evaluator.
import { sourceFunctions } from '../../../test-support/source-functions.mjs'
// @ts-expect-error Standalone executable selection adapter.
import { selectionRuntime } from '../../../test-support/model-entry-selections.mjs'
// @ts-expect-error Standalone authoritative history loader.
import { historicalModule } from '../../../test-support/model-selection-history.mjs'

it('compares independent historical parser outputs and variant evaluation order', () => {
  const root = mkdtempSync(join(tmpdir(), 'model-selection-parity-'))
  try { expect(compareModelSelection(root)).toEqual({ variants: 1296, arguments: 81 }) }
  finally { rmSync(root, { recursive: true, force: true }) }
})

it('executes historical and current entry points with defaults and explicit arguments', async () => {
  const root = mkdtempSync(join(tmpdir(), 'model-entry-parity-'))
  try { expect(await compareHistoricalEntryPoints(root, { componentKeys: [], profileKeys: [] })).toEqual({ defaults: 9, settings: 0, explicit: 9, profiles: 48 }) }
  finally { rmSync(root, { recursive: true, force: true }) }
})

it.each(Object.keys(COMPONENT_SELECTION_OPTIONS))('executes old and new component entry points with %s', async key => {
  const root = mkdtempSync(join(tmpdir(), 'component-selection-parity-'))
  try { expect(await compareComponentSettings(root, [key])).toBe(18) }
  finally { rmSync(root, { recursive: true, force: true }) }
})

it.each(PROFILE_SELECTION_OPTIONS as readonly string[])('executes old and new pilot/executor profiles with %s', async key => {
  const root = mkdtempSync(join(tmpdir(), 'profile-selection-parity-'))
  try { expect(await compareProfiles({ CLAUDE_CONFIG_DIR: root }, [key])).toBe(144) }
  finally { rmSync(root, { recursive: true, force: true }) }
})

it('preserves historical explicit lane models while admitting the current Astra default', async () => {
  const { DEFAULT_LANE_MODELS: oldList } = await historicalModule('lib/executor-defaults.mjs')
  // @ts-expect-error Standalone plugin defaults.
  const { EXECUTOR_DEFAULTS } = await import('../../../../plugin/bin/lib/executor-defaults.mjs')
  const expected = [...oldList]
  expected.splice(expected.length - 1, 0, EXECUTOR_DEFAULTS['gpt-lane'].standard.review)
  expect(DEFAULT_LANE_MODELS).toEqual(expected)
})

it.each(['default', 'env', 'plugin'])('executes the directory probe with the envelope setting: %s', async source => {
  const root = mkdtempSync(join(tmpdir(), 'probe-model-selection-'))
  try {
    const env: Record<string, string> = { CLAUDE_CONFIG_DIR: root }
    const runtime = await selectionRuntime(false, env)
    const chosen = 'synthetic/probe'
    if (source === 'env') env.WT_OPENCODE_ENVELOPE_MODEL = chosen
    if (source === 'plugin') {
      const { writeFileSync } = await import('node:fs')
      writeFileSync(join(root, 'settings.json'), JSON.stringify({ pluginConfigs: { 'workflow-toolbox@fixture': { options: { opencode_envelope_model: chosen } } } }))
    }
    const { measure } = sourceFunctions(new URL('../../../../probes/host-platform/opencode-dir-spelling.mjs', import.meta.url), ['measure'], {
      ...runtime.imports, isolatedEnv: () => ({}), runToFile: (_command: string, args: string[]) => ({ raw: args }), command: 'fixture', prefix: [],
      join, root, storeRows: () => ({}), pathReading: () => ({}), realpathSync: { native() {} }, directoryLogs: () => [],
    })
    const args = measure('/synthetic', 0).output
    if (source === 'default') expect(args[args.indexOf('--model') + 1]).toBe(DECLARED_DEFAULT_CHANGES.directoryProbe[1])
    else expect(args[args.indexOf('--model') + 1]).toBe(chosen)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('closes the default migration list with exact old and new values per call site', () => {
  expect(DECLARED_DEFAULT_CHANGES).toEqual({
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
  for (const [site, [oldValue, newValue]] of Object.entries(DECLARED_DEFAULT_CHANGES) as [string, string[]][]) {
    expect(() => assertDeclaredSelection(site, 'synthetic/wrong-old', newValue)).toThrow('must match its declaration')
    expect(() => assertDeclaredSelection(site, oldValue, 'synthetic/wrong-new')).toThrow('must match its declaration')
  }
  expect(() => assertDeclaredSelection('envelope', 'synthetic/old', 'synthetic/new')).toThrow('undeclared default change')
})

it.each(['variants', 'variantOrigins', 'executors', 'modelSources'])('compares the executor profile %s instead of dropping it', async field => {
  const root = mkdtempSync(join(tmpdir(), 'profile-contract-mutation-'))
  try {
    const runtime = await selectionRuntime(false, { CLAUDE_CONFIG_DIR: root })
    // @ts-expect-error Standalone executable profile adapter.
    const { profileModels } = await import('../../../test-support/model-entry-selections.mjs')
    const old = profileModels(await selectionRuntime(true, runtime.env))
    const current = profileModels({ ...runtime, profiles: { ...runtime.profiles, resolveExecutorProfile(options: object) {
      return { ...runtime.profiles.resolveExecutorProfile(options), [field]: { critic: 'synthetic/mutation' } }
    } } })
    const site = `true.false.${field}`
    expect(() => assertDeclaredSelection(site, old[site], current[site])).toThrow('undeclared default change')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('compares pilot effective remappings and complete variant metadata', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pilot-contract-mutation-'))
  try {
    // @ts-expect-error Standalone executable profile adapter.
    const { profileModels } = await import('../../../test-support/model-entry-selections.mjs')
    const env = { CLAUDE_CONFIG_DIR: root, ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-synthetic-remapped' }
    const old = profileModels(await selectionRuntime(true, env)), current = profileModels(await selectionRuntime(false, env))
    expect(current['pilot.details']).toEqual(old['pilot.details'])
    expect(current['pilot.details']).toMatchObject({ effective: 'claude-synthetic-remapped', remappedBy: 'ANTHROPIC_DEFAULT_OPUS_MODEL (env)' })
    expect(() => assertDeclaredSelection('pilot.details', old['pilot.details'], { ...current['pilot.details'], effective: 'synthetic/wrong' })).toThrow('undeclared default change')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('admits the orchestrator effort change alone, never another change beside it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orchestrator-contract-mutation-'))
  try {
    // @ts-expect-error Standalone executable profile adapter.
    const { profileModels } = await import('../../../test-support/model-entry-selections.mjs')
    const env = { CLAUDE_CONFIG_DIR: root }, site = 'orchestrator.details'
    const old = profileModels(await selectionRuntime(true, env))[site], current = profileModels(await selectionRuntime(false, env))[site]
    expect([old.variant.value, current.variant.value]).toEqual(['high', 'medium'])
    expect(() => assertDeclaredSelection(site, old, current)).not.toThrow()
    expect(() => assertDeclaredSelection(site, old, { ...current, effective: 'synthetic/wrong' })).toThrow('undeclared default change')
    expect(() => assertDeclaredSelection(site, old, { ...current, variant: { ...current.variant, source: 'synthetic/wrong' } })).toThrow('undeclared default change')
    expect(() => assertDeclaredSelection(site, old, { ...current, variant: { ...current.variant, value: 'low' } })).toThrow('must match its declaration')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
