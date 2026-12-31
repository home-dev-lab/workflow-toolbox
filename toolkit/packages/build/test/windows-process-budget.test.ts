import { expect, it, vi } from 'vitest'
import { resolve } from 'node:path'
import { moduleSandbox } from './helpers/module-sandbox.js'
// @ts-expect-error shipped JavaScript host module
import { createHostAdapter } from '../../../../plugin/bin/lib/host/adapter.mjs'

function listing(codes: string[]) {
  let elapsed = 0
  const run = vi.fn((_command: string, _args: string[], { timeout }: { timeout: number }) => {
    const code = codes.shift()
    if (code) elapsed += timeout
    return code ? { status: null, stdout: 'truncated', error: { code } }
      : { status: 0, stdout: '42 1 1000 100000 broker\n' }
  })
  const host = createHostAdapter({ platform: 'win32', invoke: { run, now: () => elapsed } })
  return { host, run, elapsed: () => elapsed }
}

it('retries a Windows timeout inside the caller total budget', () => {
  const h = listing(['ETIMEDOUT'])
  expect(h.host.readProcessSnapshot({ timeoutMs: 12_000 })).toMatchObject({ supported: true, processes: [{ pid: 42 }] })
  expect(h.run.mock.calls.map(call => call[2].timeout)).toEqual([5_000, 5_000])
})

it('exhausts the total budget without treating a failed listing as empty success', () => {
  const h = listing(['ETIMEDOUT', 'ETIMEDOUT', 'ETIMEDOUT'])
  expect(h.host.readProcessSnapshot({ timeoutMs: 12_000 })).toEqual({ supported: false, processes: [], reason: 'process discovery failed: powershell.exe ETIMEDOUT' })
  expect(h.run.mock.calls.map(call => call[2].timeout)).toEqual([5_000, 5_000, 2_000])
  expect(h.elapsed()).toBe(12_000)
})

it.each([undefined, 2_000, 5_000])('keeps a short caller within its existing budget (%s)', timeoutMs => {
  const h = listing(['ETIMEDOUT'])
  expect(h.host.readProcessSnapshot(timeoutMs === undefined ? undefined : { timeoutMs }).supported).toBe(false)
  expect(h.run).toHaveBeenCalledTimes(1)
  expect(h.elapsed()).toBe(timeoutMs ?? 5_000)
})

it.each(['ENOENT', 'EACCES', 'ENOBUFS'])('never retries %s', code => {
  const h = listing([code])
  expect(h.host.readProcessSnapshot({ timeoutMs: 12_000 }).reason).toBe(`process discovery failed: powershell.exe ${code}`)
  expect(h.run).toHaveBeenCalledTimes(1)
})

function cleanupHarness(alwaysTimeout = false) {
  let elapsed = 100_000
  let alive = true
  let failed = false
  const run = vi.fn((_cmd: string, _args: string[], { timeout }: { timeout: number }) => {
    if (alwaysTimeout || !failed) { failed = true; elapsed += timeout; return { status: null, error: { code: 'ETIMEDOUT' } } }
    return { status: 0, stdout: alive ? '42 1 1000 100000 /openai-codex/codex/scripts/app-server-broker.mjs\n' : '' }
  })
  const adapter = createHostAdapter({ platform: 'win32', invoke: { run, now: () => elapsed, killTree: () => { alive = false; return { status: 'ended' } } } })
  const fs = { mkdtempSync: () => '/memory/private', readdirSync: () => [{ name: 'call', isDirectory: () => true }], readFileSync: () => '{"pid":42}', rmSync: vi.fn() }
  const sandbox = moduleSandbox({ 'node:fs': fs, 'node:os': { tmpdir: () => '/memory' } }, { process: { env: {} }, Date: { now: () => elapsed } })
  const create = sandbox.load(resolve(import.meta.dirname, '../../../../plugin/bin/lib/host/process-snapshot-budget.mjs')).createCodexBrokerOwnership as (adapter: unknown, env: unknown, options: unknown) => { stop: () => string[] }
  const ownership = create(adapter, { WT_PROCESS_CLEANUP_TIMEOUT_MS: '12000' }, { now: () => elapsed })
  return { ownership, run, elapsed: () => elapsed - 100_000, alive: () => alive }
}

it('broker cleanup recovers from a timed-out listing and prints its usual stopped line', () => {
  const h = cleanupHarness()
  expect(h.ownership.stop()).toEqual(['stopped broker/app-server process family pid 42 started by this call'])
  expect(h.alive()).toBe(false)
})

it('broker cleanup reports repeated timeouts within one total cleanup discovery budget', () => {
  const h = cleanupHarness(true)
  expect(h.ownership.stop()).toEqual(['app-server cleanup unavailable: broker not captured; process discovery failed: powershell.exe ETIMEDOUT'])
  expect(h.elapsed()).toBe(12_000)
  expect(h.alive()).toBe(true)
})
