import { expect, it, vi } from 'vitest'
// @ts-expect-error ESM runtime module
import { reapProcessFamily } from '../../../../plugin/bin/lib/host/process-signal-boundary.mjs'
// @ts-expect-error ESM runtime module
import { sameIdentity } from '../../../../plugin/bin/lib/lane-supervisor-core.mjs'

type Identity = { pid: number, argv: string[], startTime: number }
function parseFixturePids(value: string, protectedPids: number[]) {
  return value.split(/\s+/).filter(Boolean).map(Number)
    .filter(pid => Number.isSafeInteger(pid) && pid > 1 && !protectedPids.includes(pid))
}
function signalFixtureIdentity(identity: Identity, inspect: (pid: number) => Identity | null, signal: (pid: number, signal: string) => void) {
  const actual = inspect(identity.pid)
  if (!actual) return 'identity unknown'
  if (!sameIdentity(identity, actual)) return 'identity changed'
  signal(identity.pid, 'SIGKILL')
  return 'signalled'
}
it('never treats receipt whitespace, process groups, or the test runner as fixture PIDs', () => {
  expect(parseFixturePids('12345\n0\n-123\n41\n7\n', [41, 7])).toEqual([12345])
})
it('never signals a stale fixture receipt whose PID has a different identity', () => {
  const signal = vi.fn(), captured = { pid: 12345, startTime: 100, argv: ['fixture'] }
  expect(signalFixtureIdentity(captured, () => ({ ...captured, startTime: 101 }), signal)).toBe('identity changed')
  expect(signal).not.toHaveBeenCalled()
})
it.each(['alive', 'gone', 'unknown'])('reaps the process family before measuring survivors: %s', status => {
  const calls: unknown[][] = []
  const host = { platform: 'linux', forceEndProcessFamily: (pid: number) => { calls.push(['force', pid]) },
    readProcessGroupLiveness: (pid: number) => { calls.push(['read', pid]); return { status } } }
  expect(reapProcessFamily(12345, host)).toBe(status === 'alive' ? 1 : status === 'gone' ? 0 : null)
  expect(calls).toEqual([['force', 12345], ['read', 12345]])
})
it('Windows reaps the family but never fabricates a survivor count', () => {
  const force = vi.fn(), read = vi.fn()
  expect(reapProcessFamily(12345, { platform: 'win32', forceEndProcessFamily: force, readProcessGroupLiveness: read })).toBeNull()
  expect(force).toHaveBeenCalledExactlyOnceWith(12345)
  expect(read).not.toHaveBeenCalled()
})
it.each([0, -1, 1.5, NaN, Infinity])('does not signal an invalid pid %s', pid => {
  const force = vi.fn()
  expect(reapProcessFamily(pid, { forceEndProcessFamily: force })).toBeNull()
  expect(force).not.toHaveBeenCalled()
})
