import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { moduleSandbox } from './helpers/entry-module-sandbox.js'
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { suiteLockPrivateHost } from './helpers/suite-lock-private-host.js'
import type * as net from 'node:net'
// @ts-expect-error plugin runtime module
import type * as Lock from '../../../../plugin/bin/lib/suite-lock.mjs'
// @ts-expect-error plugin runtime module
import type * as Broker from '../../../../plugin/bin/lib/host/lane-suite-lock-broker.mjs'
// @ts-expect-error plugin runtime module
import type * as Options from '../../../../plugin/bin/lib/suite-lock-cli-options.mjs'
// @ts-expect-error plugin runtime module
import type * as Static from '../../../../plugin/bin/lib/suite-lock-static.mjs'
// @ts-expect-error plugin runtime module
import type * as Journal from '../../../../plugin/bin/lib/suite-lock-journal.mjs'
// @ts-expect-error plugin runtime module
import type * as Rotation from '../../../../plugin/bin/lib/host/suite-lock-journal-rotation.mjs'
// @ts-expect-error plugin runtime module
import type * as Semaphore from '../../../../plugin/bin/lib/host/suite-lock-static-semaphore.mjs'

let host: ReturnType<typeof suiteLockPrivateHost>
let process: ReturnType<typeof suiteLockPrivateHost>['process']
let acquireSuiteLock: typeof Lock.acquireSuiteLock, hasSuiteLeaseAsync: typeof Lock.hasSuiteLeaseAsync
let releaseSuiteLock: typeof Lock.releaseSuiteLock, suiteLeaseMarker: typeof Lock.suiteLeaseMarker, lightRunCommand: typeof Lock.lightRunCommand
let createSuiteLockBroker: typeof Broker.createSuiteLockBroker, parseSuiteRunOptions: typeof Options.parseSuiteRunOptions
let staticLaneStatusLines: typeof Static.staticLaneStatusLines, readSuiteLockJournal: typeof Journal.readSuiteLockJournal, journalCommand: typeof Journal.journalCommand
let claimJournalRotation: typeof Rotation.claimJournalRotation, readStaticSemaphore: typeof Semaphore.readStaticSemaphore

let hostRoot: string
beforeAll(() => {
  hostRoot = mkdtempSync(join(tmpdir(), 'wt-static-host-'))
  host = suiteLockPrivateHost(hostRoot); process = host.process
  Object.assign(host.files, { statSync: fs.statSync, lstatSync: fs.lstatSync, chmodSync: fs.chmodSync })
  Object.assign(host.globals, { fixtureNet: brokerTransport() })
  for (const name of ['suite-lock-host.mjs', 'lane-suite-lock-broker.mjs']) {
    const file = resolve(import.meta.dirname, '../../../../plugin/bin/lib/host', name)
    host.sources.set(file, readFileSync(file, 'utf8').replace("import net from 'node:net'", 'const net = fixtureNet'))
  }
  Object.assign(host.globals, { setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (timer: NodeJS.Timeout) => clearTimeout(timer), performance: { now: () => performance.now() } })
  Object.assign(host.process.env, { WT_SUITE_LOCK_STATIC_LANE: '1' })
  ;({ acquireSuiteLock, hasSuiteLeaseAsync, releaseSuiteLock, suiteLeaseMarker, lightRunCommand } = host.load('lib/suite-lock.mjs'))
  ;({ parseSuiteRunOptions } = host.load('lib/suite-lock-cli-options.mjs'))
  ;({ staticLaneStatusLines } = host.load('lib/suite-lock-static.mjs'))
  ;({ readSuiteLockJournal, journalCommand } = host.load('lib/suite-lock-journal.mjs'))
  ;({ claimJournalRotation } = host.load('lib/host/suite-lock-journal-rotation.mjs'))
  ;({ readStaticSemaphore } = host.load('lib/host/suite-lock-static-semaphore.mjs'))
  const broker = host.load('lib/host/lane-suite-lock-broker.mjs')
  createSuiteLockBroker = (options: Record<string, unknown>) => broker.createSuiteLockBroker(options) as net.Server & { releaseAll: () => void }
})
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  delete (process.env as NodeJS.ProcessEnv).WT_SUITE_LOCK_WAIT_S
})
afterAll(() => rmSync(hostRoot, { recursive: true, force: true }))

