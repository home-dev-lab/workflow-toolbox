// Unit: frozen-base differentials of the currency resolver and its quality cleanup, read from committed plugin sources only.
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
// @ts-expect-error Shared executable regression has no TypeScript declarations.
import { assertCurrencyQualityParity, assertResolverParity } from './helpers/suite-lock-currency.selftest.mjs'

const PLUGIN = process.env.WT_CURRENCY_TEST_PLUGIN_ROOT ?? fileURLToPath(new URL('../../../../plugin', import.meta.url))

it('preserves resolver outputs, errors, property reads and outgoing call order against the frozen base', () => {
  expect(assertResolverParity(PLUGIN)).toBeGreaterThan(30)
})

it('preserves quality-cleanup outputs, errors, metadata writes and traversal/read order', () => {
  expect(assertCurrencyQualityParity(PLUGIN)).toBe(304)
})
