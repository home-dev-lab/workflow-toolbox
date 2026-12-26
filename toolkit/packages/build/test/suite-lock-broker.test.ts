import net from 'node:net'
import { describe, expect, it, vi } from 'vitest'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { acquireSuiteLock } from '../../../../plugin/bin/lib/suite-lock.mjs'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { createSuiteLockBroker, DEFAULT_LANE_SUITE_LOCK_MAX_HOLD_S, laneSuiteLockMaxHoldSeconds } from '../../../../plugin/bin/lib/host/lane-suite-lock-broker.mjs'

// The in-process cases of the lane suite-lock broker: the broker client's watchdog on a fake clock behind a replaced
// net.connect (no socket is opened), and the hold-bound configuration. The cases that run a real broker, a real socket
// or the lock CLI are in suite-lock-broker.integration.test.ts.
// The per-case budget these cases always had (the bounded-spawn timeout, 30 s), kept as a literal here.
const CASE_BUDGET_MS = 30_000

describe.skipIf(process.platform === 'win32')('lane suite-lock broker client and configuration [in process]', () => {
  registerInvalidProgress()
  registerWaitOnlyNotices()
  registerHoldConfiguration()
})

function registerInvalidProgress() {
  // A faulty broker repeating the same (or a worse, or an impossible) place renews nothing: the client's
  // own watchdog still ends the wait about waitS + 2 s after the last real improvement.
  it('does not renew the client deadline for repeated, worse or impossible progress lines', async () => {
    const clock = await brokerClientClock()
    const lines = ['progress 2 4', 'progress 3 4', 'progress 1 1', 'progress -1 4', 'progress 1.5 4', 'progress 9999999999 99999999999']
    try {
      clock.send('progress 2 4')
      await vi.advanceTimersByTimeAsync(2000)
      for (const line of lines) clock.send(line)
      await vi.advanceTimersByTimeAsync(999)
      expect(clock.settled(), 'the original watchdog must remain live until its deadline').toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(clock.settled(), 'invalid progress must leave the original deadline unchanged').toBe(true)
      expect(await clock.result, 'invalid progress must not replace the original watchdog').toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
      expect(clock.socket.destroy).toHaveBeenCalledOnce()
    } finally { clock.restore() }
  }, CASE_BUDGET_MS)

}

async function brokerClientClock() {
  vi.useFakeTimers()
  const socket = new net.Socket()
  vi.spyOn(socket, 'write').mockReturnValue(true)
  vi.spyOn(socket, 'destroy').mockReturnValue(socket)
  const connect = vi.spyOn(net, 'connect').mockReturnValue(socket)
  let settled = false
  const result = acquireSuiteLock({ env: { WT_SUITE_LOCK_BROKER: 'fixture-broker' }, waitS: 1 })
    .then((lease: unknown) => { settled = true; return lease }, (error: unknown) => { settled = true; return error })
  await vi.advanceTimersByTimeAsync(0)
  socket.emit('connect')
  return { socket, result, settled: () => settled, send: (line: string) => socket.emit('data', Buffer.from(line + '\n')),
    restore: () => { connect.mockRestore(); vi.restoreAllMocks(); vi.useRealTimers(); socket.destroy() } }
}

function registerWaitOnlyNotices() {
  it('does not renew the client deadline for wait-only notices', async () => {
    const clock = await brokerClientClock()
    try {
      await vi.advanceTimersByTimeAsync(2000)
      clock.send('wait still queued')
      await vi.advanceTimersByTimeAsync(999)
      expect(clock.settled(), 'wait-only notices must not expire the watchdog early').toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(clock.settled(), 'wait-only notices must leave the original deadline unchanged').toBe(true)
      expect(await clock.result, 'wait-only notices must not renew the watchdog').toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
      expect(clock.socket.destroy).toHaveBeenCalledOnce()
    } finally { clock.restore() }
  }, CASE_BUDGET_MS)

}

function registerHoldConfiguration() {
  it('reads the hold bound from WT_LANE_SUITE_LOCK_MAX_HOLD_S and refuses an invalid one', () => {
    expect(DEFAULT_LANE_SUITE_LOCK_MAX_HOLD_S).toBe(2700)
    expect(laneSuiteLockMaxHoldSeconds({})).toBe(2700)
    expect(laneSuiteLockMaxHoldSeconds({ WT_LANE_SUITE_LOCK_MAX_HOLD_S: '' })).toBe(2700)
    expect(laneSuiteLockMaxHoldSeconds({ WT_LANE_SUITE_LOCK_MAX_HOLD_S: '90' })).toBe(90)
    expect(laneSuiteLockMaxHoldSeconds({ WT_LANE_SUITE_LOCK_MAX_HOLD_S: '0.5' })).toBe(0.5)
    for (const bad of ['0', '-3', 'abc', 'Infinity', 'NaN', '12s', '3000000']) {
      expect(() => laneSuiteLockMaxHoldSeconds({ WT_LANE_SUITE_LOCK_MAX_HOLD_S: bad }), bad).toThrow(/WT_LANE_SUITE_LOCK_MAX_HOLD_S must be a finite number of seconds above 0/)
    }
    expect(() => createSuiteLockBroker({ maxHoldS: 0 })).toThrow(/maxHoldS/)
  })
}