it('an explicitly empty static wait is fail-fast rather than the omitted default', async () => {
  const root = scratch(), env = { ...envFor(root), WT_SUITE_LOCK_WAIT_S: '' }
  const holder = await acquireSuiteLock({ root, env, static: true })
  const timers = vi.getTimerCount()
  try {
    await expect(acquireSuiteLock({ root, env, static: true })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    expect(vi.getTimerCount()).toBe(timers)
  } finally { releaseSuiteLock(holder) }
})

class BrokerSocket extends EventEmitter {
  peer?: BrokerSocket
  destroyed = false
  writableLength = 0
  write(text: string) { queueMicrotask(() => this.peer?.emit('data', Buffer.from(text))); return true }
  end(text?: string) {
    if (text) this.write(text)
    queueMicrotask(() => { this.peer?.emit('end'); this.destroy() })
    return this
  }
  destroy(error?: Error) {
    if (this.destroyed) return this
    this.destroyed = true
    if (error) this.emit('error', error)
    queueMicrotask(() => { this.emit('close'); this.peer?.destroy() })
    return this
  }
  unref() { return this }
}

function brokerTransport() {
  const servers = new Map<string, EventEmitter>()
  return {
    createServer: (accept: (socket: BrokerSocket) => void) => Object.assign(new EventEmitter(), {
      listen(this: EventEmitter, address: string, ready: () => void) { this.on('connection', accept); servers.set(address, this); ready() },
      close(this: EventEmitter, done: () => void) { for (const [address, server] of servers) if (server === this) servers.delete(address); done() },
    }),
    connect: (address: string) => {
      const server = servers.get(address)
      if (!server) throw new Error(`unscripted broker address: ${address}`)
      const client = new BrokerSocket(), peer = new BrokerSocket()
      client.peer = peer; peer.peer = client
      queueMicrotask(() => { server.emit('connection', peer); client.emit('connect') })
      return client
    },
  }
}

const roots: string[] = []
function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'wt-static-nesting-'))
  roots.push(root)
  return root
}
const envFor = (root: string) => ({ ...process.env, WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: '', WT_SUITE_LOCK: '1', WT_SUITE_LOCK_STATIC_LANE: '1', WT_SUITE_LOCK_PRIORITY: 'P1' })
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it('API static wait budget defaults to process.env without options.env or waitS', async () => {
  const root = scratch(), env = envFor(root)
  const holder = await acquireSuiteLock({ root, env, static: true })
  Object.assign(process.env, env, { WT_SUITE_LOCK_WAIT_S: '0.02' })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  const controller = new AbortController()
  try {
    const waiting = acquireSuiteLock({ root, static: true, pollMs: 5, signal: controller.signal }).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(100)
    controller.abort()
    expect(await waiting).toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
  } finally { vi.useRealTimers(); releaseSuiteLock(holder) }
})

it.each([
  ['explicit environment overrides process.env', '0.04', undefined, 'WT_SUITE_LOCK_TIMEOUT'],
  ['waitS overrides both environments', '0.01', 0.04, 'WT_SUITE_LOCK_TIMEOUT'],
  ['an environment without a wait keeps the default', undefined, undefined, 'ABORT_ERR'],
  ['zero waitS overrides both environments immediately', '0.04', 0, 'WT_SUITE_LOCK_TIMEOUT'],
] as const)('API static wait precedence: %s', async (name, envWait, waitS, code) => {
  const root = scratch(), env = { ...envFor(root), WT_SUITE_LOCK_WAIT_S: envWait }
  const holder = await acquireSuiteLock({ root, env, static: true })
  Object.assign(process.env, { WT_SUITE_LOCK_WAIT_S: '0.005' })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  const controller = new AbortController()
  let outcome: unknown
  try {
    const waiting = acquireSuiteLock({ root, env, static: true, waitS, pollMs: 5, signal: controller.signal }).catch((error: unknown) => { outcome = error; return error })
    if (waitS === 0) await vi.advanceTimersByTimeAsync(0)
    else {
      await vi.advanceTimersByTimeAsync(39)
      expect(outcome, `${name}: lower-precedence budgets cannot expire this request`).toBeUndefined()
      await vi.advanceTimersByTimeAsync(2)
    }
    if (code === 'ABORT_ERR') controller.abort()
    expect(await waiting).toMatchObject({ code })
  } finally { controller.abort(); vi.useRealTimers(); releaseSuiteLock(holder) }
})

