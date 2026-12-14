// Integration: the native Atomics.wait default must actually block, not merely receive the requested duration.
import { expect, it } from 'vitest'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { renameRetryingTransient } from '../../../../plugin/bin/lib/host/adopt-placement.mjs'

it('pauses for real by default', () => {
  const calls: string[][] = []
  const rename = (from: string, to: string) => {
    calls.push([from, to])
    if (calls.length === 1) throw Object.assign(new Error('refused EBUSY'), { code: 'EBUSY' })
  }
  const started = performance.now()
  expect(renameRetryingTransient('a', 'b', { rename, pauseMs: 30, platform: 'win32' })).toEqual({ renamed: true })
  expect(performance.now() - started).toBeGreaterThanOrEqual(25)
  expect(calls).toEqual([['a', 'b'], ['a', 'b']])
})
