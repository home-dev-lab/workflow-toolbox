import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
// @ts-expect-error plugin runtime module
import { runSuiteLockCli } from '../../../../plugin/bin/wt-suite-lock.mjs'

const connect = vi.hoisted(() => vi.fn())
vi.mock('../../../../plugin/bin/lib/host/suite-lock-host.mjs', async (original) => ({
  ...await original<object>(), connectSuiteLockBroker: connect,
}))

class Socket extends EventEmitter {
  destroyed = false
  private reportWritten!: () => void
  // Settles when the client sends its request, the moment both cases wait for.
  written = new Promise<void>((resolve) => { this.reportWritten = resolve })
  write = vi.fn(() => { this.reportWritten() })
  end = vi.fn<(line?: string) => void>(() => { this.destroy() })
  destroy() { this.destroyed = true; this.emit('close') }
}

// The resource sampler takes its first sample on a zero-delay timer; on a clock nobody advances it never starts.
beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); connect.mockReset() })

function brokerRun() {
  vi.stubEnv('WT_SUITE_LOCK', '1')
  vi.stubEnv('WT_SUITE_LOCK_BROKER', 'stubbed-broker')
  vi.stubEnv('WT_SUITE_LEASE', '')
  vi.stubEnv('WT_SUITE_LOCK_STATIC_LANE', '0')
  const socket = new Socket()
  connect.mockImplementation(() => { queueMicrotask(() => socket.emit('connect')); return socket })
  const result = runSuiteLockCli(['run', '--light', '--', 'never-spawn-this-command'])
  return { socket, result }
}

it('closes a waiting broker connection and returns the signal exit', async () => {
  const before = process.listenerCount('SIGTERM')
  const { socket, result } = brokerRun()
  await socket.written
  try {
    expect(process.listenerCount('SIGTERM')).toBeGreaterThan(before)
    process.emit('SIGTERM')
    expect(await result).toBe(143)
    expect(socket.destroyed).toBe(true)
  } finally { socket.destroy(); await result.catch(() => {}) }
  expect(process.listenerCount('SIGTERM')).toBe(before)
})

it('closes a granted broker connection without spawning after a signal', async () => {
  const before = process.listenerCount('SIGHUP')
  const { socket, result } = brokerRun()
  await socket.written
  try {
    expect(process.listenerCount('SIGHUP')).toBeGreaterThan(before)
    socket.emit('data', 'granted broker-lease\n')
    process.emit('SIGHUP')
    expect(await result).toBe(129)
    expect(socket.end).toHaveBeenCalledOnce()
    const frames = socket.end.mock.calls[0]?.[0]?.trim().split('\n').map((line) => JSON.parse(line))
    // The resource selftest executes develop's 128-character parser at every chunk size.
    expect(frames).toEqual([
      { exit: 129, served: false },
      { resources: { peakCores: null, peakMemMiB: null, wallMs: expect.any(Number), unknownReasons: ['insufficient-samples'] } },
    ])
  } finally { socket.destroy(); await result.catch(() => {}) }
  expect(process.listenerCount('SIGHUP')).toBe(before)
})
