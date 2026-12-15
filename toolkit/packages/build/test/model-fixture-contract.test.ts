import { expect, it } from 'vitest'
// @ts-expect-error Standalone source function evaluator.
import { sourceFunctions } from '../../../test-support/source-functions.mjs'
// @ts-expect-error Standalone executable selection adapter.
import { entryPointModels, selectionRuntime } from '../../../test-support/model-entry-selections.mjs'
// @ts-expect-error Standalone exact migration contract.
import { assertDeclaredSelection } from '../../../test-support/model-selection-parity.mjs'

it('keeps the SDK wake injected profile model-only contract', () => {
  const profile = { executor: 'gpt-lane', models: { critic: 'synthetic/critic' }, variants: { critic: 'max' }, executors: { critic: 'gpt-lane' } }
  const { dependencies } = sourceFunctions(new URL('../../../scripts/sdk-parent-wake-e2e.mjs', import.meta.url), ['dependencies'], {
    process: { env: {} }, resolvedAgentSdkCodePaths: () => [], join: (...parts: string[]) => parts.join('/'),
    createFixtureBoard: () => ({}), resolveExecutorProfile: () => profile,
  })
  const deps = dependencies({ dir: '/synthetic', root: '/synthetic' }, { pilotModel: 'opus' }, {}, {})
  expect(deps.resolveExecutorProfile()).toEqual({ executor: 'gpt-lane', models: { critic: 'synthetic/critic' } })
})

it('applies exact SDK wake role migrations and preserves executor family and model-only shape', async () => {
  const env = { CLAUDE_CONFIG_DIR: '/synthetic/absent' }
  const runtime = await selectionRuntime(false, env), historical = await selectionRuntime(true, env)
  const { dependencies } = sourceFunctions(new URL('../../../scripts/sdk-parent-wake-e2e.mjs', import.meta.url), ['dependencies'], {
    process: { env }, resolvedAgentSdkCodePaths: () => [], join: (...parts: string[]) => parts.join('/'),
    createFixtureBoard: () => ({}), resolveExecutorProfile: runtime.profiles.resolveExecutorProfile,
  })
  const actual = dependencies({ dir: '/synthetic', root: '/synthetic' }, { pilotModel: 'opus' }, {}, {}).resolveExecutorProfile()
  const old = historical.profiles.resolveExecutorProfile({ worktree: '/synthetic', route: 'FULL', env, resolveConsentImpl: () => ({ outcome: 'true' }) })
  expect(Object.keys(actual).sort()).toEqual(['executor', 'models'])
  expect(actual.executor).toBe(old.executor)
  for (const role of Object.keys(old.models)) assertDeclaredSelection(`sdkWake.${role}`, old.models[role], actual.models[role])
})

it('reads Claude effort from production instead of stubbing the historical value', async () => {
  const runtime = await selectionRuntime(false, { CLAUDE_CONFIG_DIR: '/synthetic/absent' })
  const mutated = { ...runtime, functions(relative: string, names: string[], extra: object) {
    return runtime.functions(relative, names, extra, undefined)
  }, source(relative: string) {
    return runtime.source(relative).replace("const OPUS_EFFORT = 'xhigh'", "const OPUS_EFFORT = 'medium'")
  } }
  const baseline = await entryPointModels(runtime), changed = await entryPointModels(mutated)
  expect(baseline.claudeEffort).toBe('xhigh')
  expect(changed.claudeEffort).toBe('medium')
  expect(changed.claudeEffort).not.toBe(baseline.claudeEffort)
})
