import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
// @ts-expect-error Standalone differential helper.
import { compareComponentSettings, compareHistoricalEntryPoints, compareModelSelection, compareProfiles, COMPONENT_SELECTION_OPTIONS, PROFILE_SELECTION_OPTIONS } from '../../../test-support/model-selection-parity.mjs'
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
  try { expect(await compareHistoricalEntryPoints(root, { componentKeys: [], profileKeys: [] })).toEqual({ defaults: 8, settings: 0, explicit: 8, profiles: 22 }) }
  finally { rmSync(root, { recursive: true, force: true }) }
})

it.each(Object.keys(COMPONENT_SELECTION_OPTIONS))('executes old and new component entry points with %s', async key => {
  const root = mkdtempSync(join(tmpdir(), 'component-selection-parity-'))
  try { expect(await compareComponentSettings(root, [key])).toBe(16) }
  finally { rmSync(root, { recursive: true, force: true }) }
})

it.each(PROFILE_SELECTION_OPTIONS as readonly string[])('executes old and new pilot/executor profiles with %s', async key => {
  const root = mkdtempSync(join(tmpdir(), 'profile-selection-parity-'))
  try { expect(await compareProfiles({ CLAUDE_CONFIG_DIR: root }, [key])).toBe(66) }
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
    expect(args[args.indexOf('--model') + 1]).toBe(source === 'default' ? runtime.imports.resolveWorkflowToolboxOption('opencode_envelope_model').value : chosen)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
