import { memoryHost } from './helpers/lot03-memory-host.js'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'

type Ranked = { number: number; light: boolean; waitedMs: number; reason: { passable: boolean } }
const { files: fs, tmpdir } = memoryHost()
const { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } = fs
let order: { orderSuiteLockTickets: (...args: unknown[]) => { levelOrder: string; tickets: Ranked[] } }
let status: { suiteLockStatusSnapshot: (...args: unknown[]) => { queue: Ranked[] };
  formatSuiteLockStatus: (...args: unknown[]) => string }
let lock: { acquireSuiteLock: (options: object) => Promise<unknown> }
const clock = Date.parse('2026-01-01T12:00:00Z')
const roots: string[] = []

beforeEach(() => {
  vi.useFakeTimers({ now: clock, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] })
  const root = mkdtempSync(join(tmpdir(), 'suite-light-runtime-')); roots.push(root)
  const identity = { currentPidNamespace: () => 'fake-namespace', processStartTime: () => 1, pidNamespaceHasProcesses: () => true }
  const platform = { hostPlatform: 'linux', readHostPlatform: () => 'linux',
    suiteLockBootClock: () => ({ uptimeMs: 1_000_000, bootId: 'fake-boot' }) }
  const adapter = { hostAdapter: { readProcessLiveness: () => ({ status: 'alive' }) } }
  const sandbox = moduleSandbox({ 'node:fs': fs,
    'node:os': { homedir: () => root, userInfo: () => ({ homedir: root }), tmpdir: () => root },
    './lane-sandbox.mjs': { insideChildUserNamespace: () => false },
    './host/platform.mjs': platform, './platform.mjs': platform,
    './host/adapter.mjs': adapter, './adapter.mjs': adapter,
    './host/pid-namespace.mjs': identity, './pid-namespace.mjs': identity,
    './host/suite-lock-resources.mjs': { startSuiteResourceSampler: () => undefined },
    '../artifact-server.mjs': { pidAlive: () => true },
  }, { process: { env: {}, pid: 4242, platform: 'linux', argv: ['node', 'fixture'], cwd: () => root,
    stderr: Object.assign(new EventEmitter(), { write: () => true }) },
    Date, performance, setTimeout, clearTimeout, AbortController })
  const subject = (file: string) => sandbox.load(fileURLToPath(new URL(`../../../../plugin/bin/lib/${file}.mjs`, import.meta.url)))
  order = subject('suite-lock-order') as typeof order
  status = subject('suite-lock-status') as typeof status
  lock = subject('suite-lock') as typeof lock
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function ticket(number: number, level: number, project: string, minutes: number, light = false) {
  return { number, record: { level, levelOrderVersion: 4, project, size: 'L', light,
    pid: 10_000 + number, pidNamespace: 'fake-namespace', startTime: 1,
    argv: ['synthetic-job'], startedAt: new Date(clock - minutes * 60_000).toISOString(),
    ...(!light ? { lightGrantsGeneration: 'fake-generation', lightGrantsAtQueue: 0 } : {}),
  } }
}

function fixture(grants = 0, generation = 'fake-generation') {
  const tickets = [ticket(1, 0, 'alpha', 19), ticket(2, 1, 'beta', 184),
    ticket(3, 1, 'gamma', 180, true), ticket(4, 1, 'gamma', 37, true)]
  const counter = { generation, grants }
  const holder = { ...ticket(0, 1, 'holder', 200).record, leaseId: 'fake-holder' }
  const current = { held: true, holder }
  const context = { turns: { alpha: 0, beta: 0, gamma: 10 }, history: {}, precedence: {} }
  const ranked = () => order.orderSuiteLockTickets(tickets, counter, Date.now(), undefined, context)
  const snapshot = () => status.suiteLockStatusSnapshot(current, tickets, counter, Date.now(), {}, undefined, context)
  return { tickets, counter, holder, ranked, snapshot }
}

it.each([0, 7])('P1 lights pass the same-rank exclusive with %i prior grants, after P0', (grants) => {
  const queue = fixture(grants)
  expect(queue.ranked().levelOrder).toBe('rank-v4')
  expect(queue.ranked().tickets.map(({ number }: { number: number }) => number)).toEqual([1, 3, 4, 2])
  expect(queue.snapshot().queue.map(({ number }: { number: number }) => number)).toEqual([1, 3, 4, 2])
  expect(queue.snapshot().queue.filter(({ light }: { light: boolean }) => light).map(({ reason }: { reason: object }) => reason))
    .toMatchObject([{ light: true, passable: false }, { light: true, passable: false }])
  expect(status.formatSuiteLockStatus(queue.snapshot(), 'synthetic holder')).toContain('light, bounded lane')
})

it.each([
  [8, 'fake-generation'], [9, 'fake-generation'], [0, 'replacement-generation'],
])('the earlier exclusive blocks P1 lights at grants %i in generation %s', (grants, generation) => {
  const queue = fixture(grants, generation)
  expect(queue.ranked().tickets.map(({ number }: { number: number }) => number)).toEqual([1, 2, 3, 4])
  expect(queue.ranked().tickets.find(({ number }: { number: number }) => number === 2)!.reason.passable).toBe(false)
})

it('recomputes the eight-grant bound after the first light runs instead of promising both passes', () => {
  const queue = fixture(7)
  queue.tickets.shift() // P0 finished; the synthetic holder has also released.
  expect(queue.ranked().tickets[0]!.number).toBe(3)
  queue.tickets.splice(1, 1) // First P1 light finished.
  queue.counter.grants += 1
  expect(queue.ranked().tickets.map(({ number }: { number: number }) => number)).toEqual([2, 4])
})

it('hours of waiting do not spend a grant budget or promote P1 ahead of P0', () => {
  const queue = fixture()
  vi.setSystemTime(clock + 12 * 3600_000)
  expect(queue.snapshot().queue.map(({ number }: { number: number }) => number)).toEqual([1, 3, 4, 2])
  expect(queue.counter.grants).toBe(0)
  expect(queue.snapshot().queue.find(({ number }: { number: number }) => number === 3)!.waitedMs).toBe(15 * 3600_000)
})

function privateQueue(queue: ReturnType<typeof fixture>) {
  const root = mkdtempSync(join(tmpdir(), 'suite-light-wait-'))
  roots.push(root)
  mkdirSync(join(root, 'lock.d'))
  mkdirSync(join(root, 'queue.d'))
  writeFileSync(join(root, 'lock.d/holder.json'), JSON.stringify(queue.holder))
  writeFileSync(join(root, 'light-grants'), JSON.stringify(queue.counter))
  for (const { number, record } of queue.tickets) {
    const file = join(root, 'queue.d', `${String(number).padStart(16, '0')}.json`)
    writeFileSync(file, JSON.stringify(record))
    utimesSync(file, new Date(clock), new Date(clock))
  }
  return root
}

it.each(['P0', 'P1'])('a %s light cannot acquire while the fake live holder owns the mutex', async (priority) => {
  const queue = fixture()
  const root = privateQueue(queue)
  const before = readFileSync(join(root, 'lock.d/holder.json'), 'utf8')
  const beforeAcquire = vi.fn()
  const lines: string[] = []
  await expect(lock.acquireSuiteLock({ root, cwd: root, env: {}, priority, project: 'gamma', size: 'L', light: true,
    waitS: 0, now: () => Date.now(), platform: 'linux', insideSandbox: false,
    pidNamespace: 'fake-namespace', startTime: 1, processStartTime: () => 1,
    beforeAcquire, onWait: (line: string) => lines.push(line),
  })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
  expect(beforeAcquire).toHaveBeenCalledTimes(priority === 'P0' ? 1 : 0)
  expect(lines.join('\n')).toContain(priority === 'P0' ? 'position 1 of 5' : 'position 4 of 5')
  expect(readFileSync(join(root, 'lock.d/holder.json'), 'utf8')).toBe(before)
  expect(JSON.parse(readFileSync(join(root, 'light-grants'), 'utf8'))).toEqual(queue.counter)
})
