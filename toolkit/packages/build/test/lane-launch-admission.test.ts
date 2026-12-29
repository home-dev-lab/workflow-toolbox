import fs, { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { EventEmitter } from 'node:events'
import os, { tmpdir } from 'node:os'
import * as path from 'node:path'
import * as url from 'node:url'
import { join, relative } from 'node:path'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { inProcessCli } from './helpers/in-process-cli.mjs'
// @ts-expect-error runtime .mjs helper
import { memoryFiles } from './helpers/unit-memory-files.mjs'
// @ts-expect-error runtime .mjs module
import { DEFAULT_MAX, LANE_PROCESS_NAMES } from '../../../../plugin/bin/lib/wt-lane-saturation-core.mjs'
// @ts-expect-error runtime .mjs module
import { validateLaneTiming } from '../../../../plugin/bin/lib/lane-deadline-core.mjs'
// @ts-expect-error runtime .mjs module
import { launcherEnvIdentity, launcherId } from '../../../../plugin/bin/lib/launcher-routing.mjs'

const roots: string[] = []
const PLATFORMS = ['linux', 'darwin', 'win32'] as const
const immediateWait = async () => {}
async function load() {
  // @ts-expect-error runtime .mjs module
  const admission = await import('../../../../plugin/bin/lib/host/lane-launch-admission.mjs')
  return { ...admission,
    acquireLaneAdmissionLock: (file: string, options = {}) => admission.acquireLaneAdmissionLock(file, { wait: immediateWait, ...options }),
    withLaneLaunchAdmission: (launch: Parameters<Admission>[0], options = {}) => admission.withLaneLaunchAdmission(launch, { wait: immediateWait, ...options }),
  }
}
const bin = new URL('../../../../plugin/bin/', import.meta.url)
type Admission = (launch: (lease: Lease) => number | Promise<number>, options: Record<string, unknown>) => Promise<number>
let launcherSource: string
beforeAll(() => { launcherSource = readFileSync(new URL('wt-lane.mjs', bin), 'utf8') })

function deferred() {
  let resolve = () => {}
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

// Execute the complete production decision and mutex with memory files, a fixed clock,
// explicit poll continuations, and adapter doubles. No host process or real timer is read.
function unitAdmission() {
  const root = path.resolve(tmpdir(), 'lane-admission-unit')
  const files = memoryFiles(() => 0)
  files.mkdirSync(root, { recursive: true })
  const polls: (() => void)[] = []
  const polling = new EventEmitter()
  const delay = vi.fn(() => new Promise<void>((resolve) => { polls.push(resolve); polling.emit('poll') }))
  const process = Object.assign(new EventEmitter(), { pid: 42, platform: 'linux' })
  const adapter = { readProcessIdentity: vi.fn(() => ({ status: 'known', startIdentity: 'unit-birth' })),
    readProcessExecutionState: vi.fn(() => ({ status: 'alive' })) }
  const globals = { process, performance: { now: () => 0, timeOrigin: 0 } }
  const modules = { 'node:fs': files, 'node:path': path, 'node:timers/promises': { setTimeout: delay },
    'node:crypto': { randomUUID: vi.fn(() => `claim-${serial++}`) }, './adapter.mjs': { hostAdapter: adapter } }
  let serial = 0
  const lock = inProcessCli(new URL('lib/host/lane-admission-lock.mjs', bin), { modules, globals }).exports
  const admission = inProcessCli(new URL('lib/host/lane-launch-admission.mjs', bin), { globals, modules: { ...modules,
    './lane-admission-lock.mjs': lock, './lane-host-dir.mjs': {},
    '../wt-lane-saturation-core.mjs': { DEFAULT_MAX, LANE_PROCESS_NAMES } } }).exports
  return { root, files, polls, delay, nextPoll: () => new Promise<void>((resolve) => { polling.once('poll', resolve) }),
    lockPath: join(root, 'launch-admission.lock'),
    admit: admission.withLaneLaunchAdmission as Admission }
}

// Only imports reached by parsing and admission are provided. Every launcher side effect
// is an observed double; accidentally reaching the worker path fails the refusal test.
function privateLauncher() {
  const host = unitAdmission()
  const { root, files, admit } = host
  const artifacts = join(root, 'host')
  const worker = vi.fn(() => { expect.unreachable('refused launch must not create a worker') })
  const record = vi.fn(() => { expect.unreachable('refused launch must not read or create a supervision record') })
  const modules = Object.fromEntries([...launcherSource.matchAll(/^import .* from '([^']+)'/gm)].map((match) => [match[1], {}]))
  Object.assign(modules, { 'node:fs': files, 'node:path': path, 'node:url': url,
    'node:child_process': { spawn: worker, spawnSync: worker }, 'node:os': { constants: { signals: {} } },
    './lib/host/entry-guard.mjs': { isInvokedDirectly: () => false },
    './lib/host/lane-host-dir.mjs': { laneHostDir: () => artifacts, laneHostStateRoot: () => root },
    './lib/host/lane-sandbox.mjs': { laneWritableForLaunch: () => () => false },
    './lib/host/lane-launch-admission.mjs': { withLaneLaunchAdmission: admit },
    './lib/lane-deadline-core.mjs': { validateLaneTiming }, './lib/launcher-routing.mjs': { launcherEnvIdentity, launcherId },
    './lib/lane-supervisor-core.mjs': { readCurrentSupervision: record } })
  const process = { platform: 'linux', env: {}, argv: ['/node', '/fixture'], uptime: () => 0 }
  const main = inProcessCli(new URL('wt-lane.mjs', bin), { source: launcherSource, modules, globals: { process } }).exports.main
  return { ...host, artifacts, worker, record, main: main as (options: Record<string, unknown>) => Promise<number> }
}
// A path production hands back must lie inside the case's private root; rebuild it from that root.
function inside(root: string, file: string) {
  const rest = relative(root, file)
  expect(rest.startsWith('..'), `${file} escapes ${root}`).toBe(false)
  return join(root, rest)
}
// @ts-expect-error runtime .mjs module
const adapter = () => import('../../../../plugin/bin/lib/host/adapter.mjs')
// The admission lock and its sibling files (`<lock>.reclaim`, `<lock>.<token>.claim`) inside the case's private root.
function lockSibling(root: string, suffix: string) {
  return join(root, `launch-admission.lock${suffix}`)
}
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'lane-admission-'))
  roots.push(root)
  return { root, lockPath: lockSibling(root, '') }
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it.each([16, 19])('T1 refuses an exported wt-lane launch at %i before any worker, snapshot or record', async (count) => {
  const { root, lockPath, artifacts, main, files, worker, record, delay } = privateLauncher()
  const messages: string[] = []
  const code = await main({ argv: ['--dir', root, '--model', 'openai/gpt-6.1-sol', '--brief', join(root, 'brief.md')], admissionOptions: {
    lockPath, counter: () => ({ state: 'ok', count, pids: [] }), warn: (line: string) => messages.push(line),
  } })
  expect(code).toBe(1)
  expect(messages.join('\n')).toContain(`Refused: ${count} lanes running, cap 16`)
  expect(worker).not.toHaveBeenCalled()
  expect(record).not.toHaveBeenCalled()
  expect(files.existsSync(artifacts)).toBe(false)
  expect(files.readdirSync(root)).toEqual([])
  expect(delay).not.toHaveBeenCalled()
})

it('T1 names the lanes queued on the suite lock that the refusal did not count', async () => {
  const { root, lockPath, main, files, worker, record } = privateLauncher()
  const messages: string[] = []
  const code = await main({ argv: ['--dir', root, '--model', 'openai/gpt-6.1-sol', '--brief', join(root, 'brief.md')], admissionOptions: {
    lockPath, counter: () => ({ state: 'ok', count: 16, pids: [], liveCount: 19, excludedCount: 3 }), warn: (line: string) => messages.push(line),
  } })
  expect(code).toBe(1)
  expect(messages).toEqual(['wt-lane: Refused: 16 lanes running (3 queued on the suite lock, not counted), cap 16; wait for a lane to exit, then retry the same wt-lane command'])
  expect(worker).not.toHaveBeenCalled()
  expect(record).not.toHaveBeenCalled()
  expect(files.readdirSync(root)).toEqual([])
})

it.each(Array.from({ length: 16 }, (_, count) => count))('T1 admits %i lanes counted below the cap', async (count) => {
  const { root, files, lockPath, admit, delay } = unitAdmission()
  const launch = vi.fn(() => 0)
  const warn = vi.fn()
  expect(await admit(launch, { lockPath, counter: () => ({ state: 'ok', count, pids: [] }), warn })).toBe(0)
  expect(launch).toHaveBeenCalledOnce()
  expect(warn).not.toHaveBeenCalled()
  expect(delay).not.toHaveBeenCalled()
  expect(files.readdirSync(root)).toEqual([])
})

it('T2 serialises concurrent admissions at 15 until the first child is counted', async () => {
  const { lockPath, admit, files, polls, delay, nextPoll } = unitAdmission()
  let visible = false
  let launches = 0
  const started = deferred(), published = deferred()
  const counter = () => ({ state: 'ok', count: visible ? 16 : 15, pids: visible ? [42] : [] })
  const launch = async (lease: { waitUntilVisible: (readPid: () => number) => Promise<void> }) => {
    launches += 1
    started.resolve()
    await published.promise
    await lease.waitUntilVisible(() => 42)
    return 0
  }
  const options = { lockPath, counter, warn: () => {}, readProcesses: () => ({ processes: [] }) }
  const first = admit(launch, options)
  const second = admit(launch, options)
  await started.promise
  expect(launches).toBe(1)
  expect(files.existsSync(lockPath)).toBe(true)
  visible = true
  const confirming = nextPoll()
  published.resolve()
  await confirming
  expect(polls).toHaveLength(2)
  polls.pop()!() // Confirm the child's second observation while the successor remains parked.
  expect(await first).toBe(0)
  polls.shift()!()
  const codes = [0, await second]
  expect(codes.sort()).toEqual([0, 1])
  expect(launches).toBe(1)
  expect(delay).toHaveBeenCalledTimes(2)
  expect(files.existsSync(lockPath)).toBe(false)
})

it.each(['pgrep unavailable', 'malformed pid', 'counter timed out'])('T3 explicitly warns and admits an unknown count: %s', async (reason) => {
  const { lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  const messages: string[] = []
  let launched = false
  const code = await withLaneLaunchAdmission(async (lease: { waitUntilVisible: (readPid: () => null) => Promise<void> }) => {
    launched = true
    await lease.waitUntilVisible(() => null)
    return 0
  }, { lockPath, counter: () => ({ state: 'unknown', reason }), warn: (line: string) => messages.push(line) })
  expect(code).toBe(0)
  expect(launched).toBe(true)
  expect(messages).toEqual([`wt-lane: lane count NOT MEASURED: ${reason}`])
  expect(existsSync(lockPath)).toBe(false)
})

it('uses the shared counter names and has a separate fixed hard cap', async () => {
  const { lockPath } = setup()
  const { LANE_LAUNCH_CAP, withLaneLaunchAdmission } = await load()
  const calls: unknown[] = []
  await withLaneLaunchAdmission(() => 0, { lockPath, counter: (...args: unknown[]) => {
    calls.push(args)
    return { state: 'ok', count: 0, pids: [] }
  } })
  expect(LANE_LAUNCH_CAP).toBe(16)
  expect(calls).toEqual([[['opencode', 'codex']]])
})

it.each(PLATFORMS)('derives a stable user state lock on %s', async (platform) => {
  const { root } = setup()
  const { laneLaunchAdmissionLockPath } = await load()
  // The state helper rejects foreign Windows spelling on a POSIX host; inject its base
  // for this branch, as the existing host-state tests do for simulated platforms.
  const file = laneLaunchAdmissionLockPath({ platform, home: root, ...(platform === 'win32' ? { base: root } : {}), env: {}, insideSandbox: false })
  const parts = { linux: ['.local', 'state'], darwin: ['Library', 'Application Support'], win32: [] }[platform]!
  if (platform !== 'win32') expect(file).toBe(join(root, ...parts, 'wt-lane-host', 'launch-admission.lock'))
  else expect(file).toBe(join(root, 'wt-lane-host', 'launch-admission.lock'))
})

it('T4 reclaims a positively dead owner, not an old live owner', async () => {
  const { lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  writeFileSync(lockPath, JSON.stringify({ pid: 2147483647, startIdentity: 'dead', token: 'dead' }))
  expect(await withLaneLaunchAdmission(() => 0, { lockPath, counter: () => ({ state: 'ok', count: 0, pids: [] }) })).toBe(0)
  const options = { lockPath, counter: () => ({ state: 'ok', count: 0, pids: [] }), waitMs: 0 }
  await withLaneLaunchAdmission(async () => {
    const before = readFileSync(lockPath, 'utf8')
    utimesSync(lockPath, new Date(0), new Date(0))
    await expect(withLaneLaunchAdmission(() => 0, options)).rejects.toThrow('admission lock')
    expect(readFileSync(lockPath, 'utf8')).toBe(before)
    return 0
  }, options)
  expect(existsSync(lockPath)).toBe(false)
})

it('T4 releases the lock after a throwing counter or launch', async () => {
  const { lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  await expect(withLaneLaunchAdmission(() => 0, { lockPath, counter: () => { throw new Error('counter broke') } })).rejects.toThrow('counter broke')
  expect(existsSync(lockPath)).toBe(false)
  await expect(withLaneLaunchAdmission(() => { throw new Error('spawn broke') }, { lockPath, counter: () => ({ state: 'ok', count: 0, pids: [] }) })).rejects.toThrow('spawn broke')
  expect(existsSync(lockPath)).toBe(false)
})

it.each([false, true])('only stops the verified original worker on failure (verified=%s)', async (verified) => {
  const { lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  const calls: number[] = []
  const messages: string[] = []
  const pid = 2147483600
  await expect(withLaneLaunchAdmission((lease: { trackWorker: (pid: number, verify: () => boolean) => void }) => {
    lease.trackWorker(pid, () => verified)
    throw Error('launch broke')
  }, { lockPath, counter: () => ({ state: 'ok', count: 0, pids: [] }),
    warn: (line: string) => messages.push(line), stopWorker: (worker: number) => { calls.push(worker); return { status: 'ended' } } })).rejects.toThrow('launch broke')
  expect(calls).toEqual(verified ? [pid] : [])
  expect(messages).toEqual(verified ? [] : ['wt-lane: admission worker cleanup NOT CONFIRMED: identity changed or not measured'])
  expect(existsSync(lockPath)).toBe(false)
})

it('holds admission through an invisible child and explicitly times out', async () => {
  const { lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  let now = 0
  await expect(withLaneLaunchAdmission(async (lease: { trackWorker: (pid: number) => void, waitUntilVisible: (readPid: () => null) => Promise<void> }) => {
    expect(existsSync(lockPath)).toBe(true)
    lease.trackWorker(2147483647)
    await lease.waitUntilVisible(() => null)
    return 0
  }, { lockPath, counter: () => ({ state: 'ok', count: 15, pids: [] }), clock: () => now++, visibilityMs: 2, pollMs: 0,
    workerFinished: () => false, warn: () => {} })).rejects.toThrow('new lane was not visible')
  expect(existsSync(lockPath)).toBe(false)
})

it('releases promptly when a failed worker and its process group are already gone', async () => {
  const { lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  expect(await withLaneLaunchAdmission(async (lease: { trackWorker: (pid: number) => void, waitUntilVisible: (readPid: () => null) => Promise<void> }) => {
    lease.trackWorker(2147483647)
    await lease.waitUntilVisible(() => null)
    return 0
  }, { lockPath, counter: () => ({ state: 'ok', count: 0, pids: [] }) })).toBe(0)
  expect(existsSync(lockPath)).toBe(false)
})

it('keeps an unreadable claim rather than guessing its owner died', async () => {
  const { lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  writeFileSync(lockPath, 'not JSON')
  await expect(withLaneLaunchAdmission(() => 0, { lockPath, waitMs: 0 })).rejects.toThrow('admission lock')
  expect(readFileSync(lockPath, 'utf8')).toBe('not JSON')
})

it('does not mistake an unrelated count increase for its own child', async () => {
  const { lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  let now = 0
  await expect(withLaneLaunchAdmission(async (lease: { waitUntilVisible: (readPid: () => number) => Promise<void> }) => {
    await lease.waitUntilVisible(() => 42)
    return 0
  }, { lockPath, counter: () => ({ state: 'ok', count: 15, pids: [99] }), clock: () => now++, visibilityMs: 2, pollMs: 0 })).rejects.toThrow('new lane was not visible')
})

it('counts an opencode descendant behind a sandbox wrapper before releasing', async () => {
  const { lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  let visible = false
  const code = await withLaneLaunchAdmission(async (lease: { trackWorker: (pid: number) => void, waitUntilVisible: (readPid: () => number) => Promise<void> }) => {
    lease.trackWorker(40)
    visible = true
    await lease.waitUntilVisible(() => 41)
    return 0
  }, { lockPath, counter: () => ({ state: 'ok', count: visible ? 16 : 15, pids: visible ? [43] : [] }),
    readProcesses: () => ({ processes: [{ pid: 43, ppid: 42 }, { pid: 42, ppid: 41 }, { pid: 41, ppid: 40 }] }) })
  expect(code).toBe(0)
  expect(existsSync(lockPath)).toBe(false)
})

it('releases when a short-lived worker has already completed between polls', async () => {
  const { lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  const code = await withLaneLaunchAdmission(async (lease: { waitUntilVisible: (readPid: () => null, terminal: () => boolean) => Promise<void> }) => {
    await lease.waitUntilVisible(() => null, () => true)
    return 0
  }, { lockPath, counter: () => ({ state: 'ok', count: 15, pids: [] }) })
  expect(code).toBe(0)
  expect(existsSync(lockPath)).toBe(false)
})

it('win32 defaults to an explicit unmeasured warning without invoking pgrep', async () => {
  const { lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  const messages: string[] = []
  expect(await withLaneLaunchAdmission(() => 0, { lockPath, platform: 'win32', warn: (line: string) => messages.push(line) })).toBe(0)
  expect(messages).toEqual(['wt-lane: lane count NOT MEASURED: pgrep is unavailable on win32'])
})

it('does not let per-worktree state overrides split the machine-shared lock', async () => {
  const { root } = setup()
  const { laneLaunchAdmissionLockPath } = await load()
  expect(laneLaunchAdmissionLockPath({ home: root, platform: 'linux', env: { WT_LANE_HOST_STATE: join(root, 'project-state') } }))
    .toBe(join(root, '.local', 'state', 'wt-lane-host', 'launch-admission.lock'))
})

it('uses the OS profile home even when a project isolates HOME', async () => {
  const { root } = setup()
  const { laneLaunchAdmissionLockPath } = await load()
  const env = { HOME: join(root, 'project-home'), USERPROFILE: join(root, 'project-home') }
  const profile = vi.spyOn(os, 'userInfo').mockReturnValue({ homedir: join(root, 'account-home'),
    username: 'fixture', uid: 1007, gid: 1007, shell: '/bin/sh' })
  try {
    expect(laneLaunchAdmissionLockPath({ platform: 'linux', env }))
      .toBe(join(root, 'account-home', '.local', 'state', 'wt-lane-host', 'launch-admission.lock'))
    expect(profile).toHaveBeenCalledOnce()
  } finally { profile.mockRestore() }
})

it('reclaims a reused PID only when its recorded birth identity differs', async () => {
  const { lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startIdentity: 'previous-birth', token: 'reused' }))
  expect(await withLaneLaunchAdmission(() => 0, { lockPath, counter: () => ({ state: 'ok', count: 0, pids: [] }) })).toBe(0)
  expect(existsSync(lockPath)).toBe(false)
})

it.each(['empty', 'dead'])('recovers a %s abandoned reclaim mutex', async (state) => {
  const { root, lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  const reclaim = lockSibling(root, '.reclaim')
  mkdirSync(reclaim)
  if (state === 'dead') writeFileSync(join(reclaim, 'dead'), JSON.stringify({ pid: 2147483647, startIdentity: 'old', token: 'dead' }))
  expect(await withLaneLaunchAdmission(() => 0, { lockPath, counter: () => ({ state: 'ok', count: 0, pids: [] }) })).toBe(0)
  expect(existsSync(reclaim)).toBe(false)
})

it('warns if measurement becomes unknown while waiting for child visibility', async () => {
  const { lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  let calls = 0
  const messages: string[] = []
  expect(await withLaneLaunchAdmission(async (lease: { waitUntilVisible: (readPid: () => null) => Promise<void> }) => {
    await lease.waitUntilVisible(() => null)
    return 0
  }, { lockPath, counter: () => ++calls === 1 ? { state: 'ok', count: 0, pids: [] } : { state: 'unknown', reason: 'counter disappeared' }, warn: (line: string) => messages.push(line) })).toBe(0)
  expect(messages).toEqual(['wt-lane: lane count NOT MEASURED: counter disappeared'])
})

it('reads a visibility measurement state only once before admitting its unknown evidence', async () => {
  const { lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  let calls = 0
  let stateReads = 0
  let now = 0
  const messages: string[] = []
  const unknown = { get state() { return ++stateReads === 1 ? 'unknown' : 'ok' }, reason: 'counter unavailable' }
  const result = await withLaneLaunchAdmission(async (lease: Lease) => {
    lease.trackWorker(40, () => true)
    await lease.waitUntilVisible(() => null)
    return 0
  }, { lockPath, counter: () => ++calls === 1 ? { state: 'ok', count: 0, pids: [] } : unknown,
    clock: () => now++, visibilityMs: 2, pollMs: 0, workerFinished: () => false, stopWorker: () => ({ status: 'ended' }),
    warn: (line: string) => messages.push(line) }).catch(String)
  expect(result, 'a visibility observation must not reread its counter state').toBe(0)
  expect(stateReads).toBe(1)
  expect(messages).toEqual(['wt-lane: lane count NOT MEASURED: counter unavailable'])
})

type Lease = { trackWorker: (pid: number, verify?: () => boolean) => void, waitUntilVisible: (readPid: () => number | null) => Promise<void> }

type GracePoll = { child?: number | null, pids?: number[], excluded?: { pid: number }[], time?: number }
const UNCOUNTED_WARNING = 'wt-lane: lane child pid 41 is not countable: no opencode/codex process in its family for 5s; admission released; this lane is NOT counted against the cap of 16'

async function graceAdmission(observe: (poll: number) => GracePoll, concurrent = false, visibilityMs = 1_000_000,
  behavior: { repeat?: boolean, throwingWarn?: boolean, graceMs?: number } = {}) {
  const { lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  const messages: string[] = []
  const stopped: number[] = []
  let poll = 0
  let reads = 0
  let launches = 0
  let now = 0
  let sample: GracePoll = {}
  const options = { lockPath, clock: () => now, visibilityMs, uncountedGraceMs: behavior.graceMs ?? 5_000, pollMs: 0,
    workerFinished: () => false, warn: (line: string) => { messages.push(line); if (behavior.throwingWarn) throw Error('warning failed') },
    stopWorker: (pid: number) => { stopped.push(pid); return { status: 'ended' } },
    readProcesses: () => ({ processes: [{ pid: 43, ppid: 42 }, { pid: 42, ppid: 41 }, { pid: 41, ppid: 40 }] }),
    counter: () => {
      if (launches) {
        sample = observe(++poll)
        now = sample.time ?? (poll > 20 ? 2_000_000 : poll * 1_000)
      }
      return { state: 'ok', count: concurrent ? 15 + Number(Boolean(sample.pids?.includes(43))) : 3,
        pids: sample.pids ?? [900, 901, 902], excluded: sample.excluded ?? [] }
    } }
  const launch = async (lease: Lease) => {
    launches++
    lease.trackWorker(40, () => true)
    await lease.waitUntilVisible(() => { reads++; return sample.child === undefined ? 41 : sample.child })
    if (behavior.repeat) await lease.waitUntilVisible(() => { reads++; return 41 })
    return 0
  }
  const first = withLaneLaunchAdmission(launch, options).catch((error: Error) => error.message)
  const results = await Promise.all(concurrent ? [first, withLaneLaunchAdmission(launch, options)] : [first])
  expect(existsSync(lockPath), 'every admission path must release its private claim').toBe(false)
  return { results, messages, stopped, poll, reads, launches, now }
}

it('uncounted grace: releases an unnamed family promptly with one full warning and no worker stop', async () => {
  const result = await graceAdmission(() => ({}))
  expect(result.results, 'an uncountable live child must be admitted instead of timing out').toEqual([0])
  expect(result.messages).toEqual([UNCOUNTED_WARNING])
  expect(result.stopped).toEqual([])
  expect(result.reads, 'readPid must be called once per visibility poll').toBe(result.poll)
  expect(result.now, 'the grace is measured from first sighting, not the visibility deadline').toBe(6_000)
})

it('uncounted grace: unnamed polls followed by a stable bwrap descendant release silently within grace', async () => {
  const result = await graceAdmission((poll) => ({ pids: poll >= 3 ? [43] : [] }))
  expect(result.results).toEqual([0])
  expect(result.messages).toEqual([])
  expect(result.stopped).toEqual([])
  expect(result.reads, 'the same descendant must be counted on two consecutive polls').toBe(4)
})

it('uncounted grace: a child never published still reaches the visibility timeout', async () => {
  const result = await graceAdmission(() => ({ child: null }))
  expect(result.results).toEqual([expect.stringContaining('new lane was not visible to the counter within 1000000ms')])
  expect(result.messages).toEqual([])
  expect(result.stopped).toEqual([40])
  expect(result.now).toBeGreaterThan(5_000)
})

it.each([41, 42])('uncounted grace: named but lock-excluded family pid %i retains the existing timeout', async (pid) => {
  const result = await graceAdmission(() => ({ pids: [], excluded: [{ pid }] }))
  expect(result.results).toEqual([expect.stringContaining('new lane was not visible to the counter within 1000000ms')])
  expect(result.messages).toEqual([])
  expect(result.stopped).toEqual([40])
})

it('uncounted grace: a late child receives its full grace past the original visibility deadline', async () => {
  const result = await graceAdmission((poll) => ({ child: poll === 1 ? null : 41, time: 997_000 + poll * 1_000 }))
  expect(result.results, 'first child publication must extend a nearly expired deadline').toEqual([0])
  expect(result.messages).toEqual([UNCOUNTED_WARNING])
  expect(result.stopped).toEqual([])
  expect(result.now).toBe(1_004_000)
})

it('uncounted grace: grace at least as long as visibility preserves the explicit deadline without warning', async () => {
  for (const visibilityMs of [5_000, 4_000]) {
    const result = await graceAdmission((poll) => ({ child: poll < 3 ? null : 41 }), false, visibilityMs)
    expect(result.results).toEqual([expect.stringContaining(`new lane was not visible to the counter within ${visibilityMs}ms`)])
    expect(result.messages).toEqual([])
    expect(result.stopped).toEqual([40])
    expect(result.now).toBe(visibilityMs)
  }
})

it.each([41, 42])('uncounted grace: a family pid %i named for one poll cannot silently release admission', async (pid) => {
  const result = await graceAdmission((poll) => ({ pids: poll === 2 ? [pid] : [] }))
  expect(result.results).toEqual([0])
  expect(result.messages, 'a transient process name must not hide an uncountable lane').toEqual([UNCOUNTED_WARNING])
  expect(result.stopped).toEqual([])
  expect(result.reads).toBe(8)
})

it('uncounted grace: preflight longer than grace does not start the child grace early', async () => {
  const result = await graceAdmission((poll) => ({ child: poll < 8 ? null : 41, pids: poll >= 9 ? [43] : [] }))
  expect(result.results).toEqual([0])
  expect(result.messages).toEqual([])
  expect(result.stopped).toEqual([])
  expect(result.reads, 'null child polls cannot consume the grace or confirmation').toBe(10)
})

it('uncounted grace: two launchers retain the cap while a delayed lane becomes counted within grace', async () => {
  const result = await graceAdmission((poll) => ({ pids: poll >= 3 ? [43] : [] }), true)
  expect(result.results.sort()).toEqual([0, 1])
  expect(result.launches).toBe(1)
  expect(result.messages).toEqual(['wt-lane: Refused: 16 lanes running, cap 16; wait for a lane to exit, then retry the same wt-lane command'])
  expect(result.stopped).toEqual([])
  expect(result.reads).toBe(4)
})

it('uncounted grace: alternating named descendants never confirm the same pid twice', async () => {
  const result = await graceAdmission((poll) => ({ pids: poll % 2 ? [42] : [43] }))
  expect(result.results).toEqual([expect.stringContaining('new lane was not visible to the counter within 1000000ms')])
  expect(result.messages).toEqual([])
  expect(result.stopped).toEqual([40])
})

it('uncounted grace: a replacement child gets its own full grace and warning pid', async () => {
  const result = await graceAdmission((poll) => ({ child: poll === 1 ? 41 : 42, time: poll === 1 ? 1_000 : 4_000 + poll * 1_000 }))
  expect(result.results).toEqual([0])
  expect(result.messages).toEqual([UNCOUNTED_WARNING.replace('pid 41', 'pid 42')])
  expect(result.stopped).toEqual([])
  expect(result.reads).toBe(result.poll)
  expect(result.now, 'a replacement cannot inherit the old child grace').toBe(11_000)
})

it('uncounted grace: a stable counted descendant confirms while the direct child alternates names', async () => {
  const result = await graceAdmission((poll) => ({ pids: poll % 2 ? [41, 42] : [42] }))
  expect(result.results, 'the stable descendant must remain in every confirmation set').toEqual([0])
  expect(result.messages).toEqual([])
  expect(result.stopped).toEqual([])
  expect(result.reads).toBe(2)
})

it('uncounted grace: a first counted observation at the deadline gets one confirming poll', async () => {
  const result = await graceAdmission((poll) => poll === 1 ? { time: 0, pids: [], excluded: [{ pid: 42 }] }
    : { pids: [42], time: 1_000_000 + (poll - 2) * 25 })
  expect(result.results, 'a healthy lane first counted at expiry must have a confirmation poll').toEqual([0])
  expect(result.messages).toEqual([])
  expect(result.stopped).toEqual([])
  expect(result.reads).toBe(3)
})

it('uncounted grace: an unconfirmed deadline observation gets exactly one extra poll then timeout', async () => {
  const result = await graceAdmission((poll) => poll === 1 ? { time: 0, pids: [], excluded: [{ pid: 42 }] }
    : { pids: poll < 5 ? [poll % 2 ? 42 : 43] : [], excluded: [{ pid: 42 }], time: 1_000_000 + (poll - 2) * 25 })
  expect(result.results).toEqual([expect.stringContaining('new lane was not visible to the counter within 1000000ms')])
  expect(result.messages).toEqual([])
  expect(result.stopped).toEqual([40])
  expect(result.reads, 'changing counted pids cannot renew the confirmation allowance').toBe(3)
})

it.each(['counted', 'excluded'])('uncounted grace: recent %s evidence resets the continuous unnamed grace', async (kind) => {
  const result = await graceAdmission((poll) => {
    if (poll === 1) return { time: 0, pids: [] }
    if (poll === 2) return { time: 29_990, pids: kind === 'counted' ? [42] : [], excluded: kind === 'excluded' ? [{ pid: 42 }] : [] }
    if (poll === 3) return { time: 30_020, pids: [] }
    return { time: 30_030 + (poll - 4) * 25, pids: [42] }
  }, false, 1_000_000, { graceMs: 30_000 })
  expect(result.results).toEqual([0])
  expect(result.messages, 'one unnamed poll after recent named evidence cannot release admission').toEqual([])
  expect(result.stopped).toEqual([])
  expect(result.reads).toBe(5)
})

it('uncounted grace: a null child read interrupts unnamed evidence and starts a fresh full grace', async () => {
  const result = await graceAdmission((poll) => ({ child: poll === 2 ? null : 41, time: poll === 1 ? 1_000 : 4_000 + poll * 1_000 }))
  expect(result.results).toEqual([0])
  expect(result.messages).toEqual([UNCOUNTED_WARNING])
  expect(result.stopped).toEqual([])
  expect(result.now, 'missing child evidence cannot consume the unnamed grace').toBe(12_000)
})

it('uncounted grace: changing child roots resets a shared descendant confirmation', async () => {
  const result = await graceAdmission((poll) => ({ child: poll === 1 ? 41 : 42, pids: [43] }))
  expect(result.results).toEqual([0])
  expect(result.messages).toEqual([])
  expect(result.stopped).toEqual([])
  expect(result.reads, 'a shared descendant cannot confirm across different child roots').toBe(3)
})

it('uncounted grace: a null child read cannot confirm the preceding counted observation', async () => {
  const result = await graceAdmission((poll) => ({ child: poll === 2 ? null : 41, pids: [42] }))
  expect(result.results).toEqual([0])
  expect(result.messages).toEqual([])
  expect(result.stopped).toEqual([])
  expect(result.reads).toBe(4)
})

it('uncounted grace: a second wait on the released lease returns without another warning or poll', async () => {
  const result = await graceAdmission(() => ({}), false, 1_000_000, { repeat: true })
  expect(result.results).toEqual([0])
  expect(result.messages, 'the named warning belongs to the lease, not each wait invocation').toEqual([UNCOUNTED_WARNING])
  expect(result.stopped).toEqual([])
  expect(result.reads).toBe(6)
})

it('uncounted grace: a throwing warning callback cannot stop an already released worker', async () => {
  const result = await graceAdmission(() => ({}), false, 1_000_000, { throwingWarn: true })
  expect(result.results).toEqual(['warning failed'])
  expect(result.messages).toEqual([UNCOUNTED_WARNING])
  expect(result.stopped, 'the worker is visible before warning delivery can throw').toEqual([])
})

// Worker 40 runs a counted preflight probe 41; its real lane spawn is 50, wrapped 50 -> 51 -> 52.
const PREFLIGHT_TREE = { processes: [{ pid: 41, ppid: 40 }, { pid: 50, ppid: 40 }, { pid: 51, ppid: 50 }, { pid: 52, ppid: 51 }] }

it.each([
  ['a counted preflight probe while no lane spawn is recorded', null, [41], false],
  ['a counted preflight probe beside a recorded lane spawn', 50, [41], false],
  ['a counted descendant of the recorded lane spawn', 50, [41, 52], true],
] as const)('visibility from %s (childPid=%s, counted=%j) releases=%s', async (_label, childPid, pids, released) => {
  const { lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  let now = 0
  const admission = withLaneLaunchAdmission(async (lease: Lease) => {
    lease.trackWorker(40, () => false)
    await lease.waitUntilVisible(() => childPid)
    return 0
  }, { lockPath, counter: () => ({ state: 'ok', count: 15, pids: [...pids] }), readProcesses: () => PREFLIGHT_TREE,
    clock: () => now++, visibilityMs: 2, pollMs: 0, workerFinished: () => false, warn: () => {} })
  if (released) expect(await admission).toBe(0)
  else await expect(admission).rejects.toThrow('new lane was not visible')
  expect(existsSync(lockPath)).toBe(false)
})

it.each([
  [{ status: 'ended' }, true, 'worker cleanup: ended (force-stop of worker pid 2147483600 accepted; its exit was not observed)'],
  [{ status: 'unavailable', reason: 'EPERM' }, true, 'worker cleanup: NOT CONFIRMED: EPERM'],
  [{ status: 'ended' }, false, 'worker cleanup: NOT CONFIRMED: identity changed or not measured'],
] as const)('a visibility timeout states the observed cleanup outcome (%j, verified=%s)', async (result, verified, expected) => {
  const { lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  const calls: number[] = []
  let now = 0
  const error = await withLaneLaunchAdmission(async (lease: Lease) => {
    lease.trackWorker(2147483600, () => verified)
    await lease.waitUntilVisible(() => null)
    return 0
  }, { lockPath, counter: () => ({ state: 'ok', count: 15, pids: [] }), clock: () => now++, visibilityMs: 2, pollMs: 0,
    workerFinished: () => false, warn: () => {}, stopWorker: (pid: number) => { calls.push(pid); return result } }).catch((caught: Error) => caught)
  expect(String(error)).toContain(expected)
  expect(String(error)).not.toContain('stopping its worker')
  expect(calls).toEqual(verified ? [2147483600] : [])
})

it.each([false, true])('an acquisition timeout names the live owner without suggesting deletion (reclaim guard=%s)', async (guard) => {
  const { root, lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  const owner = JSON.stringify({ pid: process.pid, startIdentity: 'self:another-runtime', token: 'held' })
  writeFileSync(lockPath, owner)
  if (guard) {
    mkdirSync(lockSibling(root, '.reclaim'))
    writeFileSync(join(lockSibling(root, '.reclaim'), 'held'), owner)
  }
  const error = await withLaneLaunchAdmission(() => 0, { lockPath, waitMs: 0 }).catch((caught: Error) => caught)
  expect(String(error)).toContain(`admission lock busy or owner unmeasured: ${lockPath} (owner pid ${process.pid})`)
  // Other scripts may hold this lock too: the remedy is keyed on the claim's process, never on its kind.
  expect(String(error)).not.toContain(`remove ${lockPath}`)
  expect(String(error)).not.toContain('wt-lane launcher')
  if (guard) expect(String(error)).toContain(`reclaim guard ${lockPath}.reclaim is present`)
  expect(readFileSync(lockPath, 'utf8')).toBe(owner)
})

// Removing the staging link fails (EIO) after the claim was or was not published. A published claim
// still reaches the caller and is released; a failed wait keeps its own error. Both report the link.
it.each([
  ['a published claim', false],
  ['a busy lock', true],
] as const)('a staging-link removal failure never loses %s', async (_label, busy) => {
  const { root, lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  const owner = JSON.stringify({ pid: process.pid, startIdentity: 'self:another-runtime', token: 'held' })
  if (busy) writeFileSync(lockPath, owner)
  const messages: string[] = []
  const realRm = fs.rmSync
  vi.spyOn(fs, 'rmSync').mockImplementation((path: Parameters<typeof fs.rmSync>[0], options?: Parameters<typeof fs.rmSync>[1]) => {
    if (/\.claim(?:\.held)?$/.test(String(path))) throw Object.assign(new Error('EIO: unlink failed'), { code: 'EIO' })
    realRm(inside(root, String(path)), options)
  })
  syncBuiltinESMExports()
  let outcome: unknown
  try {
    outcome = await withLaneLaunchAdmission(() => 0, { lockPath, waitMs: 0, counter: () => ({ state: 'ok', count: 0, pids: [] }),
      warn: (line: string) => messages.push(line) }).catch((caught: Error) => caught.message)
  } finally { vi.restoreAllMocks(); syncBuiltinESMExports() }
  if (busy) {
    expect(String(outcome)).toContain('admission lock busy or owner unmeasured')
    expect(readFileSync(lockPath, 'utf8')).toBe(owner)
  } else {
    expect(outcome).toBe(0)
    expect(existsSync(lockPath)).toBe(false)
  }
  expect(messages).toEqual([expect.stringMatching(/^wt-lane: could not remove admission staging link .+\.claim\.held \(EIO\)/)])
  if (busy) {
    const { releaseLaneLaunchAdmission } = await load()
    releaseLaneLaunchAdmission({ file: lockPath, owner: JSON.parse(owner) })
  }
  expect(await withLaneLaunchAdmission(() => 0, { lockPath, waitMs: 0, counter: () => ({ state: 'ok', count: 0, pids: [] }) }), 'a failed unlink must not strand the next admission').toBe(0)
})

it('a visibility timeout cleans its worker once even when the launcher tracks it again afterwards', async () => {
  const { lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  const calls: number[] = []
  const messages: string[] = []
  let now = 0
  const error = await withLaneLaunchAdmission(async (lease: Lease) => {
    lease.trackWorker(2147483600, () => true)
    // launchAndObserve's finally tracks the record's worker again after a throw.
    try { await lease.waitUntilVisible(() => null) } finally { lease.trackWorker(2147483600, () => true) }
    return 0
  }, { lockPath, counter: () => ({ state: 'ok', count: 15, pids: [] }), clock: () => now++, visibilityMs: 2, pollMs: 0,
    workerFinished: () => false, warn: (line: string) => messages.push(line),
    stopWorker: (pid: number) => { calls.push(pid); return { status: 'ended' } } }).catch((caught: Error) => caught)
  expect(String(error)).toContain('worker cleanup: ended (force-stop of worker pid 2147483600 accepted')
  expect(calls).toEqual([2147483600])
  expect(messages).toEqual([])
})

it('admits healthy bounded worker startup beyond the old ninety-second deadline', async () => {
  const { lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  let now = 0
  let reads = 0
  const stopped: number[] = []
  const result = await withLaneLaunchAdmission(async (lease: Lease) => {
    lease.trackWorker(40, () => true)
    await lease.waitUntilVisible(() => { now = 700_000; return ++reads === 1 ? null : 42 })
    return 0
  }, { lockPath, counter: () => ({ state: 'ok', count: 0, pids: [42] }), clock: () => now, pollMs: 0,
    workerFinished: () => false, stopWorker: (pid: number) => { stopped.push(pid); return { status: 'ended' } } }).catch(String)
  expect(result, 'a healthy bounded startup must be admitted').toBe(0)
  expect(stopped).toEqual([])
})

it.each(['unavailable', 'throws'])('warns and admits when ancestry snapshot %s instead of killing its worker', async (failure) => {
  const { lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  const messages: string[] = []
  const stopped: number[] = []
  let now = 0
  const result = await withLaneLaunchAdmission(async (lease: Lease) => {
    lease.trackWorker(40, () => true)
    await lease.waitUntilVisible(() => 41)
    return 0
  }, { lockPath, counter: () => ({ state: 'ok', count: 0, pids: [42] }), readProcesses: () => {
    if (failure === 'throws') throw Error('snapshot unavailable')
    return { supported: false, reason: 'snapshot unavailable' }
  }, clock: () => now++, visibilityMs: 2, pollMs: 0, workerFinished: () => false,
  warn: (line: string) => messages.push(line), stopWorker: (pid: number) => { stopped.push(pid); return { status: 'ended' } } }).catch(String)
  expect(result, 'unmeasured ancestry must admit').toBe(0)
  expect(messages).toEqual(['wt-lane: lane count NOT MEASURED: snapshot unavailable'])
  expect(stopped, 'measurement failure must not stop the admitted worker').toEqual([])
})

it('names the live holder once to a long waiter, never suggesting deletion, and keeps waiting', async () => {
  const { lockPath } = setup()
  const { acquireLaneAdmissionLock, releaseLaneLaunchAdmission } = await load()
  const holder = await acquireLaneAdmissionLock(lockPath)
  const messages: string[] = []
  let now = 0
  // The injected clock announces when the waiter has read 200 s of waiting; the test waits on that event, not on a timer.
  let reached = () => {}
  const longWait = new Promise<void>((resolve) => { reached = resolve })
  const pending = acquireLaneAdmissionLock(lockPath, { clock: () => {
    now += 10_000
    if (now >= 200_000) reached()
    return now
  }, pollMs: 1, warn: (line: string) => messages.push(line) })
  await longWait
  releaseLaneLaunchAdmission(holder)
  const next = await pending
  releaseLaneLaunchAdmission(next)
  expect(messages, 'an indefinite wait must say once who it waits on').toEqual([
    expect.stringContaining(`still waiting for admission lock ${lockPath} (owner pid ${process.pid})`),
  ])
  expect(messages.join('\n')).not.toMatch(/remove/i)
})

it('bounds identity reads for a long waiter behind this process to at most two', async () => {
  const { lockPath } = setup()
  const { acquireLaneAdmissionLock, releaseLaneLaunchAdmission } = await load()
  const { hostAdapter } = await adapter()
  const identity = vi.spyOn(hostAdapter, 'readProcessIdentity')
  const snapshot = vi.spyOn(hostAdapter, 'readProcessSnapshot')
  let holder
  let now = 0
  try {
    holder = await acquireLaneAdmissionLock(lockPath)
    await expect(acquireLaneAdmissionLock(lockPath, { clock: () => (now += 10_000), waitMs: 190_000, pollMs: 1, warn: () => {} })).rejects.toThrow('admission lock')
    expect(identity.mock.calls.length, 'self claims must not read identity on every poll').toBeLessThanOrEqual(2)
    expect(snapshot.mock.calls.length, 'self claims must not read snapshots on every poll').toBeLessThanOrEqual(2)
  } finally { releaseLaneLaunchAdmission(holder); vi.restoreAllMocks() }
})

// A foreign holder record for a PID this file never spawns: its liveness and execution state come only from adapter doubles.
const FOREIGN_PID = 2147483601
function foreignHolder() {
  const { lockPath } = setup()
  writeFileSync(lockPath, JSON.stringify({ pid: FOREIGN_PID, startIdentity: 1000, token: 'foreign-holder', ticket: 1 }))
  return { lockPath, holder: { child: { pid: FOREIGN_PID } } }
}

it.each(PLATFORMS)('bounds foreign identity reads by elapsed time on %s while checking liveness every poll', async (platform) => {
  const { acquireLaneAdmissionLock, releaseLaneLaunchAdmission } = await load()
  releaseLaneLaunchAdmission(await acquireLaneAdmissionLock(join(setup().root, 'warmup.lock')))
  const { lockPath, holder } = foreignHolder()
  const { hostAdapter } = await adapter()
  const originalPlatform = hostAdapter.platform
  hostAdapter.platform = platform
  const identity = vi.spyOn(hostAdapter, 'readProcessIdentity').mockImplementation((pid: unknown) => platform === 'linux' || pid === process.pid
    ? { status: 'known', startIdentity: 1000 } : { status: 'unknown', reason: 'PROCESS_IDENTITY_UNAVAILABLE' })
  const snapshot = vi.spyOn(hostAdapter, 'readProcessSnapshot').mockReturnValue({ processes: [{ pid: holder.child.pid, startIdentity: 1000 }] })
  vi.spyOn(hostAdapter, 'readProcessExecutionState').mockReturnValue({ status: 'unknown' })
  const realLive = hostAdapter.readProcessLiveness
  const live = vi.spyOn(hostAdapter, 'readProcessLiveness').mockImplementation((pid: unknown) => pid === FOREIGN_PID ? { status: 'alive' } : realLive(pid))
  let now = -100
  try {
    await expect(acquireLaneAdmissionLock(lockPath, { clock: () => (now += 100), waitMs: 2500, pollMs: 1, warn: () => {} })).rejects.toThrow('admission lock')
    const bound = Math.floor(now / 1000) + 1
    expect(identity.mock.calls.filter(([pid]) => pid === holder.child.pid).length, 'foreign identity reads must be bounded by elapsed time, not polls').toBeLessThanOrEqual(bound)
    expect(snapshot.mock.calls.length, 'foreign snapshots must be bounded by elapsed time, not polls').toBeLessThanOrEqual(bound)
    expect(live.mock.calls.filter(([pid]) => pid === holder.child.pid).length, 'signal zero still runs every poll').toBeGreaterThanOrEqual(25)
  } finally { hostAdapter.platform = originalPlatform; vi.restoreAllMocks() }
})

it('rechecks a reused foreign PID at the one-second boundary, without polling identity before then', async () => {
  const { acquireLaneAdmissionLock, releaseLaneLaunchAdmission } = await load()
  const { lockPath, holder } = foreignHolder()
  const { hostAdapter } = await adapter()
  let now = 0
  const reads: number[] = []
  const realIdentity = hostAdapter.readProcessIdentity
  vi.spyOn(hostAdapter, 'readProcessIdentity').mockImplementation((pid: unknown) => {
    if (pid !== holder.child.pid) return realIdentity(pid)
    reads.push(now)
    return { status: 'known', startIdentity: now === 0 ? 1000 : 2000 }
  })
  const realExecution = hostAdapter.readProcessExecutionState
  const checked = deferred()
  let checks = 0
  vi.spyOn(hostAdapter, 'readProcessExecutionState').mockImplementation((pid: unknown) => {
    if (pid !== FOREIGN_PID) return realExecution(pid)
    if (++checks >= 3) checked.resolve()
    return { status: 'alive' }
  })
  let claim
  const pending = acquireLaneAdmissionLock(lockPath, { clock: () => now, pollMs: 1, warn: () => {} })
  try {
    now = 999
    await checked.promise
    expect(reads, 'a live cached birth must last until its re-check boundary').toEqual([0])
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).pid).toBe(holder.child.pid)
    now = 1000
    claim = await pending
    expect(reads, 'PID reuse and guarded confirmation each need fresh evidence at the boundary').toEqual([0, 1000, 1000])
    expect(claim.owner.pid).toBe(process.pid)
  } finally {
    now = 1000
    if (!claim) releaseLaneLaunchAdmission({ file: lockPath, owner: JSON.parse(readFileSync(lockPath, 'utf8')) })
    claim ??= await pending
    releaseLaneLaunchAdmission(claim); vi.restoreAllMocks()
  }
})

it('detects a gone foreign holder on the next poll even with a cached birth', async () => {
  const { acquireLaneAdmissionLock, releaseLaneLaunchAdmission } = await load()
  const { lockPath, holder } = foreignHolder()
  const { hostAdapter } = await adapter()
  let gone = false
  const identity = vi.spyOn(hostAdapter, 'readProcessIdentity').mockReturnValue({ status: 'known', startIdentity: 1000 })
  vi.spyOn(hostAdapter, 'readProcessExecutionState').mockReturnValue({ status: 'unknown' })
  const checked = deferred()
  let checks = 0
  const live = vi.spyOn(hostAdapter, 'readProcessLiveness').mockImplementation((pid: unknown) => {
    if (pid === holder.child.pid && ++checks >= 3) checked.resolve()
    return { status: pid === holder.child.pid && gone ? 'gone' : 'alive' }
  })
  let claim
  const pending = acquireLaneAdmissionLock(lockPath, { clock: () => 0, pollMs: 1 })
  try {
    await checked.promise
    const liveChecks = live.mock.calls.filter(([pid]) => pid === holder.child.pid).length
    expect(identity.mock.calls.filter(([pid]) => pid === holder.child.pid), 'live polls before death must reuse the matching cached identity').toHaveLength(1)
    gone = true
    claim = await pending
    expect(live.mock.calls.filter(([pid]) => pid === holder.child.pid)).toHaveLength(liveChecks + 2)
    expect(claim.owner.pid).toBe(process.pid)
  } finally {
    gone = true
    claim ??= await pending
    releaseLaneLaunchAdmission(claim); vi.restoreAllMocks()
  }
})

function replacementPath(root: string, kind: string, token: string) {
  if (kind === 'holder') return lockSibling(root, '')
  if (kind === 'queued claim') return lockSibling(root, '.replacement.claim')
  return join(lockSibling(root, '.reclaim'), token)
}

it.each(['holder', 'queued claim', 'reclaim guard'])('preserves a live replacement %s inside the identity cache interval', async (kind) => {
  const { root, lockPath } = setup()
  const { acquireLaneAdmissionLock, releaseLaneLaunchAdmission } = await load()
  const { hostAdapter } = await adapter()
  const pid = 2147483600
  const old = { pid, startIdentity: 'birth-A', token: 'old', ticket: 1 }
  const replacement = { ...old, startIdentity: 'birth-B', token: 'replacement' }
  const seed = lockSibling(root, '.seed.claim')
  writeFileSync(seed, JSON.stringify(old))
  let nativeBirth = 'birth-A'
  vi.spyOn(hostAdapter, 'readProcessIdentity').mockImplementation((target: unknown) => ({ status: 'known', startIdentity: target === pid ? nativeBirth : 'own' }))
  vi.spyOn(hostAdapter, 'readProcessExecutionState').mockReturnValue({ status: 'alive' })
  const path = replacementPath(root, kind, replacement.token)
  let ticks = 0
  let waitingTicket
  let admitted
  try {
    const result = await acquireLaneAdmissionLock(lockPath, { waitMs: 100, pollMs: 1, clock: () => {
      if (ticks++ === 0) return 0
      if (existsSync(seed)) {
        rmSync(seed); nativeBirth = 'birth-B'
        if (kind === 'reclaim guard') mkdirSync(lockSibling(root, '.reclaim'))
        writeFileSync(path, JSON.stringify(replacement))
      }
      const waiting = readdirSync(root).find((name) => name.endsWith('.claim') && !name.endsWith('.replacement.claim'))
      if (waiting) waitingTicket = JSON.parse(readFileSync(join(root, waiting), 'utf8')).ticket
      return 100
    } }).catch((error: Error) => error)
    if (!(result instanceof Error)) admitted = result
    expect(existsSync(path), 'a live replacement owner file must never be removed by cached mismatch').toBe(true)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(replacement)
    expect(result, 'a live replacement must retain admission priority').toBeInstanceOf(Error)
    expect(waitingTicket, 'the waiting acquisition must remain behind replacement ticket one').toBe(2)
  } finally { releaseLaneLaunchAdmission(admitted); vi.restoreAllMocks() }
})

it('freshly verifies a replacement holder again under the reclaim guard', async () => {
  const { root, lockPath } = setup()
  const { acquireLaneAdmissionLock } = await load()
  const { hostAdapter } = await adapter()
  const pid = 2147483600
  const replacement = { pid, startIdentity: 'birth-C', token: 'replacement' }
  writeFileSync(lockPath, JSON.stringify({ ...replacement, startIdentity: 'birth-A', token: 'old' }))
  let nativeBirth = 'birth-B'
  vi.spyOn(hostAdapter, 'readProcessIdentity').mockImplementation((target: unknown) => ({ status: 'known', startIdentity: target === pid ? nativeBirth : 'own' }))
  vi.spyOn(hostAdapter, 'readProcessExecutionState').mockReturnValue({ status: 'alive' })
  const rename = fs.renameSync
  vi.spyOn(fs, 'renameSync').mockImplementation((...args: Parameters<typeof fs.renameSync>) => {
    rename(inside(root, String(args[0])), inside(root, String(args[1])))
    if (String(args[1]) === `${lockPath}.reclaim`) {
      nativeBirth = 'birth-C'
      writeFileSync(lockPath, JSON.stringify(replacement))
    }
  })
  syncBuiltinESMExports()
  try {
    await expect(acquireLaneAdmissionLock(lockPath, { waitMs: 0 })).rejects.toThrow('admission lock')
    expect(existsSync(lockPath), 'guarded recheck must not delete a live replacement holder').toBe(true)
    expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toEqual(replacement)
  } finally { vi.restoreAllMocks(); syncBuiltinESMExports() }
})

it('retries an unavailable own identity on a later acquisition', async () => {
  vi.resetModules()
  const { lockPath } = setup()
  const { acquireLaneAdmissionLock, releaseLaneLaunchAdmission } = await load()
  const { hostAdapter } = await adapter()
  const platform = hostAdapter.platform
  hostAdapter.platform = 'linux'
  const identity = vi.spyOn(hostAdapter, 'readProcessIdentity').mockReturnValue({ status: 'unknown', reason: 'PROCESS_IDENTITY_UNAVAILABLE' })
  let claim
  try {
    claim = await acquireLaneAdmissionLock(lockPath)
    expect(claim.owner.startIdentity).toMatch(/^self:/)
    expect(identity).toHaveBeenCalledTimes(1)
    releaseLaneLaunchAdmission(claim)
    identity.mockReturnValue({ status: 'known', startIdentity: 'recovered-native-birth' })
    claim = await acquireLaneAdmissionLock(lockPath)
    expect(claim.owner.startIdentity, 'a later acquisition must record the recovered native birth').toBe('recovered-native-birth')
    expect(identity).toHaveBeenCalledTimes(2)
  } finally { releaseLaneLaunchAdmission(claim); hostAdapter.platform = platform; vi.restoreAllMocks() }
})

it('waits through a burst without the arbitrary default two-minute refusal', async () => {
  const { lockPath } = setup()
  const { acquireLaneAdmissionLock, releaseLaneLaunchAdmission } = await load()
  const first = await acquireLaneAdmissionLock(lockPath)
  let now = 0
  const pending = acquireLaneAdmissionLock(lockPath, { clock: () => { now += 130_000; return now }, pollMs: 1 })
    .catch((error: Error) => error)
  await Promise.resolve()
  releaseLaneLaunchAdmission(first)
  const next = await pending
  expect(next, 'under-cap waiters must survive a long predecessor').not.toBeInstanceOf(Error)
  if (!(next instanceof Error)) releaseLaneLaunchAdmission(next)
})

it('admits visible queue predecessors before younger faster pollers', async () => {
  const { lockPath } = setup()
  const { acquireLaneAdmissionLock, releaseLaneLaunchAdmission } = await load()
  const holder = await acquireLaneAdmissionLock(lockPath)
  const order: string[] = []
  const first = acquireLaneAdmissionLock(lockPath, { pollMs: 20 }).then((claim: unknown) => {
    order.push('first'); releaseLaneLaunchAdmission(claim)
  })
  const second = acquireLaneAdmissionLock(lockPath, { pollMs: 0 }).then((claim: unknown) => {
    order.push('second'); releaseLaneLaunchAdmission(claim)
  })
  releaseLaneLaunchAdmission(holder)
  await Promise.all([first, second])
  expect(order, 'polling speed must not bypass a visible predecessor').toEqual(['first', 'second'])
})

it('uses the same default cap as the saturation hook over the whole under-cap family', async () => {
  const { lockPath } = setup()
  const { LANE_LAUNCH_CAP, withLaneLaunchAdmission } = await load()
  // @ts-expect-error runtime module
  const { DEFAULT_MAX, evaluateLaneCall } = await import('../../../../plugin/bin/lib/wt-lane-saturation-core.mjs')
  expect(LANE_LAUNCH_CAP, 'shared default must retain the sixteen-lane ceiling').toBe(16)
  expect(DEFAULT_MAX, 'hook and launch cap must agree').toBe(LANE_LAUNCH_CAP)
  for (let count = 0; count < LANE_LAUNCH_CAP; count++) {
    const counter = () => ({ state: 'ok', count, pids: [] })
    expect(await withLaneLaunchAdmission(() => 0, { lockPath, counter })).toBe(0)
    expect(evaluateLaneCall({ tool_input: { command: 'node wt-lane.mjs --dir .' } }, { env: {}, countLaneProcesses: counter }).silent).toBe(true)
  }
})

it('backs out a new link when a reclaim guard appears immediately after publication', async () => {
  const { root, lockPath } = setup()
  const { acquireLaneAdmissionLock } = await load()
  const realLink = fs.linkSync
  vi.spyOn(fs, 'linkSync').mockImplementation((...args: Parameters<typeof fs.linkSync>) => {
    realLink(...args)
    mkdirSync(lockSibling(root, '.reclaim'))
    writeFileSync(join(lockSibling(root, '.reclaim'), 'live'), JSON.stringify({ pid: process.pid, token: 'live' }))
  })
  syncBuiltinESMExports()
  try {
    await expect(acquireLaneAdmissionLock(lockPath, { waitMs: 0 })).rejects.toThrow('admission lock')
    expect(existsSync(lockPath)).toBe(false)
  } finally { vi.restoreAllMocks(); syncBuiltinESMExports() }
})

it('passes the lock polling interval to the injected wait while preserving a live owner', async () => {
  const { lockPath } = setup()
  const { acquireLaneAdmissionLock, releaseLaneLaunchAdmission } = await load()
  const holder = await acquireLaneAdmissionLock(lockPath)
  let now = 0
  const wait = vi.fn(async () => { now = 1 })
  try {
    await expect(acquireLaneAdmissionLock(lockPath, { wait, clock: () => now, waitMs: 1, pollMs: 17 })).rejects.toThrow('admission lock')
    expect(wait).toHaveBeenCalledExactlyOnceWith(17)
    expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toEqual(holder.owner)
  } finally { releaseLaneLaunchAdmission(holder) }
})

it('passes the visibility polling interval to the injected wait', async () => {
  const { lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  const wait = vi.fn(immediateWait)
  const result = await withLaneLaunchAdmission(async (lease: Lease) => {
    await lease.waitUntilVisible(() => 42)
    return 0
  }, { lockPath, wait, pollMs: 19, counter: () => ({ state: 'ok', count: 1, pids: [42] }),
    readProcesses: () => ({ processes: [] }) })
  expect(result).toBe(0)
  expect(wait).toHaveBeenCalledExactlyOnceWith(19)
})
