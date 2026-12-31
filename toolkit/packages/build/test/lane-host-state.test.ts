import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, beforeAll, beforeEach, expect, it, type TestContext, vi } from 'vitest'
import { lanePrivateHost } from './helpers/lane-private-host.mjs'
import { windowsHost } from './helpers/host-model.mjs'
import { laneWaitResult } from './helpers/lane-wait-unit.mjs'
import { advanceVirtualTime, installVirtualTime, virtualInterval } from './helpers/virtual-time.js'
import { appendTo, writeTo } from '../../../test-support/captured-output.mjs'
import { noRunningLanes } from '../../../test-support/lane-counter.js'
let host: ReturnType<typeof lanePrivateHost>
// The fake carries no platform: skip predicates read the runner's own, so the POSIX-only cases skip on a Windows runner.
const runnerPlatform = globalThis.process.platform
const process = { env: {} as NodeJS.ProcessEnv, pid: 4242 }
// @ts-expect-error runtime JavaScript APIs retain their original heterogeneous result shapes
const call = (module: string, name: string, args: unknown[]) => host.load(module)[name](...args)
const main = (...args: unknown[]) => call('wt-lane.mjs', 'main', args)
const parse = (...args: unknown[]) => call('wt-lane.mjs', 'parse', args)
const reportWorkerReturnedBeforeSpawn = (...args: unknown[]) => call('wt-lane.mjs', 'reportWorkerReturnedBeforeSpawn', args)
const spawnAndReportOpencode = (...args: unknown[]) => call('wt-lane.mjs', 'spawnAndReportOpencode', args)
const inspectProcess = (pid: number) => ({ pid, argv: ['/node', 'fixture'], startTime: 100 })
const readCurrentSupervision = (...args: unknown[]) => call('lib/lane-supervisor-core.mjs', 'readCurrentSupervision', args)
const supervisionPaths = (...args: unknown[]) => call('lib/lane-supervisor-core.mjs', 'supervisionPaths', args)
const supervisionSlots = (...args: unknown[]) => call('lib/lane-supervisor-core.mjs', 'supervisionSlots', args)
const hostCall = (name: string, args: unknown[]) => call('lib/host/lane-host-dir.mjs', name, args)
const makeReadableLaneBrief = (...args: unknown[]) => hostCall('makeReadableLaneBrief', args)
const readLifecycleRegular = (...args: unknown[]) => hostCall('readLifecycleRegular', args)
const readWorktreeRegular = (...args: unknown[]) => hostCall('readWorktreeRegular', args)
const appendLaunchFailure = (...args: unknown[]) => hostCall('appendLaunchFailure', args)
const awaitChildSpawn = (...args: unknown[]) => hostCall('awaitChildSpawn', args)
const ensureLaneHostDir = (...args: unknown[]) => hostCall('ensureLaneHostDir', args)
const laneHostDir = (...args: unknown[]) => hostCall('laneHostDir', args) as string
const laneHostStateRoot = (...args: unknown[]) => hostCall('laneHostStateRoot', args)
const laneWritablePath = (...args: unknown[]) => hostCall('laneWritablePath', args)
// The first load compiles the whole launcher (7 to 12 s): set-up time, never charged to whichever test comes first.
beforeAll(() => {
  const root = mkdtempSync(join(tmpdir(), 'lane-host-compile-')); dirs.push(root)
  lanePrivateHost(root).load('wt-lane.mjs')
}, 120_000)
beforeEach(() => {
  installVirtualTime()
  const root = mkdtempSync(join(tmpdir(), 'lane-host-module-')); dirs.push(root)
  host = lanePrivateHost(root)
  expect(host.process.cwd()).toBe(root)
  expect(host.process.env).toEqual({ HOME: root, WT_LANE_HOST_STATE: join(root, 'state') })
  process.env = host.process.env
  host.cache.set(new URL('../../../../plugin/bin/lib/host/lane-launch-admission.mjs', import.meta.url).href,
    { withLaneLaunchAdmission: async (launch: (lease: unknown) => unknown) => launch({ trackWorker() {} }) })
})
afterEach(() => { vi.unstubAllGlobals() })

