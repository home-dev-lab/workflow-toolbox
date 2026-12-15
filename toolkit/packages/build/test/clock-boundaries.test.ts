import { expect, it } from 'vitest'
// @ts-expect-error test-only isolated module adapter
import { importPlugin } from '../../../test-support/in-process-plugin.mjs'

const core = new URL('../../../../plugin/bin/lib/actionability-core.mjs', import.meta.url)
const cacheModule = new URL('../../../../plugin/bin/lib/host/lane-record-cache.mjs', import.meta.url)

it.each([-1, 0, 1])('snapshot staleness keeps the equality boundary at offset %s', (offset) => {
  const { decide } = importPlugin(core)
  const decision = decide({ now: 10000, staleAfterMs: 1000, mandateKind: 'live',
    snapshot: { status: 'present', at: 9000 - offset, actionable: 1, next: 'Ready', workPossible: true,
      reason: '', blockedUntil: null, inFlightUntil: null } })
  expect(decision.reason).toBe(offset > 0 ? 'snapshot-stale' : 'actionable-work-remains')
})

it.each([-1, 0, 1])('declared work expires exactly at now, offset %s', (offset) => {
  const { decide } = importPlugin(core)
  const decision = decide({ now: 10000, staleAfterMs: 1000, mandateKind: 'live',
    snapshot: { status: 'present', at: 10000, actionable: 1, next: 'Ready', workPossible: true,
      reason: '', blockedUntil: null, inFlightUntil: 10000 + offset } })
  expect(decision.block).toBe(offset <= 0)
})

it.each([-1, 0, 1])('record cutoff includes equality, offset %s', (offset) => {
  const { createLaneRecordCache } = importPlugin(cacheModule)
  let reads = 0
  const cache = createLaneRecordCache({ now: () => 20000,
    stat: () => ({ dev: 1, ino: 2, size: 3, mtimeMs: 10000 + offset, ctimeMs: 10000 + offset }),
    readFile: () => { reads++; return '{"runId":"1-2"}' } })
  expect(cache.read('/record', 10000) === null).toBe(offset < 0)
  expect(reads).toBe(offset < 0 ? 0 : 1)
})

it.each([-1, 0, 1])('cache trusts stamps only beyond the two-second racy window, offset %s', (offset) => {
  const { createLaneRecordCache } = importPlugin(cacheModule)
  let reads = 0
  const cache = createLaneRecordCache({ now: () => 10000 + offset,
    stat: () => ({ dev: 1, ino: 2, size: 3, mtimeMs: 8000, ctimeMs: 8000 }),
    readFile: () => { reads++; return '{"runId":"1-2"}' } })
  cache.read('/record'); cache.read('/record')
  expect(reads).toBe(offset > 0 ? 1 : 2)
})

it('shifting the clock and all evidence by one year preserves the entire decision envelope', () => {
  const { decide } = importPlugin(core)
  const at = (now: number) => decide({ now, staleAfterMs: 1000, mandateKind: 'live',
    snapshot: { status: 'present', at: now - 100, actionable: 2, next: 'Ready', workPossible: true,
      reason: '', blockedUntil: null, inFlightUntil: null } })
  expect(at(10000)).toEqual(at(31_536_010_000))
})
