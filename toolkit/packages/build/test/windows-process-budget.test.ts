import { expect, it, vi } from 'vitest'
import { resolve } from 'node:path'
import { moduleSandbox } from './helpers/module-sandbox.js'
// @ts-expect-error shipped JavaScript host module
import { createHostAdapter } from '../../../../plugin/bin/lib/host/adapter.mjs'
// @ts-expect-error shipped JavaScript host module
import { cleanupProcessSnapshotOptions } from '../../../../plugin/bin/lib/host/process-snapshot-budget.mjs'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { listProcessTable } from '../../../../plugin/bin/lib/second-opinion-core.mjs'

type Attempt = { code?: string, takesMs: number }
type RunOptions = { timeout: number }
type RunResult = { status: number | null; stdout: string; error?: { code: string } }
const TIMED_OUT = 'process discovery failed: powershell.exe ETIMEDOUT'
const BROKER_ROW = '42 1 1000 100000 /openai-codex/codex/scripts/app-server-broker.mjs\n'
const timeout = (takesMs = 5_000): Attempt => ({ code: 'ETIMEDOUT', takesMs })
const timeoutsOf = (run: { mock: { calls: unknown[][] } }) => run.mock.calls.map((call) => (call[2] as RunOptions).timeout)

// Plays one scripted attempt per listing command on a fake clock; an exhausted script answers at once.
function scriptedRun(attempts: Attempt[], clock: { ms: number }, stdout: () => string) {
  return vi.fn<(command: string, args: string[], options: RunOptions) => RunResult>(() => {
    const { code, takesMs } = attempts.shift() ?? { takesMs: 0 }
    clock.ms += takesMs
    return code ? { status: null, stdout: 'truncated', error: { code } } : { status: 0, stdout: stdout() }
  })
}

function listing(attempts: Attempt[]) {
  const clock = { ms: 0 }
  const run = scriptedRun(attempts, clock, () => BROKER_ROW)
  return { host: createHostAdapter({ platform: 'win32', invoke: { run, now: () => clock.ms } }), run }
}

it('retries a Windows timeout after its full first attempt', () => {
  const h = listing([timeout()])
  expect(h.host.readProcessSnapshot({ retryBudget: { remainingMs: 7_000 } })).toMatchObject({ supported: true, processes: [{ pid: 42 }] })
  expect(timeoutsOf(h.run)).toEqual([5_000, 7_000])
})

it.each([
  { name: 'a clock that stands still', takesMs: 0, expected: [5_000, 7_000] },
  { name: 'attempts that overrun their timeout', takesMs: 7_500, expected: [5_000, 7_000] },
])('clips extra attempts to what remains with $name', ({ takesMs, expected }) => {
  const h = listing(Array.from({ length: 6 }, () => timeout(takesMs)))
  expect(h.host.readProcessSnapshot({ retryBudget: { remainingMs: 7_000 } })).toEqual({ supported: false, processes: [], reason: TIMED_OUT })
  expect(timeoutsOf(h.run)).toEqual(expected)
})

it('extra time shorter than one attempt never shortens the first attempt', () => {
  const h = listing([timeout()])
  expect(h.host.readProcessSnapshot({ retryBudget: { remainingMs: 2_000 } }).supported).toBe(true)
  expect(timeoutsOf(h.run)).toEqual([5_000, 2_000])
})

it('charges a successful extra attempt only for the time it took, and a first attempt nothing', () => {
  const retryBudget = { remainingMs: 7_000 }
  const h = listing([{ takesMs: 4_000 }, timeout(), { takesMs: 1_000 }])
  h.host.readProcessSnapshot({ retryBudget })
  expect(retryBudget.remainingMs).toBe(7_000)
  expect(h.host.readProcessSnapshot({ retryBudget }).supported).toBe(true)
  expect(retryBudget.remainingMs).toBe(6_000)
})

it.each([undefined, { retryBudget: { remainingMs: 0 } }])('gives one full attempt when no extra time is available (%o)', (options) => {
  const h = listing([timeout(), timeout()])
  expect(h.host.readProcessSnapshot(options).reason).toBe(TIMED_OUT)
  expect(timeoutsOf(h.run)).toEqual([5_000])
})

it.each(['ENOENT', 'EACCES', 'ENOBUFS'])('never retries %s', (code) => {
  const h = listing([{ code, takesMs: 0 }])
  expect(h.host.readProcessSnapshot({ retryBudget: { remainingMs: 15_000 } }).reason).toBe(`process discovery failed: powershell.exe ${code}`)
  expect(h.run).toHaveBeenCalledTimes(1)
})

it('listProcessTable hands its options to the reader', () => {
  const h = listing([timeout()])
  expect(listProcessTable(h.host, cleanupProcessSnapshotOptions({})).supported).toBe(true)
  expect(timeoutsOf(h.run)).toEqual([5_000, 15_000])
})

it('lets a slow Windows cleanup listing finish using its existing fifteen-second allowance', () => {
  const run = vi.fn((_command: string, _args: string[], { timeout }: RunOptions) => timeout < 6_000
    ? { status: null, error: { code: 'ETIMEDOUT' } }
    : { status: 0, stdout: BROKER_ROW })
  const host = createHostAdapter({ platform: 'win32', invoke: { run, now: () => 0 } })
  expect(host.readProcessSnapshot(cleanupProcessSnapshotOptions({}))).toMatchObject({ supported: true, processes: [{ pid: 42 }] })
  expect(timeoutsOf(run)).toEqual([5_000, 15_000])
})

