import { EventEmitter } from 'node:events'
import { readFileSync as readSource } from 'node:fs'
import { memoryHost } from './helpers/lot03-memory-host.js'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'
import { refusedPrograms } from './helpers/refused-programs.js'
import { installSuiteCommandDouble, suiteLockPrivateHost } from './helpers/suite-lock-private-host.js'
// @ts-expect-error plugin runtime module
import type * as Lock from '../../../../plugin/bin/lib/suite-lock.mjs'

const roots: string[] = []
const programs = refusedPrograms()
const { files: fs, tmpdir } = memoryHost(1_700_000_000_000)
const { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } = fs
const scratch = () => { const root = mkdtempSync(join(tmpdir(), 'wt-static-')); roots.push(root); return root }
const envFor = (root: string) => ({ WT_SUITE_LEASE: '', WT_SUITE_LOCK: '1', WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LOCK_PRIORITY: 'P1', WT_SUITE_LOCK_STATIC_LANE: '1', HOME: root })
afterEach(() => {
  vi.useRealTimers()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  expect(programs.refused.splice(0), 'no case starts a program').toEqual([])
})

let host: ReturnType<typeof suiteLockPrivateHost>
beforeEach(() => {
  host = suiteLockPrivateHost(scratch(), { files: fs })
  Object.assign(host.files, { statSync: fs.statSync, lstatSync: fs.lstatSync, chmodSync: fs.chmodSync })
})

function unitLock(root: string) {
  vi.useFakeTimers({ now: 1_700_000_000_000 })
  host = suiteLockPrivateHost(root, { files: fs })
  Object.assign(host.files, { statSync: fs.statSync, lstatSync: fs.lstatSync, chmodSync: fs.chmodSync })
  Object.assign(host.globals, { performance, Date,
    Atomics: { wait: (_array: unknown, _index: number, _value: number, ms: number) => { vi.advanceTimersByTime(ms); return 'timed-out' } },
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (timer: NodeJS.Timeout) => clearTimeout(timer),
  })
  return host.load('lib/suite-lock.mjs') as typeof Lock
}

it('grants static while an exclusive holder runs and switch off restores exclusion', async () => {
  const root = scratch()
  const { acquireSuiteLock, releaseSuiteLock } = unitLock(root)
  const lease = await acquireSuiteLock({ root, env: envFor(root), argv: ['exclusive'] })
  try {
    const staticLease = await acquireSuiteLock({ root, env: envFor(root), static: true, waitS: 0 })
    expect(staticLease.lockDir).not.toBe(lease.lockDir)
    releaseSuiteLock(staticLease)
    await expect(acquireSuiteLock({ root, env: { ...envFor(root), WT_SUITE_LOCK_STATIC_LANE: '0' }, static: true, waitS: 0 })).rejects.toThrow('timed out')
  } finally { releaseSuiteLock(lease) }
})

it('classifies whole static jobs and routes release plus static to the main queue', async () => {
  const { staticRunCommand, staticLaneEnabled } = host.load('lib/suite-lock-static.mjs')
  for (const script of ['typecheck', 'lint', 'quality', 'quality:lint', 'quality:dup', 'quality:dead', 'quality:changed', 'quality:host', 'quality:deps']) expect(staticRunCommand(['pnpm', script])).toBe(true)
  const scripts = JSON.parse(readSource(new URL('../../../package.json', import.meta.url), 'utf8')).scripts
  for (const name of Object.keys(scripts).filter((name) => staticRunCommand(['pnpm', name]))) expect(scripts[name]).toMatch(/with-suite-lease\.mjs (?:--[\w-]+ )*--static --/)
  for (const argv of [['pnpm', 'test'], ['pnpm', 'quality:coverage'], ['node', '--test'], ['pnpm', 'lint', 'test']]) expect(staticRunCommand(argv)).toBe(false)
  expect(staticLaneEnabled({ WT_SUITE_LOCK_STATIC_LANE: '0' })).toBe(false)
  const root = scratch()
  const { acquireSuiteLock, releaseSuiteLock } = unitLock(root)
  const lease = await acquireSuiteLock({ root, env: envFor(root), static: true, priority: 'release' })
  try { expect(lease.root).toBe(root); expect(lease.holder.priority).toBe('release') }
  finally { releaseSuiteLock(lease) }
})

it('static status counts live waiters and excludes silent abandoned tickets', async () => {
  const root = scratch()
  const { readSuiteLockStatus } = unitLock(root)
  const queue = join(root, 'static-lane', 'queue.d')
  mkdirSync(queue, { recursive: true })
  writeFileSync(join(queue, '0000000000000001.json'), JSON.stringify({ pid: 4242, startedAt: new host.globals.Date().toISOString() }))
  utimesSync(join(queue, '0000000000000001.json'), host.clock.value / 1000, host.clock.value / 1000)
  expect(readSuiteLockStatus({ root, env: envFor(root) }).staticLane.waiting).toBe(1)
  expect(readSuiteLockStatus({ root, env: envFor(root), now: () => host.clock.value + 121_000 }).staticLane.waiting).toBe(0)
})

