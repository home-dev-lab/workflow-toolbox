import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
// @ts-expect-error Standalone differential helper.
import { compareEntryPointDefaults, compareModelSelection } from '../../../test-support/model-selection-parity.mjs'
// @ts-expect-error Standalone plugin defaults.
import { DEFAULT_LANE_MODELS } from '../../../../plugin/bin/lib/executor-defaults.mjs'

it('compares independent historical parser outputs and variant evaluation order', () => {
  const root = mkdtempSync(join(tmpdir(), 'model-selection-parity-'))
  try { expect(compareModelSelection(root)).toEqual({ variants: 1296, arguments: 81 }) }
  finally { rmSync(root, { recursive: true, force: true }) }
})

it('checks observer, interception, directory probe and executor default declarations', () => {
  const root = mkdtempSync(join(tmpdir(), 'model-entry-parity-'))
  try { expect(compareEntryPointDefaults({ CLAUDE_CONFIG_DIR: root })).toBe(10) }
  finally { rmSync(root, { recursive: true, force: true }) }
})

it('declares the lane allow-list migration away from retired tiers and onto current Astra', () => {
  const oldList = ['openai/gpt-5.6-luna', 'openai/gpt-5.6-terra', 'openai/gpt-5.6-sol',
    'openai/gpt-6-luna', 'openai/gpt-6-sol', 'openai/gpt-6-astra', 'openai/gpt-6.1-sol']
  const retired = ['openai/gpt-5.6-luna', 'openai/gpt-5.6-terra', 'openai/gpt-5.6-sol']
  expect(DEFAULT_LANE_MODELS).toEqual(oldList.filter(model => !retired.includes(model))
    .map(model => model === 'openai/gpt-6-astra' ? 'openai/gpt-6.3-astra' : model))
})