it.each([
  { setting: undefined, remainingMs: 15_000 },
  { setting: '2500', remainingMs: 2_500 },
])('uses the cleanup retry setting $setting without a warning', ({ setting, remainingMs }) => {
  const warn = vi.fn()
  expect(cleanupProcessSnapshotOptions({ WT_PROCESS_CLEANUP_TIMEOUT_MS: setting }, warn)).toEqual({ retryBudget: { remainingMs } })
  expect(warn).not.toHaveBeenCalled()
})

it.each(['15s', '', '0', '-1', 'Infinity'])('replaces the invalid cleanup retry setting %j and warns once', (setting) => {
  const warn = vi.fn()
  for (let read = 0; read < 2; read++) {
    expect(cleanupProcessSnapshotOptions({ WT_PROCESS_CLEANUP_TIMEOUT_MS: setting }, warn)).toEqual({ retryBudget: { remainingMs: 15_000 } })
  }
  expect(warn.mock.calls).toEqual([[`WT_PROCESS_CLEANUP_TIMEOUT_MS: ${JSON.stringify(setting)} is not a positive number of milliseconds; using 15000\n`]])
})

function cleanupHarness(attempts: Attempt[], setting?: string) {
  const clock = { ms: 100_000 }
  let alive = true
  let stderr = ''
  const run = scriptedRun(attempts, clock, () => alive ? BROKER_ROW : '')
  const killTree = vi.fn(() => { alive = false; return { status: 'ended' } })
  const adapter = createHostAdapter({ platform: 'win32', invoke: { run, now: () => clock.ms, killTree } })
  const fs = { mkdtempSync: () => '/memory/private', readdirSync: () => [{ name: 'call', isDirectory: () => true }], readFileSync: () => '{"pid":42}', rmSync: vi.fn() }
  const process = { env: {}, stderr: { write: (text: string) => { stderr += text } } }
  const sandbox = moduleSandbox({ 'node:fs': fs, 'node:os': { tmpdir: () => '/memory' } }, { process, Date: { now: () => clock.ms } })
  const create = sandbox.load(resolve(import.meta.dirname, '../../../../plugin/bin/lib/host/process-snapshot-budget.mjs')).createCodexBrokerOwnership as (adapter: unknown, env: unknown, options: unknown) => { capture: (pid: number) => number | null, stop: () => string[] }
  const ownership = create(adapter, { WT_PROCESS_CLEANUP_TIMEOUT_MS: setting }, { now: () => clock.ms })
  return { ownership, run, killTree, stderr: () => stderr }
}

const STOPPED = ['stopped broker/app-server process family pid 42 started by this call']

it('broker cleanup completes when every one of its listings takes four seconds', () => {
  const h = cleanupHarness(Array.from({ length: 12 }, () => ({ takesMs: 4_000 })))
  expect(h.ownership.stop()).toEqual(STOPPED)
  expect(h.killTree).toHaveBeenCalledTimes(1)
  expect(h.run.mock.calls.length).toBeGreaterThan(4)
  expect(new Set(timeoutsOf(h.run))).toEqual(new Set([5_000]))
})

it('broker cleanup still completes after its first listing used every extra attempt', () => {
  const h = cleanupHarness([timeout(), { takesMs: 10_000 }, ...Array.from({ length: 12 }, () => ({ takesMs: 4_000 }))], '10000')
  expect(h.ownership.stop()).toEqual(STOPPED)
  expect(h.killTree).toHaveBeenCalledTimes(1)
})

it('a later listing gets its one attempt once the extra time is spent, and kills nothing when it times out', () => {
  const h = cleanupHarness([timeout(), { takesMs: 10_000 }, timeout(), timeout()], '10000')
  expect(h.ownership.stop()).toEqual([`app-server cleanup unavailable for owned broker pid 42: ${TIMED_OUT}`])
  expect(timeoutsOf(h.run)).toEqual([5_000, 10_000, 5_000])
  expect(h.killTree).not.toHaveBeenCalled()
})

it('a listing taken while the companion still runs is not retried', () => {
  const h = cleanupHarness([timeout()])
  expect(h.ownership.capture(41)).toBeNull()
  expect(timeoutsOf(h.run)).toEqual([5_000])
})

it('broker cleanup names the cause of a listing that keeps timing out and kills nothing', () => {
  const h = cleanupHarness(Array.from({ length: 12 }, () => timeout()))
  expect(h.ownership.stop()).toEqual([`app-server cleanup unavailable: broker not captured; ${TIMED_OUT}`])
  expect(timeoutsOf(h.run)).toEqual([5_000, 15_000])
  expect(h.killTree).not.toHaveBeenCalled()
})

it('broker cleanup completes under an invalid setting and says which value it used', () => {
  const h = cleanupHarness([timeout()], '15s')
  expect(h.ownership.stop()).toEqual(STOPPED)
  expect(h.stderr()).toBe('WT_PROCESS_CLEANUP_TIMEOUT_MS: "15s" is not a positive number of milliseconds; using 15000\n')
})