it.each(['spawn', 'error', 'timeout', 'null-error', 'undefined-error'])('settles child spawn on %s and clears its listeners and timer', async (event) => {
  vi.useFakeTimers()
  try {
    const child = new EventEmitter()
    const error = event === 'null-error' ? null : event === 'undefined-error' ? undefined : new Error('spawn unavailable')
    const result = awaitChildSpawn(child, { timeoutMs: 50 }).then(
      () => ({ status: 'spawned' }),
      (failure: Error | null | undefined) => ({ status: 'failed', failure }),
    )
    expect(vi.getTimerCount()).toBe(1)
    if (event === 'timeout') await vi.advanceTimersByTimeAsync(50)
    else child.emit(event.endsWith('-error') ? 'error' : event, error)
    const settled = await result
    if (event === 'spawn') expect(settled).toEqual({ status: 'spawned' })
    else if (event !== 'timeout') {
      expect(settled.status).toBe('failed')
      expect(settled.failure).toBe(error)
    }
    else expect(settled).toMatchObject({ status: 'failed', failure: { message: 'opencode reported neither spawn nor error within 0.05 s' } })
    expect(child.listenerCount('spawn')).toBe(0)
    expect(child.listenerCount('error')).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

it('appends a launch failure once and leaves existing terminal logs untouched', () => {
  const { dir } = fixture()
  const log = join(dir, 'run.log')
  writeFileSync(log, 'stage=starting\n')
  appendLaunchFailure(log, 'worker stopped')
  appendLaunchFailure(log, 'worker stopped again')
  expect(readFileSync(log, 'utf8')).toBe('stage=starting\nwt-lane: launch-failed: worker stopped\nEXIT=1\n')
  writeFileSync(log, 'EXIT=0\n\n')
  appendLaunchFailure(log, 'late failure')
  expect(readFileSync(log, 'utf8')).toBe('EXIT=0\n\n')
})

it('reports to a missing log and tolerates unavailable log writes', () => {
  const { dir } = fixture()
  const log = join(dir, 'new.log')
  appendLaunchFailure(log, 'no child')
  expect(readFileSync(log, 'utf8')).toBe('wt-lane: launch-failed: no child\nEXIT=1\n')
  expect(() => appendLaunchFailure(dir, 'cannot write')).not.toThrow()
  expect(() => appendLaunchFailure(undefined, 'no log')).not.toThrow()
})

it.each(['spawn', 'error', 'throw'])('keeps worker spawn/report ordering for %s', async (event) => {
  const { dir } = fixture()
  const log = join(dir, 'run.log')
  writeFileSync(log, '')
  const child = new EventEmitter()
  const calls: string[] = []
  const error = new Error('unavailable')
  const spawned = await spawnAndReportOpencode({
    spawnOpencode: () => {
      calls.push('start')
      if (event === 'throw') throw error
      queueMicrotask(() => child.emit(event, error))
      return child
    },
    onChild: () => { calls.push('child') },
    onSpawn: () => { calls.push('spawned') },
    cleanup: () => { calls.push('cleanup') },
    writeFailure: (reason: string) => {
      expect(readFileSync(log, 'utf8')).toBe('')
      calls.push(reason)
    },
    log, timeoutMs: 50,
  })
  expect(spawned).toBe(event === 'spawn' ? child : null)
  expect(calls).toEqual(event === 'spawn' ? ['start', 'child', 'spawned'] : [
    'start', ...(event === 'error' ? ['child'] : []), 'cleanup', 'opencode spawn failed: unavailable',
  ])
  expect(readFileSync(log, 'utf8')).toBe(event === 'spawn' ? '' : 'wt-lane: launch-failed: opencode spawn failed: unavailable\nEXIT=1\n')
})

it('still logs and kills a timed-out child when writing supervision fails', async () => {
  vi.useFakeTimers()
  try {
    const { dir } = fixture()
  const log = join(dir, 'run.log')
    const child = Object.assign(new EventEmitter(), { kill: vi.fn(() => { throw new Error('already gone') }) })
    const failure = new Error('record unavailable')
    const result = spawnAndReportOpencode({
      spawnOpencode: () => child, onChild: () => {}, onSpawn: () => {}, cleanup: () => {},
      writeFailure: () => { throw failure }, log, timeoutMs: 50,
    }).catch((error: Error) => error)
    await vi.advanceTimersByTimeAsync(50)
    expect(await result).toBeNull()
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
    const contents = readFileSync(log, 'utf8')
    expect(contents).toMatch(/within 0\.05 s; supervision record not written: record unavailable\nEXIT=1\n$/)
    expect(contents.match(/^EXIT=/gm)).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

it('retains the spawn reason when cleanup throws', async () => {
  const { dir } = fixture()
  const log = join(dir, 'run.log')
  const reasons: string[] = []
  const result = await spawnAndReportOpencode({
    spawnOpencode: () => { throw new Error('spawn denied') }, onChild: () => {}, onSpawn: () => {},
    cleanup: () => { throw new Error('cleanup denied') }, writeFailure: appendTo(reasons), log,
  }).catch((error: Error) => error)
  expect(result).toBeNull()
  expect(reasons).toEqual(['opencode spawn failed: spawn denied'])
  expect(readFileSync(log, 'utf8')).toBe('wt-lane: launch-failed: opencode spawn failed: spawn denied\nEXIT=1\n')
})

it('absorbs a late child error after successful spawn', async () => {
  const child = new EventEmitter()
  const result = await spawnAndReportOpencode({
    spawnOpencode: () => { queueMicrotask(() => child.emit('spawn')); return child },
    onChild: () => {}, onSpawn: () => {}, cleanup: () => {}, writeFailure: () => {},
    log: join(fixture().dir, 'run.log'),
  })
  expect(result).toBe(child)
  expect(() => child.emit('error', new Error('late'))).not.toThrow()
  expect((child as EventEmitter & { lateSpawnError: Error }).lateSpawnError.message).toBe('late')
})

it.each([undefined, 2])('reports a worker return or drain with exit code %s', (exitCode) => {
  const { dir, worktree } = fixture()
  const log = join(dir, 'run.log')
  reportWorkerReturnedBeforeSpawn({ dir: worktree, runId: '1-1', log, exitCode })
  const reason = exitCode === undefined ? "worker's event loop drained before opencode spawned (no exit code)" : 'worker returned before spawning opencode (exit code 2)'
  expect(readFileSync(log, 'utf8')).toBe(`wt-lane: launch-failed: ${reason}\nEXIT=1\n`)
})

it('reports a worker failure even when its host state cannot be resolved', () => {
  const { dir } = fixture()
  const log = join(dir, 'run.log')
  const previous = process.env.WT_LANE_HOST_STATE
  process.env.WT_LANE_HOST_STATE = 'relative-state-is-invalid'
  try {
    expect(() => reportWorkerReturnedBeforeSpawn({ dir: join(dir, 'missing'), runId: '1-1', log, exitCode: 1 })).not.toThrow()
    expect(readFileSync(log, 'utf8')).toBe('wt-lane: launch-failed: worker returned before spawning opencode (exit code 1)\nEXIT=1\n')
  } finally {
    if (previous === undefined) delete process.env.WT_LANE_HOST_STATE
    else process.env.WT_LANE_HOST_STATE = previous
  }
})

it.each([false, true])('bounds a never-spawning worker child with live handle=%s', async (liveHandle) => {
  const { dir } = fixture()
  const log = join(dir, 'run.log'), record = join(dir, 'record.json')
  const handle = liveHandle ? virtualInterval(() => {}) : null
  writeFileSync(log, ''); writeFileSync(record, JSON.stringify({ state: 'launching' }))
  const child = Object.assign(new EventEmitter(), { kill(signal: string) {
    if (handle !== null) clearInterval(handle)
    writeFileSync(join(dir, 'killed'), signal)
  } })
  const pending = spawnAndReportOpencode({ spawnOpencode: () => child, onChild() {}, onSpawn() {}, cleanup() {}, log, timeoutMs: 50,
    writeFailure: (reason: string) => writeFileSync(record, JSON.stringify({ state: 'launch-failed', reason })) })
  await advanceVirtualTime(49)
  expect(JSON.parse(readFileSync(record, 'utf8')).state).toBe('launching')
  await advanceVirtualTime(1)
  expect(await pending).toBeNull()
  expect(JSON.parse(readFileSync(record, 'utf8')).reason).toBe('opencode spawn failed: opencode reported neither spawn nor error within 0.05 s')
  expect(readFileSync(join(dir, 'killed'), 'utf8')).toBe('SIGKILL')
  expect(readFileSync(log, 'utf8')).toBe('wt-lane: launch-failed: opencode spawn failed: opencode reported neither spawn nor error within 0.05 s\nEXIT=1\n')
})

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'lane-host-state-'))
  dirs.push(dir)
  const worktree = join(dir, 'worktree')
  mkdirSync(join(worktree, '.lane'), { recursive: true })
  writeFileSync(join(worktree, 'brief.md'), '# brief\n')
  return { dir, worktree }
}

it.skipIf(runnerPlatform === 'win32')('keys canonical worktrees identically and stores supervision outside the worktree', () => {
  const { dir, worktree } = fixture()
  const alias = join(dir, 'alias')
  symlinkSync(worktree, alias)
  const options = { base: join(dir, 'state') }
  expect(laneHostDir(alias, options)).toBe(laneHostDir(worktree, options))
  expect(supervisionPaths(worktree, '1-1').record).not.toContain(join(worktree, '.lane'))
})

it.skipIf(runnerPlatform === 'win32')('keeps the host-state key when a worktree disappears beneath an aliased parent', () => {
  const { dir, worktree } = fixture()
  const alias = join(dir, 'parent-alias')
  symlinkSync(dir, alias, 'dir')
  const options = { base: join(dir, 'state'), platform: 'darwin' }
  const before = laneHostDir(worktree, options)
  rmSync(worktree, { recursive: true })
  expect(laneHostDir(join(alias, 'worktree'), options)).toBe(before)
  expect(laneHostDir(worktree, options)).toBe(before)
})

// A path production hands back must lie inside the case's private root; rebuild it from that root.
function inside(root: string, file: string) {
  const rest = relative(root, file)
  expect(rest.startsWith('..'), `${file} escapes ${root}`).toBe(false)
  return join(root, rest)
}

function writeTerminalRecord(root: string, worktree: string) {
  const paths = supervisionPaths(worktree, '1-1') as { dir: string, pointer: string, record: string }
  mkdirSync(inside(root, paths.dir), { recursive: true })
  writeFileSync(inside(root, paths.pointer), JSON.stringify({ runId: '1-1' }))
  writeFileSync(inside(root, paths.record), JSON.stringify({ runId: '1-1', state: 'exited', exit: 7 }))
}

it('reads an existing terminal host record after the worktree is removed', () => {
  const root = mkdtempSync(join(tmpdir(), 'lane-host-module-')); dirs.push(root)
  host = lanePrivateHost(root)
  process.env = host.process.env
  const { worktree } = fixture()
  writeTerminalRecord(root, worktree)
  rmSync(worktree, { recursive: true })
  expect(readCurrentSupervision(worktree)).toMatchObject({ runId: '1-1', exit: 7 })
})

// Node on Windows reports uid 0, mode 0o666 and no getuid: the host directory is ensured and read without POSIX ownership.
it('ensures and reads a terminal host record on a modelled Windows host', () => {
  const root = mkdtempSync(join(tmpdir(), 'lane-host-module-')); dirs.push(root)
  host = lanePrivateHost(root, {}, windowsHost())
  process.env = host.process.env
  const { worktree } = fixture()
  expect(() => ensureLaneHostDir(worktree)).not.toThrow()
  writeTerminalRecord(root, worktree)
  expect(readCurrentSupervision(worktree)).toMatchObject({ runId: '1-1', exit: 7 })
})

it('ignores forged lane supervision records and decisions', () => {
  const { worktree } = fixture()
  const legacy = join(worktree, '.lane', 'supervision')
  mkdirSync(legacy)
  writeFileSync(join(legacy, 'current.json'), JSON.stringify({ runId: '1-1' }))
  writeFileSync(join(legacy, '1-1.json'), JSON.stringify({ runId: '1-1', childPid: process.pid }))
  writeFileSync(join(legacy, '1-1.decision.json'), JSON.stringify({ runId: '1-1', decision: 'extend' }))
  expect(supervisionSlots(worktree)).toEqual([])
  expect(supervisionPaths(worktree, '1-1').decision).not.toBe(join(legacy, '1-1.decision.json'))
})

it('never uses a lane-writable default log or accepts an explicit one', () => {
  const { worktree } = fixture()
  const args = ['--dir', worktree, '--model', 'openai/gpt-5.6-luna', '--brief', join(worktree, 'brief.md')]
  const log = join(worktree, '.lane', 'run.log')
  expect(parse(args).log).not.toBe(log)
  expect(parse([...args, '--log', log]).error).toMatch(/log.*worktree|worktree.*log/i)
})

it.skipIf(runnerPlatform === 'win32')('refuses explicit logs and cleanup roots in operator writable binds (POSIX sandbox planner)', () => {
  const { dir, worktree } = fixture()
  const extra = join(dir, 'extra'); mkdirSync(extra)
  const args = ['--dir', worktree, '--model', 'openai/gpt-5.6-luna', '--brief', join(worktree, 'brief.md')]
  const previous = process.env.WT_LANE_SANDBOX_WRITE
  process.env.WT_LANE_SANDBOX_WRITE = extra
  try {
    expect(parse([...args, '--log', join(extra, 'run.log')]).error).toMatch(/--log.*outside/)
    expect(parse([...args, '--brief-cleanup-dir', extra]).error).toMatch(/--brief-cleanup-dir.*outside/)
  } finally {
    if (previous === undefined) delete process.env.WT_LANE_SANDBOX_WRITE
    else process.env.WT_LANE_SANDBOX_WRITE = previous
  }
})

it.skipIf(runnerPlatform === 'win32')('refuses intermediate symlinks for worktree reads', () => {
  const { dir, worktree } = fixture()
  const outside = join(dir, 'outside'); mkdirSync(outside)
  writeFileSync(join(outside, 'report.md'), 'HOST-ONLY FIXTURE CONTENT')
  rmSync(join(worktree, '.lane'), { recursive: true })
  symlinkSync(outside, join(worktree, '.lane'))
  expect(readWorktreeRegular(join(worktree, '.lane', 'report.md'), 'utf8', worktree)).toBeNull()
  expect(readLifecycleRegular(join(worktree, '.lane', 'report.md'))).toBeNull()
})

it.skipIf(runnerPlatform === 'win32')('accepts an operator worktree alias but refuses symlinks below its anchor', () => {
  const { dir, worktree } = fixture()
  const alias = join(dir, 'alias')
  symlinkSync(worktree, alias, 'dir')
  expect(readWorktreeRegular(join(alias, 'brief.md'), 'utf8', alias)).toBe('# brief\n')
  const outside = join(dir, 'outside'); mkdirSync(outside)
  writeFileSync(join(outside, 'report.md'), 'HOST-ONLY FIXTURE CONTENT')
  symlinkSync(outside, join(worktree, '.lane', 'planted'), 'dir')
  expect(readWorktreeRegular(join(alias, '.lane', 'planted', 'report.md'), 'utf8', alias)).toBeNull()
})


it('allows an ordinary brief read on simulated unsandboxed Windows', () => {
  const { worktree } = fixture()
  const original = Object.getOwnPropertyDescriptor(host.process, 'platform')!
  try {
    Object.defineProperty(host.process, 'platform', { configurable: true, value: 'win32' })
    expect(readWorktreeRegular(join(worktree, 'brief.md'), null, worktree)?.toString()).toBe('# brief\n')
    expect(readWorktreeRegular(join(worktree, 'brief.md'), null, worktree, { unsandboxed: true })?.toString()).toBe('# brief\n')
    expect(readLifecycleRegular(join(worktree, 'brief.md'), worktree)).toBe('# brief\n')
  } finally { Object.defineProperty(host.process, 'platform', original) }
})

function onSimulatedWindows(check: () => void) {
  const original = Object.getOwnPropertyDescriptor(host.process, 'platform')!
  try {
    Object.defineProperty(host.process, 'platform', { configurable: true, value: 'win32' })
    check()
  } finally { Object.defineProperty(host.process, 'platform', original) }
}

it.skipIf(runnerPlatform === 'win32')('refuses a symlinked leaf on simulated unsandboxed Windows', () => {
  const { dir, worktree } = fixture()
  const outside = join(dir, 'outside.md'); writeFileSync(outside, 'outside')
  const link = join(worktree, '.lane', 'report.md'); symlinkSync(outside, link)
  onSimulatedWindows(() => expect(readWorktreeRegular(link, 'utf8', worktree)).toBeNull())
})

it.skipIf(runnerPlatform === 'win32')('refuses a symlinked parent on simulated unsandboxed Windows', () => {
  const { dir, worktree } = fixture()
  const outside = join(dir, 'outside'); mkdirSync(outside)
  writeFileSync(join(outside, 'report.md'), 'outside')
  symlinkSync(outside, join(worktree, '.lane', 'redirect'), 'dir')
  onSimulatedWindows(() => expect(readWorktreeRegular(join(worktree, '.lane', 'redirect', 'report.md'), 'utf8', worktree)).toBeNull())
})

it('refuses a file outside the supplied root on simulated unsandboxed Windows', () => {
  const { dir, worktree } = fixture()
  const outside = join(dir, 'outside.md'); writeFileSync(outside, 'outside')
  onSimulatedWindows(() => expect(readWorktreeRegular(outside, 'utf8', worktree)).toBeNull())
})

it.skipIf(runnerPlatform === 'win32')('refuses a host state root that is not absolute on this host instead of creating it under the working directory', () => {
  expect(() => laneHostStateRoot({ platform: 'win32', env: {}, home: '\\home\\someone', insideSandbox: false })).toThrow(/not an absolute path on this host/)
})

it.skipIf(runnerPlatform === 'win32')('refuses an explicit log in another worktree’s protected host directory (POSIX sandbox planner)', () => {
  const { dir, worktree } = fixture()
  const other = join(dir, 'other-worktree')
  mkdirSync(other)
  const log = join(laneHostDir(other), 'run.log')
  const args = ['--dir', worktree, '--model', 'openai/gpt-5.6-luna', '--brief', join(worktree, 'brief.md'), '--log', log]
  expect(parse(args).error).toMatch(/another worktree host directory/i)
})

it('never places the sandbox-visible brief in a lane-writable temporary directory', () => {
  const { worktree } = fixture()
  expect(() => makeReadableLaneBrief(join(worktree, 'brief.md'), worktree, { temporaryParent: worktree }))
    .toThrow(/temporary directory.*lane worktree/i)
})

it.skipIf(runnerPlatform === 'win32')('refuses a symlinked worktree log without modifying its target', async () => {
  const { dir, worktree } = fixture()
  writeFileSync(join(worktree, 'brief.md'), '# brief\n## Gates\npnpm test\n')
  const target = join(dir, 'target')
  writeFileSync(target, 'untouched\n')
  symlinkSync(target, join(worktree, '.lane', 'run.log'))
  await refusedLaunch(dir, ['--dir', worktree, '--model', 'openai/gpt-5.6-luna', '--brief', join(worktree, 'brief.md'), '--allow-no-git'])
  expect(readFileSync(target, 'utf8')).toBe('untouched\n')
})


it('hashes case-insensitive platform canonical paths to the same key', () => {
  const { dir, worktree } = fixture()
  const options = { platform: 'darwin', base: join(dir, 'state'), realpath: (value: string) => value }
  expect(laneHostDir(worktree, options)).toBe(laneHostDir(worktree.toUpperCase(), options))
})

it.skipIf(runnerPlatform !== 'linux')('refuses launch while a legacy record names a live worker and child', async () => {
  const { dir, worktree } = fixture()
  writeFileSync(join(worktree, 'brief.md'), '# brief\n## Gates\npnpm test\n')
  const legacy = join(worktree, '.lane', 'supervision')
  mkdirSync(legacy)
  const id = '1-1'
  writeFileSync(join(legacy, 'current.json'), JSON.stringify({ runId: id }))
  const identity = inspectProcess(process.pid)
  host.load('lib/lane-supervisor-core.mjs').inspectProcess = () => identity
  writeFileSync(join(legacy, `${id}.json`), JSON.stringify({ runId: id, state: 'launch-failed', workerPid: process.pid, workerArgv: identity.argv, workerStartTime: identity.startTime, childPid: process.pid, childArgv: identity.argv, childStartTime: identity.startTime }))
  const result = await refusedLaunch(dir, ['--dir', worktree, '--model', 'openai/gpt-5.6-luna', '--brief', join(worktree, 'brief.md'), '--allow-no-git'])
  expect(result.stderr).toContain('Refused: legacy lane supervision may still have a live worker or child')
})

async function refusedLaunch(dir: string, argv: string[]) {
  const stderr: string[] = []
  const write = vi.spyOn(host.process.stderr, 'write').mockImplementation(writeTo(stderr))
  try {
    let instant = 0
    const status = await main({ argv, admissionOptions: { clock: () => ++instant, lockPath: join(dir, 'admission.lock'), counter: noRunningLanes } })
    return { status, stderr: stderr.join('') }
  } finally { write.mockRestore(); installVirtualTime() }
}

it.skipIf(runnerPlatform !== 'linux')('waiter ignores a lane-written EXIT=0 while the host record is running', () => {
  const { dir, worktree } = fixture()
  const stateRoot = join(dir, 'state')
  const host = inside(stateRoot, laneHostDir(worktree, { env: { WT_LANE_HOST_STATE: stateRoot } }))
  const supervision = join(host, 'supervision')
  mkdirSync(supervision, { recursive: true })
  const identity = inspectProcess(process.pid)
  const runId = '1-1'
  writeFileSync(join(supervision, 'current.json'), JSON.stringify({ runId }))
  writeFileSync(join(supervision, `${runId}.json`), JSON.stringify({ runId, state: 'running', workerPid: process.pid, workerArgv: identity.argv, workerStartTime: identity.startTime, childPid: process.pid, childArgv: identity.argv, childStartTime: identity.startTime, log: join(host, 'run.log') }))
  writeFileSync(join(host, 'run.log'), `LANE_RUN_ID=${runId}\nEXIT=0\n`)
  const record = JSON.parse(readFileSync(join(supervision, `${runId}.json`), 'utf8'))
  const result = laneWaitResult(['--dir', worktree, '--pid', String(process.pid), '--poll', '0.01', '--timeout', '0.03'], { root: host, record })
  expect(result.stdout.trim()).toBe(`WAIT BUDGET ENDED: lane pid ${process.pid} still running`)
  expect(result.status).toBe(125)
})

it('waiter rejects legacy-only records even when handed a pid', () => {
  const { dir, worktree } = fixture()
  mkdirSync(join(worktree, '.lane', 'supervision'))
  const result = laneWaitResult(['--dir', worktree, '--pid', String(process.pid), '--timeout', '0.03'], { root: join(dir, 'state'), legacy: true })
  expect(result.status).toBe(2)
  expect(result.stderr).toContain('legacy lane supervision')
})

function withStateRoot<T>(stateRoot: string, body: () => T): T {
  const previous = process.env.WT_LANE_HOST_STATE
  process.env.WT_LANE_HOST_STATE = stateRoot
  try { return body() } finally { if (previous === undefined) delete process.env.WT_LANE_HOST_STATE; else process.env.WT_LANE_HOST_STATE = previous }
}

// Namespace fixtures use the effective root and their own entry, so every reading rule remains non-vacuous.
function withMarker(ctx: TestContext, content: (dir: string) => string, check: (fixture: { dir: string; worktree: string; stateRoot: string }) => void) {
  const { dir, worktree } = fixture()
  const stateRoot = join(dir, 'state')
  const markerDir = join(stateRoot, 'a'.repeat(32))
  mkdirSync(markerDir, { recursive: true })
  writeFileSync(join(markerDir, 'worktree'), content(realpathSync.native(dir)))
  withStateRoot(stateRoot, () => check({ dir, worktree, stateRoot }))
}

it('never reads an empty worktree marker as a path containing every other path', (ctx) => {
  withMarker(ctx, () => '', ({ dir, worktree }) => {
    expect(() => ensureLaneHostDir(worktree)).not.toThrow()
    expect(laneWritablePath(worktree, join(dir, 'outside', 'file.log'))).toBe(false)
  })
})

it('never reads a marker cut short before its newline as a worktree path', (ctx) => {
  withMarker(ctx, (real) => real, ({ dir, worktree }) => {
    const real = realpathSync.native(dir)
    expect(laneWritablePath(worktree, join(dir, 'outside', 'file.log'))).toBe(false)
    expect(laneWritablePath(worktree, real.slice(0, -1))).toBe(false)
  })
})

it('never reads a relative marker as a worktree path', (ctx) => {
  withMarker(ctx, () => `${join('relative', 'child')}\n`, ({ worktree }) => expect(laneWritablePath(worktree, join('relative', 'child', 'file.log'))).toBe(false))
})

it('still reads a complete marker as a lane worktree', (ctx) => {
  withMarker(ctx, (real) => `${real}\n`, ({ dir, worktree }) => expect(laneWritablePath(worktree, join(dir, 'outside', 'file.log'))).toBe(true))
})