it('honours a positive static wait budget even at the head of its own queue', async () => {
  const root = scratch()
  const { acquireSuiteLock, releaseSuiteLock } = unitLock(root)
  const lease = await acquireSuiteLock({ root, static: true, env: envFor(root) })
  // An implementation using the suite's three-hour head budget never rejects; the test timeout below fails it.
  try {
    const waiting = expect(acquireSuiteLock({ root, static: true, env: envFor(root), waitS: 0.02, pollMs: 5 })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    await vi.advanceTimersByTimeAsync(20)
    await waiting
  } finally { releaseSuiteLock(lease) }
}, 5_000)

it('does not turn a long static wait into a one-millisecond timer overflow', async () => {
  const root = scratch()
  const { acquireSuiteLock, releaseSuiteLock } = unitLock(root)
  const lease = await acquireSuiteLock({ root, static: true, env: envFor(root) })
  // Record every delay the wait arms; node coerces a delay above 2^31-1 ms to 1 ms.
  const delays: number[] = []
  const schedule = globalThis.setTimeout
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: () => void, ms?: number, ...args: unknown[]) => {
    delays.push(Number(ms))
    return schedule(handler, ms, ...args)
  }) as typeof setTimeout)
  let released = false
  const onWait = () => { if (!released) { released = true; releaseSuiteLock(lease) } }
  try {
    const waiting = acquireSuiteLock({ root, static: true, env: envFor(root), waitS: 3_000_000, pollMs: 5, onWait })
    await vi.advanceTimersByTimeAsync(5)
    const next = await waiting
    expect(next.holder.leaseId).not.toBe(lease.holder.leaseId)
    releaseSuiteLock(next)
  } finally { spy.mockRestore(); releaseSuiteLock(lease) }
  expect(delays.filter((ms) => ms > 2_147_483_647), 'no timer delay above the 32-bit limit').toEqual([])
}, 5_000)

it('broker derives static from argv and refuses a client static claim', async () => {
  const root = scratch()
  const { acquireSuiteLock, releaseSuiteLock } = unitLock(root)
  const broker = brokerFixture(root)
  const exclusive = await acquireSuiteLock({ root, env: envFor(root) })
  try {
    const forged = broker.request({ argv: ['pnpm', 'test'], static: true, waitS: 0 })
    expect(forged.output.join('')).toContain('error argv must be an array')
    const admitted = broker.request({ argv: ['pnpm', 'lint'], waitS: 0 })
    await flushMicrotasks()
    expect(admitted.output.join('')).toContain('granted static:')
    admitted.emit('close')
  } finally {
    releaseSuiteLock(exclusive)
    broker.server.releaseAll()
  }
})

it('static CLI publishes status and journal without claiming the exclusive directory', async () => {
  const root = scratch()
  unitLock(root); installSuiteCommandDouble(host)
  Object.assign(host.process.env, envFor(root))
  const cli = host.load('wt-suite-lock.mjs')
  const result = await cli.runSuiteLockCliEntrypoint(['run', '--static', '--', '/node', '-e', ''])
  expect(result).toBe(0)
  const events = readFileSync(join(root, 'journal.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  expect(events.map((event) => event.kind)).toEqual(['static', 'static', 'static'])
})

it('a broker hold-bound release records lost with the host reason', async () => {
  const root = scratch()
  unitLock(root)
  const broker = brokerFixture(root, 0.02)
  try {
    const socket = broker.request({ argv: ['pnpm', 'lint'] })
    await flushMicrotasks()
    expect(socket.output.join('')).toContain('granted static:')
    await vi.advanceTimersByTimeAsync(20)
    expect(socket.output.join('')).toContain('hold bound')
    socket.emit('data', Buffer.from('{"exit":75}\n'))
    socket.emit('close')
    const events = readFileSync(join(root, 'journal.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    expect(events[2].lost).toBe(true)
    expect(events[2].reason).toContain('hold bound: lane lease expired')
    expect(events[2].reason).not.toContain('command')
  } finally { broker.server.releaseAll() }
})

async function flushMicrotasks() {
  for (let turn = 0; turn < 30; turn++) await Promise.resolve()
}

function brokerFixture(root: string, maxHoldS = 2700) {
  vi.useFakeTimers({ now: 1_700_000_000_000 })
  let accept!: (socket: EventEmitter) => void
  const server = { releaseAll: () => true }
  const sandbox = moduleSandbox({
    'node:net': { createServer: (callback: typeof accept) => { accept = callback; return server } },
    'node:fs': host.files,
    'node:child_process': programs.childProcess,
    './host/suite-lock-project.mjs': { defaultSuiteLockProject: () => 'fixture' },
    '../artifact-server.mjs': { pidAlive: (pid: number) => host.starts.has(pid) },
    './pid-namespace.mjs': host.identity,
    './adapter.mjs': { hostAdapter: host.adapter },
    '../suite-lock.mjs': host.load('lib/suite-lock.mjs'),
    './suite-lock-broker-journal.mjs': host.load('lib/host/suite-lock-broker-journal.mjs'),
  }, { ...host.globals, setTimeout, clearTimeout })
  const runtime = sandbox.load(fileURLToPath(new URL('../../../../plugin/bin/lib/host/lane-suite-lock-broker.mjs', import.meta.url)))
  ;(runtime.createSuiteLockBroker as (options: object) => unknown)({ env: envFor(root), maxHoldS, stopGraceS: 1 })
  const request = (value: object) => {
    const output: string[] = []
    const socket = Object.assign(new EventEmitter(), { destroyed: false, output,
      write: (text: unknown) => { output.push(String(text)); return true },
      end: (text: unknown) => { if (text) output.push(String(text)) },
      destroy() { socket.destroyed = true; socket.emit('close') },
    })
    accept(socket); socket.emit('data', Buffer.from(JSON.stringify(value) + '\n'))
    return socket
  }
  return { server, request }
}