it.each(['0', '1'])('quality:host switch %s completes beside an exclusive holder with its original fallback', async (enabled) => {
  const root = scratch(), env = { ...envFor(root), WT_SUITE_LOCK_STATIC_LANE: enabled, WT_SUITE_LOCK_WAIT_S: '0' }
  const holder = await acquireSuiteLock({ root, env })
  const wrapper = new URL('../../../scripts/with-suite-lease.mjs', import.meta.url)
  const manifest = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'))
  const [, , ...args] = manifest.scripts['quality:host'].split(' ')
  const child = Object.assign(new EventEmitter(), { kill: vi.fn() })
  const spawn = vi.fn(() => child)
  const fakeProcess = { argv: ['node', fileURLToPath(wrapper), ...args], execPath: process.execPath, env, on: vi.fn() }
  try {
    await expect(acquireSuiteLock({ root, env, waitS: 0 })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    moduleSandbox(fileURLToPath(wrapper), { process: fakeProcess, modules: {
      'node:child_process': { spawn },
      '../../plugin/bin/lib/suite-lock.mjs': { spawnNeedsShell: () => false },
      '../../plugin/bin/lib/suite-lock-static.mjs': { staticLaneEnabled: () => enabled === '1' },
    } })
    const [command, forwarded] = spawn.mock.calls[0] as unknown as [string, string[]]
    expect(command).toBe(enabled === '0' ? 'node' : process.execPath)
    expect(forwarded).toEqual(enabled === '0' ? ['scripts/host-primitive-census.mjs'] : [fileURLToPath(new URL('../../../../plugin/bin/wt-suite-lock.mjs', import.meta.url)), 'run', '--static', '--', 'node', 'scripts/host-primitive-census.mjs'])
  } finally { releaseSuiteLock(holder) }
})

it('F1 direct: nested exclusive waits despite a static ancestor', async () => {
  const root = scratch(), env = envFor(root)
  const exclusive = await acquireSuiteLock({ root, env })
  const analysis = await acquireSuiteLock({ root, env, static: true })
  const nested = { ...env, WT_SUITE_LEASE: suiteLeaseMarker(analysis) }
  try {
    await expect(acquireSuiteLock({ root, env: nested, waitS: 0 })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    expect(await hasSuiteLeaseAsync(nested, { root }), 'static lease does not cover exclusive work').toBe(false)
    expect(await hasSuiteLeaseAsync(nested, { root, static: true })).toBe(true)
    expect(await hasSuiteLeaseAsync({ ...nested, WT_SUITE_LOCK_STATIC_LANE: '0' }, { root, static: true })).toBe(false)
    const inherited = await acquireSuiteLock({ root, env: nested, static: true, waitS: 0 })
    expect(await hasSuiteLeaseAsync({ ...env, WT_SUITE_LEASE: suiteLeaseMarker(inherited) }, { root })).toBe(false)
    releaseSuiteLock(exclusive)
    const child = await acquireSuiteLock({ root, env: nested, waitS: 0 })
    expect(child.inherited).not.toBe(true)
    releaseSuiteLock(child)
  } finally { releaseSuiteLock(analysis); releaseSuiteLock(exclusive) }
})

it('F1 direct: an exclusive ancestor covers static children without deadlock', async () => {
  const root = scratch(), env = envFor(root)
  const exclusive = await acquireSuiteLock({ root, env })
  try {
    const child = await acquireSuiteLock({ root, env: { ...env, WT_SUITE_LEASE: suiteLeaseMarker(exclusive) }, static: true, waitS: 0 })
    expect(child.inherited).toBe(true)
  } finally { releaseSuiteLock(exclusive) }
})

it('F1 broker: static grants carry a class and nested exclusive work waits', async () => {
  const root = scratch(), env = envFor(root), address = join(root, 'broker.sock')
  const broker = createSuiteLockBroker({ env })
  await new Promise<void>((resolve) => broker.listen(address, resolve))
  const exclusive = await acquireSuiteLock({ root, env })
  const lane = { ...env, WT_SUITE_LOCK_BROKER: address }
  const analysis = await acquireSuiteLock({ env: lane, argv: ['pnpm', 'lint'], waitS: 0 })
  try {
    const nested = { ...lane, WT_SUITE_LEASE: suiteLeaseMarker(analysis) }
    await expect(acquireSuiteLock({ env: nested, waitS: 0, argv: ['pnpm', 'test'] })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    expect(await hasSuiteLeaseAsync(nested), 'broker static lease does not cover exclusive work').toBe(false)
    expect(await hasSuiteLeaseAsync(nested, { static: true })).toBe(true)
    releaseSuiteLock(exclusive)
    const child = await acquireSuiteLock({ env: nested, waitS: 0, argv: ['pnpm', 'test'] })
    expect(child.inherited).not.toBe(true)
    releaseSuiteLock(child)
  } finally {
    releaseSuiteLock(analysis); releaseSuiteLock(exclusive); broker.releaseAll()
    await new Promise<void>((resolve) => broker.close(resolve))
  }
})

it('F3 broker: real lint wrapper argv requests the static semaphore', async () => {
  const root = scratch(), env = envFor(root), address = join(root, 'broker.sock')
  const broker = createSuiteLockBroker({ env })
  await new Promise<void>((resolve) => broker.listen(address, resolve))
  const exclusive = await acquireSuiteLock({ root, env })
  try {
    const lease = await acquireSuiteLock({ env: { ...env, WT_SUITE_LOCK_BROKER: address }, static: true, argv: ['node', 'scripts/lint-gate.mjs'], waitS: 0 })
    try { expect(suiteLeaseMarker(lease), 'real lint argv uses static lane').toContain('|static:') }
    finally { releaseSuiteLock(lease) }
  } finally {
    releaseSuiteLock(exclusive); broker.releaseAll()
    await new Promise<void>((resolve) => broker.close(resolve))
  }
})

function parseRun(args: string[], enabled: string) {
  return parseSuiteRunOptions(args, {
    env: { WT_SUITE_LOCK_STATIC_LANE: enabled }, defaultStaleS: 1, waitSeconds: () => 1,
    parseSeconds: (_flags: string[], _name: string, fallback: number) => fallback,
    parsePriority: (flags: string[]) => {
      const index = flags.indexOf('--priority')
      if (index < 0) return undefined
      return flags.splice(index, 2)[1]
    },
  })
}

it.each(['0', '1'])('F4 switch %s accepts release on static commands in the main queue', (enabled) => {
  expect(parseRun(['--priority', 'release', '--', 'pnpm', 'lint'], enabled)).toMatchObject({ priority: 'release', staticRun: false, light: false })
})

it('F4 disabled CLI classification matches the pre-static parser for bare gates', () => {
  for (const name of ['typecheck', 'lint', 'quality', 'quality:lint', 'quality:coverage']) {
    expect(parseRun(['--', 'pnpm', name], '0'), name).toMatchObject({ staticRun: false, light: false })
  }
})

it('F4 legacy broker light classification excludes quality subcommands', () => {
  for (const name of ['quality:lint', 'quality:coverage', 'quality:host']) expect(lightRunCommand(['pnpm', name]), name).toBe(false)
  for (const name of ['lint', 'quality', 'typecheck']) expect(lightRunCommand(['pnpm', name]), name).toBe(true)
})

it.each([
  ['lint', 'light'], ['quality:lint', 'exclusive'], ['quality:coverage', 'exclusive'],
])('F4 disabled broker admits %s with legacy kind %s', async (name, kind) => {
  const root = scratch(), env = { ...envFor(root), WT_SUITE_LOCK_STATIC_LANE: '0' }
  const address = join(root, 'broker.sock'), broker = createSuiteLockBroker({ env })
  await new Promise<void>((resolve) => broker.listen(address, resolve))
  try {
    const lease = await acquireSuiteLock({ env: { ...env, WT_SUITE_LOCK_BROKER: address }, argv: ['pnpm', name], waitS: 0 })
    try { expect(readSuiteLockJournal(root).tickets[0].kind).toBe(kind) }
    finally { releaseSuiteLock(lease) }
  } finally {
    broker.releaseAll()
    await new Promise<void>((resolve) => broker.close(resolve))
  }
})

it('F2 documents the accepted client argv trust boundary', () => {
  const changelog = readFileSync(new URL('../../../../plugin/CHANGELOG.md', import.meta.url), 'utf8')
  expect(changelog).toContain('a non-cooperating client can obtain a static grant for arbitrary work')
  expect(changelog).toContain('cooperative scheduler')
  expect(changelog).toContain('A client-side switch does not disable a running broker')
  expect(changelog).toContain('switching off does not drain running static leases')
  const source = readFileSync(new URL('../../../../plugin/bin/lib/host/suite-lock-broker-journal.mjs', import.meta.url), 'utf8')
  expect(source).toContain('client-supplied')
})

it('F8 malformed static holder status sanitizes pid and names unknown age', () => {
  const root = scratch(), lock = join(root, 'static-lane', 'lock.d')
  mkdirSync(lock, { recursive: true })
  writeFileSync(join(lock, 'holder.json'), JSON.stringify({ pid: 'oops\nforged', startedAt: 'bad', argv: [] }))
  const status = readStaticSemaphore(root, host.clock.value)
  expect(status.holder.pid, 'raw JSON status sanitizes the holder pid').toBe('unknown')
  expect(JSON.stringify(status)).not.toContain('forged')
  const text = staticLaneStatusLines({ staticLane: status })
  expect(text).not.toContain('forged')
  expect(text).toContain('held unknown')
  expect(staticLaneStatusLines({ staticLane: { holder: { pid: 'oops\nforged', ageMs: null, argv: '' }, waiting: 0 } })).not.toContain('forged')
  writeFileSync(join(lock, 'holder.json'), JSON.stringify({ pid: 1, startedAt: { toString: null }, argv: [] }))
  expect(staticLaneStatusLines({ staticLane: readStaticSemaphore(root, host.clock.value) })).toContain('held unknown')
})

it('F9 stale journal reclaim guard cannot stop fresh rotation forever', () => {
  const root = scratch(), guard = join(root, 'journal-reclaim.d')
  mkdirSync(guard)
  utimesSync(guard, new Date(0), new Date(0))
  const release = claimJournalRotation(root)
  expect(release, 'rotation recovers stale reclaim guard').toBeTypeOf('function')
  release?.()
})

it('F9 stale rotation claim plus stale reclaim guard recovers on the next attempt', () => {
  const root = scratch(), claim = join(root, 'journal-rotate.d'), guard = join(root, 'journal-reclaim.d')
  for (const directory of [claim, guard]) {
    mkdirSync(directory)
    utimesSync(directory, new Date(0), new Date(0))
  }
  expect(claimJournalRotation(root), 'first attempt only reclaims the stale guard').toBeNull()
  expect(existsSync(guard), 'stale guard is removed even when the rotation claim already exists').toBe(false)
  const release = claimJournalRotation(root)
  try { expect(release, 'next attempt recovers the stale rotation claim').toBeTypeOf('function') }
  finally { release?.() }
  expect(existsSync(claim)).toBe(false)
})

it('F10 aborted waits are terminal rather than censored', async () => {
  const root = scratch(), env = envFor(root)
  const lease = await acquireSuiteLock({ root, env })
  const controller = new AbortController()
  try {
    const waiting = acquireSuiteLock({ root, env, signal: controller.signal, onWait: () => controller.abort() })
    await expect(waiting).rejects.toMatchObject({ code: 'ABORT_ERR' })
    const journal = readSuiteLockJournal(root)
    const aborted = journal.tickets.find((ticket: { leaseId: string }) => ticket.leaseId !== lease.holder.leaseId)
    expect(aborted?.censored, 'aborted wait is terminal').toBe(false)
    expect(aborted?.abort).toBeTruthy()
  } finally { releaseSuiteLock(lease) }
})

it('F10 real package wrapper argv keeps its command label', () => {
  expect(journalCommand(['node', 'scripts/lint-gate.mjs'])).toBe('lint')
  expect(journalCommand(['node', 'scripts/script-gates.mjs', 'quality'])).toBe('quality')
})
