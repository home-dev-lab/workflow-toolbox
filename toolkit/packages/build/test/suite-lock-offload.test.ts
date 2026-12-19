import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
// @ts-expect-error plugin runtime module
import { suiteOffloadConfig } from '../../../../plugin/bin/lib/host/suite-lock-offload-config.mjs'
// @ts-expect-error plugin runtime module
import { negotiateSuiteOffload, receiveSuiteOffload } from '../../../../plugin/bin/lib/suite-lock-offload-client.mjs'
// @ts-expect-error plugin runtime module
import { parseOffloadResult } from '../../../../plugin/bin/lib/host/suite-lock-offload-process.mjs'
// @ts-expect-error plugin runtime module
import { acquireOffloadRace } from '../../../../plugin/bin/lib/host/suite-lock-offload-race.mjs'
// @ts-expect-error plugin runtime module
import { relayOffloadLog } from '../../../../plugin/bin/lib/host/suite-lock-offload-log.mjs'

// The in-process cases of the suite offload: negotiation, configuration, result parsing, the offload race and the
// completion delivery bound, on a fake clock and private temporary files. The cases that run the real broker, the lock
// CLI and the offload command, or read kernel descriptor and symlink facts, are in suite-lock-offload.integration.test.ts.
const cleanups: Array<() => void | Promise<void>> = []
// The fake clock's start: a fixed instant, so the delivery deadline never derives from the wall clock.
const FAKE_START_MS = Date.UTC(2026, 0, 1, 12)

afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

describe('offload completion delivery bound', () => {
  it('R2 backpressured completion expires and releases its log reader', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-offload-drain-'))
    cleanups.push(() => { rmSync(root, { recursive: true, force: true }) })
    const log = join(root, 'log'); writeFileSync(log, 'output')
    const socket = { destroyed: false, writableLength: 256 * 1024, write: () => true }
    vi.useFakeTimers({ now: FAKE_START_MS })
    const relay = relayOffloadLog(socket, 'blocked', log, FAKE_START_MS + 1000)
    let outcome = 'pending'
    const finished = relay.finish().then(() => { outcome = 'resolved' }, (error: Error) => { outcome = error.message })
    try {
      await vi.advanceTimersByTimeAsync(1100)
      expect(outcome).toBe('offload log delivery deadline passed')
    } finally { relay.close(); await vi.advanceTimersByTimeAsync(25); vi.useRealTimers(); await finished }
  })
})

describe('offload negotiation and configuration', () => {
  it('requires explicit command-client consent and advertised capability', async () => {
    const absent = async () => ({ held: false }); const present = async () => ({ capabilities: { offload: 1 } })
    expect(await negotiateSuiteOffload('unused', {}, present)).not.toHaveProperty('offloadRequest')
    expect(await negotiateSuiteOffload('unused', { offload: true }, absent)).not.toHaveProperty('offloadRequest')
    expect(await negotiateSuiteOffload('unused', { offload: true, light: true }, present)).not.toHaveProperty('offloadRequest')
    expect(await negotiateSuiteOffload('unused', { offload: true }, present)).toHaveProperty('offloadRequest.version', 1)
  })
  it('rejects unrelated or malformed completed frames', () => {
    const frame = { version: 1, requestId: 'other', type: 'completed', exit: 0, archive: 'a', snapshot: 's' }
    expect(() => receiveSuiteOffload(`offload ${JSON.stringify(frame)}`, { offloadRequest: { requestId: 'mine' } })).toThrow('request id')
    expect(() => receiveSuiteOffload(`offload ${JSON.stringify({ ...frame, requestId: 'mine', exit: null })}`, { offloadRequest: { requestId: 'mine' } })).toThrow('outcome')
  })
  it('rejects an unsupported version independently of other valid frame fields', () => {
    const frame = { version: 2, requestId: 'mine', type: 'completed', exit: 0, archive: 'a', snapshot: 's' }
    expect(() => receiveSuiteOffload(`offload ${JSON.stringify(frame)}`, { offloadRequest: { requestId: 'mine' } })).toThrow('version')
  })
  it.each(['darwin', 'win32'])('configuration is explicitly unavailable on %s', (platform) => {
    const warnings: string[] = []
    expect(suiteOffloadConfig('/', { WT_SUITE_LOCK_OFFLOAD_COMMAND: '/command' }, platform, (line: string) => warnings.push(line))).toBeNull()
    expect(warnings.join()).toContain('Linux sandbox and descriptor paths required')
  })
  it.each(['0', '-1', '1.5', 'abc'])('invalid threshold %s disables offload', (value) => {
    const warnings: string[] = []
    expect(suiteOffloadConfig(tmpdir(), { WT_SUITE_LOCK_OFFLOAD_COMMAND: process.execPath, WT_SUITE_LOCK_OFFLOAD_MIN_AHEAD: value }, 'linux', (line: string) => warnings.push(line))).toBeNull()
    expect(warnings.join()).toContain('WT_SUITE_LOCK_OFFLOAD_MIN_AHEAD')
  })
  it.each(['', 'garbage', '{"outcome":"completed","exit":0}', '{"outcome":"completed","exit":256,"archive":"a","snapshot":"s"}'])('invalid terminal output falls back (%s)', (line) => {
    expect(parseOffloadResult(line)).toHaveProperty('outcome', 'fallback')
  })
  it('retains an explicit operator fallback reason', () => {
    expect(parseOffloadResult('{"outcome":"fallback","reason":"unavailable"}')).toEqual({ outcome: 'fallback', reason: 'unavailable' })
  })
  it.each([undefined, '', 'invalid id', 0])('rejects an isolated invalid snapshot identifier (%s)', (snapshot) => {
    expect(parseOffloadResult(JSON.stringify({ outcome: 'completed', exit: 0, archive: 'a', snapshot }))).toHaveProperty('outcome', 'fallback')
  })
})

describe('broker-classified static work stays local', () => {
  it.each([
    ['node', 'scripts/quality-changed.mjs'],
    ['jscpd'], ['depcruise'],
  ])('never attempts offload for %j', async (...argv) => {
    const messages: string[] = []
    const lease = { holder: { leaseId: 'static-lease' } }
    const options = { env: {}, signal: new AbortController().signal }
    const acquire = async (received: { onQueuePlace?: (place: { ahead: number }) => void }) => {
      received.onQueuePlace?.({ ahead: 2 }); return lease
    }
    const result = await acquireOffloadRace(acquire, () => {}, options, {
      config: { root: tmpdir(), command: '/nonexistent', env: {}, minAhead: 1 },
      request: { argv, offload: { version: 1, requestId: 'static-id', cwd: '.' } },
      socket: { destroyed: false, writableLength: 0, write: (text: string) => { messages.push(text); return true } }, deadlineS: 1,
    })
    expect(result).toBe(lease); expect(messages).toEqual([])
  })
})
