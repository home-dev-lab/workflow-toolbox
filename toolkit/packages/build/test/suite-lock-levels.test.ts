import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// @ts-expect-error runtime JavaScript under plugin/
import * as lock from '../../../../plugin/bin/lib/suite-lock.mjs'
// @ts-expect-error runtime JavaScript under plugin/
import { ensureLightCounter, ensureP0Counter, readAdmissionCounter, readLightCounter, readP0Counter, recordP0Grant, removeTicket } from '../../../../plugin/bin/lib/host/suite-lock-queue.mjs'
import { takeTicket } from './helpers/deep-status-ticket.js'
// @ts-expect-error runtime JavaScript under plugin/
import { orderSuiteLockTickets, P0_BYPASS_MAX_GRANTS } from '../../../../plugin/bin/lib/suite-lock-order.mjs'
// @ts-expect-error runtime JavaScript under plugin/
import { suiteQueueAdvanced } from '../../../../plugin/bin/lib/suite-lock-progress.mjs'
// @ts-expect-error runtime JavaScript under plugin/
import { currentPidNamespace } from '../../../../plugin/bin/lib/host/pid-namespace.mjs'
// @ts-expect-error runtime JavaScript under plugin/
import * as statusApi from '../../../../plugin/bin/lib/suite-lock-status.mjs'
// @ts-expect-error runtime JavaScript under plugin/
import * as priorityApi from '../../../../plugin/bin/lib/suite-lock-priority.mjs'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'
import { renewBrokerFixture, suiteBrokerAddress } from './helpers/suite-broker-fixture.js'

// The lock samples its own process tree (`getconf`, on a zero-delay timer) and names the project with git. No case here
// is about either, so both answer from memory; suite-lock-resources and suite-lock-rank tests cover their behaviour.
vi.mock('../../../../plugin/bin/lib/host/suite-lock-resources.mjs', async (original) => ({
  ...await original<object>(), startSuiteResourceSampler: () => undefined,
}))
vi.mock('../../../../plugin/bin/lib/host/suite-lock-project.mjs', () => ({ defaultSuiteLockProject: () => 'fixture' }))

// The in-process cases of the suite-lock levels: ordering, aging, counters, renewal and status snapshots, each against a
// private temporary root. Every clock is injected or faked from FIXED_NOW, and every wait advances the fake clock; no
// case starts a process or opens a socket. The cases that run the lock CLI, a real broker, a socket peer or a
// git-archived older client are in suite-lock-levels.integration.test.ts.
const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
// The one instant every fixture and fake clock of this file starts from (the literal the aging cases already used).
const FIXED_NOW = Date.parse('2026-01-01T12:00:00Z')
// The fake clock's current reading, for a case that measures elapsed fake time.
const fakeNow = () => vi.getMockedSystemTime()!.getTime()
const roots: string[] = []
// The lock reads Date and measures waits and holds on performance.now: every case starts with both faked from
// FIXED_NOW (timers stay real until a case installs its own fake clock).
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'performance'], now: FIXED_NOW }) })
afterEach(() => {
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
})
const temp = () => { const root = mkdtempSync(join(tmpdir(), 'wt-lock-levels-')); roots.push(root); return root }
const envFor = (root: string, extra: NodeJS.ProcessEnv = {}) => sealedPluginCliEnv(root, {
  WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: '', ...extra,
})
const records = (root: string) => existsSync(join(root, 'queue.d')) ? readdirSync(join(root, 'queue.d')).filter((name) => name.endsWith('.json')).sort() : []
// A variable specifier keeps the plugin's untyped runtime JavaScript out of the type check without an expect-error.
const loadPluginModule = (relative: string) => import(pathToFileURL(join(ROOT, relative)).href)
// Fake timers for a case whose acquisitions wait: polls, deadlines and Date all run on the fake clock from FIXED_NOW.
const useWaitingClock = () => vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'], now: FIXED_NOW })
// The lock pauses between bounded retries (counter reads, renames) with an Atomics wait. Here that pause never sleeps:
// it moves the fake clock by the requested milliseconds when one is installed, and returns at once otherwise.
function stubLockPauses() {
  vi.spyOn(Atomics, 'wait').mockImplementation((_buffer, _index, _value, ms) => {
    if (vi.isFakeTimers()) vi.setSystemTime(fakeNow() + (ms ?? 0))
    return 'timed-out'
  })
}
// Advances the fake clock in 10 ms steps until `check` holds; the bound is 15 s of fake time, as the real-time bound was.
async function waitFor(check: () => boolean) {
  for (let elapsed = 0; !check(); elapsed += 10) {
    if (elapsed >= 15_000) throw new Error('fixture deadline')
    await vi.advanceTimersByTimeAsync(10)
  }
}
// Advances the fake clock until `pending` settles, then returns it (same 15 s fake-time bound).
async function settle<T>(pending: Promise<T>) {
  let settled = false
  void pending.then(() => { settled = true }, () => { settled = true })
  await waitFor(() => settled)
  return pending
}
async function service(root: string, specs: Array<{ name: string; priority?: string; light?: boolean; api?: typeof lock; now?: () => number }>) {
  useWaitingClock()
  const holder = await lock.acquireSuiteLock({ root, env: envFor(root) })
  const order: string[] = []; const levels: Array<number | undefined> = []; let inside = 0; let peak = 0
  const all: Promise<void>[] = []
  const abort = new AbortController()
  try {
    for (const spec of specs) {
      const api = spec.api ?? lock
      const promise = api.acquireSuiteLock({ root, env: envFor(root, { WT_SUITE_LOCK_PRIORITY: spec.priority }),
        ...(spec.priority === 'release' ? { priority: 'release' } : {}), light: spec.light, argv: [spec.name],
        waitS: 5, staleS: 5, pollMs: 10, signal: abort.signal, ...(spec.now ? { now: spec.now } : {}),
      }).then(async (lease: { holder: { leaseId: string; level?: number } }) => {
        inside += 1; peak = Math.max(peak, inside)
        expect(lock.readSuiteLock({ root }).holder.leaseId).toBe(lease.holder.leaseId)
        await new Promise<void>((resolve) => setImmediate(resolve)); order.push(spec.name); levels.push(lease.holder.level); inside -= 1; api.releaseSuiteLock(lease)
      })
      all.push(promise); void promise.catch(() => {})
      await waitFor(() => records(root).length === all.length)
    }
    lock.releaseSuiteLock(holder); await settle(Promise.all(all))
    return { order, peak, levels }
  } finally { abort.abort(); lock.releaseSuiteLock(holder); await Promise.allSettled(all) }
}
function seed(root: string, fields: Record<string, unknown> = {}) {
  const counter = ensureLightCounter(root)
  return takeTicket(join(root, 'queue.d'), { pid: process.pid, pidNamespace: currentPidNamespace(), startTime: null,
    argv: ['queued'], startedAt: new Date(FIXED_NOW).toISOString(), level: 1,
    lightGrantsAtQueue: counter.grants, lightGrantsGeneration: counter.generation, ...fields }) as number
}

describe('card levels and exact mixed-version ordering', () => {
  registerDeclaredLevelOrdering()
  registerLegacyLevelAging()
  registerLegacyP0Traffic()
})

function registerDeclaredLevelOrdering() {
  it('v4 keeps declared P2 after hours while mixed snapshots retain legacy aging', () => {
    const root = temp(); const now = FIXED_NOW
    seed(root, { level: 2, levelOrderVersion: 4, startedAt: new Date(now - 3 * 3600_000).toISOString() })
    seed(root, { level: 1, levelOrderVersion: 4 })
    expect(lock.readSuiteLockStatus({ root, env: envFor(root), now: () => now }).queue.map((entry: { number: number }) => entry.number)).toEqual([2, 1])
  })
  it('C1 serves a later P0 before two P2 tickets, then P2 FIFO', async () => {
    const result = await service(temp(), [{ name: 'P2a', priority: 'P2' }, { name: 'P2b', priority: 'P2' }, { name: 'P0', priority: 'P0' }])
    expect(result.order, 'P0 queued after two P2 must be served first').toEqual(['P0', 'P2a', 'P2b'])
  })
  it('C2 retains exclusive FIFO within a level and release ahead of P0', async () => {
    const result = await service(temp(), [{ name: 'P0a', priority: 'P0' }, { name: 'P0b', priority: 'P0' }, { name: 'R', priority: 'release' }])
    expect(result.order).toEqual(['R', 'P0a', 'P0b'])
    expect(result.levels, 'release and P0 holders always record numeric level zero').toEqual([0, 0, 0])
  })
}

function registerLegacyLevelAging() {
  it.each([29, 31, 61])('C3 ages P2 with an injected clock after %i minutes', async (minutes) => {
    const root = temp(); const now = Date.parse('2026-01-01T12:00:00Z')
    seed(root, { level: 2, startedAt: new Date(now - minutes * 60_000).toISOString() })
    seed(root, { level: 0, startedAt: new Date(now).toISOString() })
    const snapshot = lock.readSuiteLockStatus({ root, env: envFor(root), now: () => now })
    expect(snapshot.queue.map((item: { number: number }) => item.number)).toEqual(minutes >= 60 ? [1, 2] : [2, 1])
    expect(snapshot.queue.find((item: { number: number }) => item.number === 1).effectiveLevel).toBe(minutes >= 60 ? 0 : minutes >= 30 ? 1 : 2)
  })
  it('C3b fully aged or invalid-time tickets cannot be passed by later P0 light arrivals', () => {
    const root = temp(); const now = FIXED_NOW
    seed(root, { level: 2, startedAt: 'unparsable' }); seed(root, { level: 0, light: true })
    expect(lock.readSuiteLockStatus({ root, env: envFor(root), now: () => now }).queue.map((item: { number: number }) => item.number)).toEqual([1, 2])
  })
  it.each([0, 1, 2])('F1 a P%i exclusive becomes unpassable after one aging step', (level) => {
    const root = temp(); const now = FIXED_NOW
    const counter = ensureLightCounter(root)
    const ordered = orderSuiteLockTickets([{ number: 1, record: { level, startedAt: new Date(now - 30 * 60_000).toISOString(), lightGrantsGeneration: counter.generation, lightGrantsAtQueue: 0 } }], counter, now)
    expect(ordered.tickets[0].key[1]).toBe(0)
    const earlier = seed(root, { level: 0, startedAt: new Date(now - 30 * 60_000).toISOString() })
    const later = seed(root, { level, startedAt: new Date(now - 30 * 60_000).toISOString() })
    seed(root, { level: 0, light: true })
    const queue = lock.readSuiteLockStatus({ root, env: envFor(root), now: () => now }).queue
    expect(queue[0].number, 'earlier aged P0 exclusive must precede later aged P1 exclusive').toBe(earlier)
    expect(queue.findIndex((entry: { number: number }) => entry.number === later)).toBeGreaterThan(0)
  })
}

function registerLegacyP0Traffic() {
  it('F1 serves P0 within bounded admissions under replenished aged P1 traffic', () => {
    const now = FIXED_NOW; const counter = { generation: 'same', grants: 0 }
    const record = (level: number, startedAt: number) => ({ level, startedAt: new Date(startedAt).toISOString(), lightGrantsAtQueue: 0, lightGrantsGeneration: 'same' })
    let queue = Array.from({ length: 11 }, (_, index) => ({ number: index + 1, record: record(index === 0 ? 0 : 1, now) }))
    let clock = now + 40 * 60_000; let next = 12; let admitted = false
    for (let admission = 0; admission < 1000; admission += 1) {
      const head = orderSuiteLockTickets(queue, counter, clock).tickets[0]
      if (head.number === 1) { admitted = true; break }
      queue = queue.filter((ticket) => ticket.number !== head.number)
      queue.push({ number: next++, record: record(1, clock) }); clock += 5 * 60_000
    }
    expect(admitted, 'P0 must acquire within bounded admissions despite replenished aged P1 exclusives').toBe(true)
  })
}


// Tickets a bounded-P0 client writes: the order-version marker, plus the P0 counter at queue time for P1/P2.
function seedBounded(root: string, fields: Record<string, unknown> = {}) {
  const p0 = ensureP0Counter(root)
  const queueFields = fields.level === 0 ? {} : { p0GrantsAtQueue: p0.grants, p0GrantsGeneration: p0.generation }
  return seed(root, { levelOrderVersion: 2, ...queueFields, ...fields })
}
const minutesAgo = (now: number, minutes: number) => new Date(now - minutes * 60_000).toISOString()
const statusNumbers = (root: string, now: number) => lock.readSuiteLockStatus({ root, env: envFor(root), now: () => now })
  .queue.map((item: { number: number }) => item.number)
// Three P1/P2 tickets queued 61, 120 and 180 minutes ago: past one hour every one of them ages to P0 by time alone.
function agedQueue(root: string, now: number) {
  return [seedBounded(root, { level: 1, startedAt: minutesAgo(now, 61) }), seedBounded(root, { level: 2, startedAt: minutesAgo(now, 120) }),
    seedBounded(root, { level: 1, startedAt: minutesAgo(now, 180) })]
}
function grantP0(root: string, count: number) { for (let index = 0; index < count; index += 1) recordP0Grant(root) }

describe('declared P0 order in a queue older than one hour (bounded P0 bypass): order and bound', () => {
  it('B1 a declared P0 queued after aged P1/P2 tickets is served first; aged tickets keep their order', () => {
    const root = temp(); const now = Date.parse('2026-01-01T12:00:00Z')
    const aged = agedQueue(root, now); const p0 = seedBounded(root, { level: 0, startedAt: minutesAgo(now, 0) })
    expect(statusNumbers(root, now), 'a fresh declared P0 must precede P1/P2 tickets aged past one hour').toEqual([p0, ...aged])
  })
  it('B1b a declared P0 queued before the aged tickets stays first (regression lock)', () => {
    const root = temp(); const now = Date.parse('2026-01-01T12:00:00Z')
    const p0 = seedBounded(root, { level: 0, startedAt: minutesAgo(now, 5) }); const aged = agedQueue(root, now)
    expect(statusNumbers(root, now)).toEqual([p0, ...aged])
  })
  it('B2 the bypass is bounded: 15 counted P0 admissions keep P0 first, the 16th lets aged tickets age to P0 in FIFO', () => {
    expect(P0_BYPASS_MAX_GRANTS, 'the stated bound').toBe(16)
    const now = Date.parse('2026-01-01T12:00:00Z')
    const within = temp(); const agedWithin = agedQueue(within, now); grantP0(within, 15)
    const p0Within = seedBounded(within, { level: 0, startedAt: minutesAgo(now, 0) })
    expect(statusNumbers(within, now), '15 P0 admissions since queue time: still inside the bound').toEqual([p0Within, ...agedWithin])
    const spent = temp(); const agedSpent = agedQueue(spent, now); grantP0(spent, 16)
    const p0Spent = seedBounded(spent, { level: 0, startedAt: minutesAgo(now, 0) })
    expect(statusNumbers(spent, now), '16 P0 admissions since queue time: aged tickets join P0 and go first by number').toEqual([...agedSpent, p0Spent])
  })
})


describe('declared P0 order in a queue older than one hour (bounded P0 bypass): counting P0 admissions', () => {
  it('B5 a real P0 acquisition passes aged tickets and counts one P0 grant; P1 and release admissions do not', async () => {
    const root = temp(); const now = FIXED_NOW
    const aged = [seedBounded(root, { level: 1, startedAt: minutesAgo(now, 90) }), seedBounded(root, { level: 2, startedAt: minutesAgo(now, 150) })]
    const before = readP0Counter(root)
    const p0 = await lock.acquireSuiteLock({ root, env: envFor(root), priority: 'P0', now: () => now, waitS: 1, staleS: 1, pollMs: 10 })
      .catch((error: { code: string }) => error.code)
    expect(typeof p0, 'a declared P0 must acquire while P1/P2 tickets aged past one hour wait').toBe('object')
    lock.releaseSuiteLock(p0)
    expect(readP0Counter(root), 'a declared P0 admission counts one P0 grant').toEqual({ generation: before.generation, grants: before.grants + 1 })
    for (const number of aged) removeTicket(join(root, 'queue.d'), number)
    for (const options of [{ priority: 'P1' }, { priority: 'release' }, { priority: 'P2', light: true }]) {
      lock.releaseSuiteLock(await lock.acquireSuiteLock({ root, env: envFor(root), ...options }))
    }
    expect(readP0Counter(root).grants, 'P1, P2 light and release admissions count no P0 grant').toBe(before.grants + 1)
    lock.releaseSuiteLock(await lock.acquireSuiteLock({ root, env: envFor(root), priority: 'P0', light: true }))
    expect(readP0Counter(root).grants, 'a light declared P0 admission counts too').toBe(before.grants + 2)
  })
  it('B5b a P0 admission never creates the P0 counter', async () => {
    const root = temp()
    lock.releaseSuiteLock(await lock.acquireSuiteLock({ root, env: envFor(root), priority: 'P0' }))
    expect(existsSync(join(root, 'p0-grants'))).toBe(false)
  })
})

describe('declared P0 order in a queue older than one hour (bounded P0 bypass): which tickets are passable', () => {
  it('B6 a ticket with another P0 generation, or no P0 fields, is not passable and ages as before', () => {
    const root = temp(); const now = Date.parse('2026-01-01T12:00:00Z')
    const passable = seedBounded(root, { level: 1, startedAt: minutesAgo(now, 90) })
    const otherGeneration = seedBounded(root, { level: 1, startedAt: minutesAgo(now, 90), p0GrantsGeneration: 'other' })
    const noFields = seed(root, { level: 1, startedAt: minutesAgo(now, 90), levelOrderVersion: 2 })
    const p0 = seedBounded(root, { level: 0, startedAt: minutesAgo(now, 0) })
    expect(statusNumbers(root, now), 'only the ticket with a matching P0 record is passed').toEqual([otherGeneration, noFields, p0, passable])
  })
  it.each([{ p0GrantsGeneration: 'other' }, { p0GrantsAtQueue: undefined }, { p0GrantsAtQueue: 1.5 }, { p0GrantsAtQueue: 4 }, { p0GrantsGeneration: null }])('B6b pure: an aged P1 recorded with %j is not passable', (fields) => {
    const now = Date.parse('2026-01-01T12:00:00Z'); const p0Counter = { generation: 'same', grants: 3 }; const counter = { generation: 'light', grants: 0 }
    const marker = { levelOrderVersion: 2, lightGrantsGeneration: 'light', lightGrantsAtQueue: 0 }
    const tickets = [{ number: 1, record: { ...marker, level: 1, startedAt: minutesAgo(now, 90), p0GrantsAtQueue: 0, p0GrantsGeneration: 'same', ...fields } },
      { number: 2, record: { ...marker, level: 0, startedAt: minutesAgo(now, 0) } }]
    const ordered = orderSuiteLockTickets(tickets, counter, now, p0Counter)
    expect(ordered.levelOrder).toBe('bounded-p0')
    expect(ordered.tickets.map((ticket: { number: number }) => ticket.number)).toEqual([1, 2])
    const control = orderSuiteLockTickets([{ ...tickets[0]!, record: { ...tickets[0]!.record, p0GrantsAtQueue: 0, p0GrantsGeneration: 'same' } }, tickets[1]!], counter, now, p0Counter)
    expect(control.tickets.map((ticket: { number: number }) => ticket.number), 'control: the same ticket with a matching record is passed').toEqual([2, 1])
  })
})

describe('declared P0 order in a queue older than one hour (bounded P0 bypass): unreadable start time and status', () => {
  it('B7 bounded twin of C3b: an unreadable start time with P0 budget is floored at P1, so a later P0 light passes it', () => {
    const root = temp(); const now = FIXED_NOW
    const unreadable = seedBounded(root, { level: 2, startedAt: 'unparsable' }); const light = seedBounded(root, { level: 0, light: true })
    const snapshot = lock.readSuiteLockStatus({ root, env: envFor(root), now: () => now })
    expect(snapshot.queue.map((item: { number: number }) => item.number)).toEqual([light, unreadable])
    expect(snapshot.queue[1].effectiveLevel, 'floored at P1 while the P0 budget remains').toBe(1)
  })
})

describe('declared P0 order in a queue older than one hour (bounded P0 bypass): when the P0 counter cannot be written', () => {
  it('B9 a P0 grant that cannot be written invalidates the P0 counter, so tickets recorded against it age as before', async () => {
    const root = temp(); const counter = ensureP0Counter(root); mkdirSync(join(root, `p0-grants.${process.pid}.tmp`))
    const notes: string[] = []; vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { notes.push(String(chunk)); return true })
    const held = await lock.acquireSuiteLock({ root, env: envFor(root), priority: 'P0' })
    try {
      expect(held.holder.leaseId).toBeTruthy()
      expect(notes.filter((line) => line.includes('P0 admission not counted')), 'one stderr line names the uncounted admission and the reset').toHaveLength(1)
      expect(existsSync(join(root, 'p0-grants')), 'the counter is removed, never left behind unchanged').toBe(false)
    } finally { lock.releaseSuiteLock(held) }
    const now = FIXED_NOW
    const aged = seed(root, { level: 1, startedAt: minutesAgo(now, 90), levelOrderVersion: 2, p0GrantsAtQueue: counter.grants, p0GrantsGeneration: counter.generation })
    const p0 = seed(root, { level: 0, startedAt: minutesAgo(now, 0), levelOrderVersion: 2 })
    expect(statusNumbers(root, now), 'the aged P1 recorded against the removed counter is no longer passed').toEqual([aged, p0])
  })
  it('B9c a P0 grant whose write AND invalidation both fail fails the admission: the lease is handed back, nothing overtakes silently', async () => {
    const root = temp(); const counter = ensureP0Counter(root)
    const failure = (code: string) => () => { throw Object.assign(new Error(code), { code }) }
    const attempt = lock.acquireSuiteLock({ root, env: envFor(root), priority: 'P0', waitS: 1, pollMs: 10, p0GrantSeams: { write: failure('EIO'), remove: failure('EIO') } })
    await expect(attempt).rejects.toMatchObject({ code: 'EIO' })
    expect(lock.readSuiteLock({ root }).held, 'the provisional lease was handed back').toBe(false)
    expect(records(root), 'the ticket is withdrawn').toEqual([])
    expect(readP0Counter(root)).toEqual(counter)
  })
})

// The injected counter readers may only read inside the case's private root; any other path is refused, never read.
function inRoot(root: string, path: string): string {
  const rest = relative(root, path)
  if (rest === '' || rest === '..' || rest.startsWith(`..${sep}`) || isAbsolute(rest)) throw new Error(`read outside the private root refused: ${path}`)
  return rest
}

describe('declared P0 order in a queue older than one hour (bounded P0 bypass): counter reads', () => {
  it('the private-root read guard maps a path under the root to its part below the root and refuses the root, a parent and an outside path', () => {
    const root = temp()
    expect(inRoot(root, join(root, 'p0-grants'))).toBe('p0-grants')
    expect(inRoot(root, join(root, '..inside'))).toBe('..inside')
    for (const outside of [root, join(root, '..'), join(root, '..', 'other'), join(tmpdir(), 'elsewhere')]) {
      expect(() => inRoot(root, outside)).toThrow('read outside the private root refused')
    }
  })
  it('B9d a transient counter read error is retried before it reads as no counter; absence and corruption are not retried', () => {
    stubLockPauses()
    const root = temp(); const counter = ensureP0Counter(root)
    let calls = 0
    const flaky = (file: string, encoding: BufferEncoding) => { calls += 1; if (calls === 1) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); return readFileSync(join(root, inRoot(root, file)), encoding) }
    expect(readP0Counter(root, flaky), 'a sharing violation that clears is read through').toEqual(counter); expect(calls).toBe(2)
    let missing = 0
    const empty = temp()
    expect(readP0Counter(empty, (file: string, encoding: BufferEncoding) => { missing += 1; return readFileSync(join(empty, inRoot(empty, file)), encoding) })).toEqual({ generation: null, grants: 0 }); expect(missing).toBe(1)
    let persistent = 0
    expect(readP0Counter(root, () => { persistent += 1; throw Object.assign(new Error('EACCES'), { code: 'EACCES' }) })).toEqual({ generation: null, grants: 0 })
    expect(persistent, 'a persistent error is retried a bounded number of times').toBeGreaterThan(1)
    writeFileSync(join(root, 'p0-grants'), '{not json')
    let corrupt = 0
    expect(readP0Counter(root, (file: string, encoding: BufferEncoding) => { corrupt += 1; return readFileSync(join(root, inRoot(root, file)), encoding) })).toEqual({ generation: null, grants: 0 }); expect(corrupt).toBe(1)
  })
})

describe('declared P0 order in a queue older than one hour (bounded P0 bypass): queue-only fields', () => {
  it('B9b a queued P1 still acquires when the P0 counter cannot be created, and its queued ticket records no P0 fields', async () => {
    useWaitingClock(); stubLockPauses()
    const root = temp(); const holder = await lock.acquireSuiteLock({ root, env: envFor(root), priority: 'P0' }); mkdirSync(join(root, 'p0-grants'))
    const pending = lock.acquireSuiteLock({ root, env: envFor(root), priority: 'P1', waitS: 5, pollMs: 10 })
    try {
      await waitFor(() => records(root).length === 1)
      const ticket = JSON.parse(readFileSync(join(root, 'queue.d', records(root)[0]!), 'utf8'))
      expect(ticket).toMatchObject({ level: 1, levelOrderVersion: 4 }); expect(ticket).not.toHaveProperty('p0GrantsAtQueue'); expect(ticket).not.toHaveProperty('p0GrantsGeneration')
    } finally { lock.releaseSuiteLock(holder) }
    lock.releaseSuiteLock(await settle(pending))
  })
  it('B10 the holder record carries neither the order marker nor the queue-only P0 fields', async () => {
    const root = temp(); const held = await lock.acquireSuiteLock({ root, env: envFor(root), priority: 'P2' })
    try {
      const holder = JSON.parse(readFileSync(join(root, 'lock.d', 'holder.json'), 'utf8'))
      expect(holder).not.toHaveProperty('levelOrderVersion'); expect(holder).not.toHaveProperty('p0GrantsAtQueue'); expect(holder).not.toHaveProperty('p0GrantsGeneration')
      expect(existsSync(join(root, 'p0-grants')), 'a P2 waiter records against the P0 counter, creating it').toBe(true)
    } finally { lock.releaseSuiteLock(held) }
  })
})

const lightCounterRetryCases = [
  { code: 'none', during: 'no retry' },
  ...['EBUSY', 'EPERM', 'EACCES'].flatMap((code) =>
    ['hidden light admission', 'hung-queue holder'].map((during) => ({ code, during }))),
]

async function withAdvancingTimers<T>(pending: Promise<T>) {
  let settled = false
  void pending.then(() => { settled = true }, () => { settled = true })
  for (let elapsed = 0; !settled && elapsed < 6000; elapsed += 10) await vi.advanceTimersByTimeAsync(10)
  expect(settled, 'acquisition must settle while its retry timers advance').toBe(true)
  return pending
}

function registerLightCounterRenewalTest() {
  it.each(lightCounterRetryCases)('C6 renews on counter advancement despite a worse historical place; a hung queue times out ($during: $code)', async ({ code, during }) => {
    const root = temp(); const initial = await lock.acquireSuiteLock({ root, env: envFor(root) }); lock.releaseSuiteLock(initial)
    const ahead = seed(root)
    const notices: string[] = []; const renew = vi.fn(); const progress = vi.fn(); const handover = vi.fn(); let grants = 0; let result = 'waiting'
    const controller = new AbortController()
    const retry = vi.fn()
    if (code !== 'none') retry.mockImplementationOnce(() => { throw Object.assign(new Error(code), { code }) })
    useWaitingClock()
    const pending = lock.acquireSuiteLock({ root, env: envFor(root), waitS: 0.25, staleS: 0.25, pollMs: 70,
      signal: controller.signal, onRenew: renew, onProgress: progress, onHandover: handover,
      onWait: (line: string) => notices.push(line) }).then((lease: unknown) => { lock.releaseSuiteLock(lease); result = 'acquired' }, (error: { code: string }) => { result = error.code })
    try {
      await waitFor(() => notices.length > 0)
      expect(progress).toHaveBeenCalledWith({ ahead: 1, aheadExcludingRelease: 1, total: 2 })
      const laterP0 = seed(root, { level: 0 }) // Worsen the waiter's place without improving its historical best.
      for (; grants < 6; grants += 1) {
        await vi.advanceTimersByTimeAsync(50) // Leave room for a 100 ms transient retry inside the 250 ms watchdog.
        // Real, complete light admissions remain invisible as holders; wait for the lock to acknowledge each.
        await withAdvancingTimers(lock.acquireSuiteLock({ root, env: envFor(root), priority: 'P0', light: true, waitS: 0, pollMs: 1,
          beforeAcquire: during === 'hidden light admission' ? retry : undefined })
          .then((hidden: unknown) => lock.releaseSuiteLock(hidden)))
        await waitFor(() => renew.mock.calls.length > grants)
        expect(renew).toHaveBeenCalledTimes(grants + 1)
        expect(renew).toHaveBeenLastCalledWith({ ahead: 2, aheadExcludingRelease: 2, total: 3 })
      }
      expect(result).toBe('waiting'); expect(grants).toBeGreaterThan(4)
      expect(progress).toHaveBeenCalledTimes(1); expect(handover).not.toHaveBeenCalled()
      removeTicket(join(root, 'queue.d'), ahead); removeTicket(join(root, 'queue.d'), laterP0)
      await waitFor(() => result === 'acquired'); await pending
      const holder = await withAdvancingTimers(lock.acquireSuiteLock({ root, env: envFor(root), beforeAcquire: during === 'hung-queue holder' ? retry : undefined })); seed(root)
      try {
        const hung = expect(lock.acquireSuiteLock({ root, env: envFor(root), waitS: 0.15, staleS: 0.15, pollMs: 10 }))
          .rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
        await withAdvancingTimers(hung)
      } finally { lock.releaseSuiteLock(holder) }
      expect(retry).toHaveBeenCalledTimes(during === 'hidden light admission' ? 7 : during === 'hung-queue holder' ? 2 : 0)
    } finally { controller.abort(); vi.useRealTimers(); await pending }
  }, 10_000)
}

function registerCancellationChurnTest() {
  it('F2 cancellation churn behind the same hung holder still times out within its budget', async () => {
    const root = temp(); const held = await lock.acquireSuiteLock({ root, env: envFor(root), priority: 'P0' })
    seed(root, { level: 0 }); const now = FIXED_NOW; const renew = vi.fn(); let result = 'waiting'; let endedAt = Infinity
    const controller = new AbortController()
    useWaitingClock()
    const pending = lock.acquireSuiteLock({ root, env: envFor(root), priority: 'P0', waitS: 0.2, staleS: 0.2, pollMs: 50, signal: controller.signal, onRenew: renew })
      .then((lease: unknown) => { lock.releaseSuiteLock(lease); result = 'acquired' }, (error: { code: string }) => { result = error.code; endedAt = fakeNow() - now })
    try {
      await vi.advanceTimersByTimeAsync(0)
      for (let index = 0; index < 40; index += 1) {
        const cancelled = seed(root, { level: 0, light: true })
        await vi.advanceTimersByTimeAsync(50); removeTicket(join(root, 'queue.d'), cancelled)
        await vi.advanceTimersByTimeAsync(50)
      }
      expect(result, 'cancellation churn must not renew a hung-holder watchdog').toBe('WT_SUITE_LOCK_TIMEOUT')
      expect(endedAt).toBeLessThanOrEqual(250); expect(renew).not.toHaveBeenCalled()
    } finally { controller.abort(); lock.releaseSuiteLock(held); vi.useRealTimers(); await pending }
  })
}

function registerHiddenExclusiveRenewalTest() {
  it('F3 hidden exclusive P0 admissions renew a P2 waiter until it acquires', async () => {
    const root = temp(); const first = await lock.acquireSuiteLock({ root, env: envFor(root), priority: 'P0' }); lock.releaseSuiteLock(first)
    const ahead = seed(root, { level: 2 }); const renew = vi.fn(); const handover = vi.fn(); let result = 'waiting'
    const controller = new AbortController()
    useWaitingClock()
    const pending = lock.acquireSuiteLock({ root, env: envFor(root), priority: 'P2', waitS: 0.2, staleS: 0.2, pollMs: 50, signal: controller.signal, onRenew: renew, onHandover: handover })
      .then((lease: unknown) => { lock.releaseSuiteLock(lease); result = 'acquired' }, (error: { code: string }) => { result = error.code })
    try {
      await vi.advanceTimersByTimeAsync(0)
      for (let index = 0; index < 8; index += 1) {
        await vi.advanceTimersByTimeAsync(25)
        const hidden = await lock.acquireSuiteLock({ root, env: envFor(root), priority: 'P0', waitS: 0 }); lock.releaseSuiteLock(hidden)
        await vi.advanceTimersByTimeAsync(25)
      }
      removeTicket(join(root, 'queue.d'), ahead); await vi.advanceTimersByTimeAsync(50)
      expect(result, 'hidden exclusive admissions must renew the watchdog until acquisition').toBe('acquired')
      expect(renew.mock.calls.length).toBeGreaterThanOrEqual(4); expect(handover).not.toHaveBeenCalled()
      expect(readLightCounter(root).grants).toBe(0)
    } finally { controller.abort(); vi.useRealTimers(); removeTicket(join(root, 'queue.d'), ahead); await pending }
  })
}

describe('unobserved short-holder progress', () => {
  registerLightCounterRenewalTest()
  registerCancellationChurnTest()
  registerHiddenExclusiveRenewalTest()
  it('F3 renews only for increasing admissions under the same valid generation', () => {
    const before = { admissions: { generation: 'same', grants: 2 }, aheadNumbers: [1], counter: { generation: 'light', grants: 0 } }
    const place = { liveNumbers: [], admissions: { generation: 'same', grants: 3 }, counter: { generation: 'light', grants: 9 } }
    expect(suiteQueueAdvanced(before, place)).toBe(true)
    for (const admissions of [{ generation: 'same', grants: 2 }, { generation: 'same', grants: 1 }, { generation: 'other', grants: 9 }, { generation: null, grants: 9 }]) {
      expect(suiteQueueAdvanced(before, { ...place, admissions })).toBe(false)
    }
    expect(suiteQueueAdvanced({ ...before, admissions: { generation: null, grants: 0 } }, place)).toBe(false)
  })
  it.each([{}, { light: true }, { priority: 'release' }])('F3 counts every admission exactly once (%j)', async (options) => {
    const root = temp(); const first = await lock.acquireSuiteLock({ root, env: envFor(root), ...options })
    const counter = readAdmissionCounter(root)
    expect(counter.grants).toBe(1); lock.releaseSuiteLock(first)
    const second = await lock.acquireSuiteLock({ root, env: envFor(root), ...options })
    try { expect(readAdmissionCounter(root)).toEqual({ generation: counter.generation, grants: 2 }) }
    finally { lock.releaseSuiteLock(second) }
  })
  it.each(['admissions', `admissions.${process.pid}.tmp`])('F3 counter write failure at %s does not fail or retry admission', async (file) => {
    stubLockPauses()
    const root = temp(); mkdirSync(join(root, file)); const publish = vi.fn()
    const held = await lock.acquireSuiteLock({ root, env: envFor(root), beforePublish: publish })
    try { expect(held.holder.leaseId).toBeTruthy(); expect(publish).toHaveBeenCalledTimes(1); expect(existsSync(join(root, file))).toBe(true) }
    finally { lock.releaseSuiteLock(held) }
  })
})


describe('lane priority without a sandbox broker', () => {
  const laneLevels = [
    { declared: null, ambient: undefined, level: 2 },
    ...['P0', 'P1', 'P2'].flatMap((priority) => [
      { declared: null, ambient: priority, level: Number(priority.slice(1)) },
      { declared: priority, ambient: priority === 'P0' ? 'P2' : 'P0', level: Number(priority.slice(1)) },
    ]),
  ]
  it.each(laneLevels.flatMap((entry) => [false, true].map((light) => ({ ...entry, light }))))('a lane without a broker acquires its effective level ($declared, ambient $ambient, light=$light)', async ({ declared, ambient, level, light }) => {
    const { laneWorkerEnv } = await loadPluginModule('plugin/bin/wt-lane.mjs')
    const root = temp()
    const env = laneWorkerEnv(envFor(root, { WT_SUITE_LOCK_PRIORITY: ambient }), declared)
    const lease = await lock.acquireSuiteLock({ env, light })
    try {
      expect(lease.broker).toBeUndefined()
      expect(lease.holder.level, 'unsandboxed lane acquisition must use the host-resolved priority').toBe(level)
      expect(lock.readSuiteLock({ root }).holder.level).toBe(level)
    } finally { lock.releaseSuiteLock(lease) }
  })
})

function registerIsolatedPriorityEnvTest() {
  it.each(['P0', 'invalid'])('C10 default helpers neutralise polluted priority %s and long-hold env', (priority) => {
    vi.stubEnv('WT_SUITE_LOCK_PRIORITY', priority); vi.stubEnv('WT_SUITE_LOCK_LONG_HOLD_S', '0.001')
    vi.stubEnv('WT_SUITE_LOCK_LIGHT_HOLD_S', '0.001')
    const env = envFor(temp())
    expect(env.WT_SUITE_LOCK_PRIORITY).toBeUndefined(); expect(env.WT_SUITE_LOCK_LONG_HOLD_S).toBeUndefined()
    expect(env.WT_SUITE_LOCK_LIGHT_HOLD_S).toBeUndefined()
    expect(sealedPluginCliEnv(temp(), { WT_SUITE_LOCK_PRIORITY: 'P2' }).WT_SUITE_LOCK_PRIORITY).toBe('P2')
  })
}

describe('declaration and isolated environments', () => {
  it('ordinary non-lane acquisition still defaults to P1', async () => {
    const root = temp(); const lease = await lock.acquireSuiteLock({ root, env: envFor(root) })
    try { expect(lease.holder.level).toBe(1) }
    finally { lock.releaseSuiteLock(lease) }
  })
  it('F6 explicit root retains P0 despite an ambient broker and never connects', async () => {
    const root = temp(); const connect = vi.spyOn(net, 'connect')
    const held = await lock.acquireSuiteLock({ root, env: envFor(root, { WT_SUITE_LOCK_BROKER: join(root, 'missing.sock') }), priority: 'P0' })
    try { expect(held.broker).toBeUndefined(); expect(held.holder.level, 'explicit filesystem root must retain P0 despite an ambient broker').toBe(0); expect(connect).not.toHaveBeenCalled() }
    finally { lock.releaseSuiteLock(held) }
  })
  it.each(['invalid\n\u001b[31m', 'release'])('C8 invalid env %j warns safely and uses P1', async (value) => {
    const notes: string[] = []; vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { notes.push(String(chunk)); return true })
    const root = temp(); const lease = await lock.acquireSuiteLock({ root, env: envFor(root, { WT_SUITE_LOCK_PRIORITY: value }) })
    try { expect(lease.holder.level).toBe(1); expect(notes).toHaveLength(1); expect(notes[0]!.trim()).not.toMatch(/[\x00-\x1f\x7f-\x9f]/u) }
    finally { lock.releaseSuiteLock(lease) }
  })
  registerIsolatedPriorityEnvTest()
})

describe('light class holder warning timer', () => {
  registerLightTimerUnitTests()
  registerLightTimerLockTests()
  registerLightTimerCleanupTests()
})

// The seam of the light-class watcher and the static lane: only a light grant on the EXCLUSIVE mutex is a
// light lease past its class; a static-lane grant blocks no full suite, so it is never flagged.





function registerLightTimerUnitTests() {
  it('light class timer is unrefed, fires once strictly past the bound and sanitises the command', async () => {
    // @ts-expect-error runtime JavaScript under plugin/
    const { watchLightSuiteLease } = await import('../../../../plugin/bin/lib/suite-lock-light-hold.mjs')
    let now = 1000; let callback = () => {}; const unref = vi.fn(); const clear = vi.fn(); const write = vi.fn()
    const timer = { unref }; const schedule = vi.fn((fn: () => void) => { callback = fn; return timer })
    const stop = watchLightSuiteLease({ light: true, argv: ['job\n\u001b\u202e'], startedAt: new Date(now).toISOString() },
      { env: { WT_SUITE_LOCK_LIGHT_HOLD_S: '5' }, now: () => now, setTimer: schedule, clearTimer: clear, write })
    expect(unref).toHaveBeenCalledTimes(1); expect(schedule.mock.calls[0]).toHaveLength(2)
    now = 6000; callback(); expect(write).not.toHaveBeenCalled()
    now = 6001; callback(); now = 9000; callback()
    expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.calls[0]![0]).toBe('wt-suite-lock: light lease past its class: held 5.0 s above the 5 s bound (job???); the lock is still held, nobody is pre-empted\n')
    stop(); expect(clear).toHaveBeenCalledWith(timer)
  })
}

function registerLightTimerLockTests() {
  it('light class timer counts from the lease startedAt, not from arming', async () => {
    const { watchLightSuiteLease } = await loadPluginModule('plugin/bin/lib/suite-lock-light-hold.mjs')
    let now = 10_000; let callback = () => {}; const write = vi.fn()
    const schedule = vi.fn((fn: () => void) => { callback = fn; return { unref: vi.fn() } })
    watchLightSuiteLease({ light: true, argv: ['aged'], startedAt: new Date(now - 4000).toISOString() },
      { env: { WT_SUITE_LOCK_LIGHT_HOLD_S: '5' }, now: () => now, setTimer: schedule, clearTimer: vi.fn(), write })
    expect((schedule.mock.calls[0] as unknown[])[1], 'first delay is the bound minus the lease age, plus 1 ms').toBe(1001)
    now = 10_999; callback(); expect(write).not.toHaveBeenCalled()
    now = 11_001; callback(); expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.calls[0]![0]).toContain('held 5.0 s')
  })
  it('light class timer survives a stderr whose write throws', async () => {
    const { watchLightSuiteLease } = await loadPluginModule('plugin/bin/lib/suite-lock-light-hold.mjs')
    let now = 1000; let callback = () => {}
    const write = vi.fn(() => { throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }) })
    watchLightSuiteLease({ light: true, argv: ['x'], startedAt: new Date(now).toISOString() },
      { env: { WT_SUITE_LOCK_LIGHT_HOLD_S: '1' }, now: () => now, setTimer: (fn: () => void) => { callback = fn; return { unref: vi.fn() } }, clearTimer: vi.fn(), write })
    now = 5000; expect(() => callback()).not.toThrow(); expect(write).toHaveBeenCalledTimes(1)
  })
}

function registerLightTimerCleanupTests() {
  it('light class timer is cleared for a short lease, absent for exclusives and caps long timer delays', async () => {
    // @ts-expect-error runtime JavaScript under plugin/
    const { watchLightSuiteLease } = await import('../../../../plugin/bin/lib/suite-lock-light-hold.mjs')
    vi.useFakeTimers({ now: FIXED_NOW }); const write = vi.fn()
    const stop = watchLightSuiteLease({ light: true, argv: ['short'] }, { env: {}, write })
    expect(vi.getTimerCount()).toBe(1); stop(); expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(700_000); expect(write).not.toHaveBeenCalled()
    watchLightSuiteLease({ light: false, argv: ['exclusive'] }, { env: { WT_SUITE_LOCK_LIGHT_HOLD_S: '0' }, write })()
    expect(vi.getTimerCount()).toBe(0)
    const schedule = vi.fn(() => ({ unref: vi.fn() }))
    watchLightSuiteLease({ light: true, argv: ['long'] }, { env: { WT_SUITE_LOCK_LIGHT_HOLD_S: '3000000' }, setTimer: schedule, clearTimer: vi.fn(), write })()
    expect(schedule.mock.calls[0]).toHaveLength(2)
    expect((schedule.mock.calls[0] as unknown[])[1]).toBe(2_147_483_647)
  })
}




describe('light class status snapshot', () => {
  registerLightStatusBoundaryTests()
  registerLightStatusDefaultTests()
})

function registerLightStatusBoundaryTests() {
  it.each([599_999, 600_000, 600_001, 3_600_001])('light class status uses the full-precision holder age %i in text and JSON', async (ageMs) => {
    const root = temp(); const now = Date.parse('2026-01-01T12:00:00Z')
    const held = await lock.acquireSuiteLock({ root, env: envFor(root), light: true,
      startedAt: new Date(now - ageMs).toISOString(), argv: ['unsafe\n\u001b\u202e'] })
    try {
      const snapshot = lock.readSuiteLockStatus({ root, env: envFor(root), now: () => now })
      expect(snapshot).toMatchObject({ ageMs, lightPastClass: ageMs > 600_000, lightHoldBoundS: 600 })
      expect(statusApi.suiteLockStatusJson(snapshot)).toMatchObject({ lightPastClass: ageMs > 600_000, lightHoldBoundS: 600 })
      const text = statusApi.formatSuiteLockStatus(snapshot, lock.formatSuiteLockHolder(snapshot.holder))
      expect(text.includes('light lease past its class:')).toBe(ageMs > 600_000)
      expect(text.includes('long hold:')).toBe(ageMs > 3_600_000)
      if (ageMs > 600_000) {
        const line = text.split('\n').find((value: string) => value.startsWith('light lease past its class:'))!
        expect(line).toContain(`pid ${process.pid}`); expect(line).toContain('held '); expect(line).toContain('unsafe???')
        expect(line).not.toMatch(/[\x00-\x1f\u202e]/u)
      }
      expect(lock.readSuiteLock({ root }).held, 'status is warn-only').toBe(true)
    } finally { lock.releaseSuiteLock(held) }
  })
  it.each([true, false])('light class bound override and zero never flag an exclusive holder (light=%s)', async (light) => {
    const root = temp(); const now = FIXED_NOW
    const held = await lock.acquireSuiteLock({ root, env: envFor(root), light, startedAt: new Date(now - 5001).toISOString() })
    try {
      for (const bound of ['0', '5', '6']) {
        const snapshot = lock.readSuiteLockStatus({ root, env: envFor(root, { WT_SUITE_LOCK_LIGHT_HOLD_S: bound }), now: () => now })
        expect(snapshot).toMatchObject({ lightPastClass: light && Number(bound) < 5.001, lightHoldBoundS: Number(bound) })
        expect(statusApi.formatSuiteLockStatus(snapshot, '').includes('light lease past its class:')).toBe(light && Number(bound) < 5.001)
      }
    } finally { lock.releaseSuiteLock(held) }
  })
}

function registerLightStatusDefaultTests() {
  it('light class status names a dead light holder as stale only, not also past its class', () => {
    const holder = { pid: 4242, light: true, startedAt: '2026-01-01T00:00:00Z', argv: ['job'] }
    const current = { held: true, stale: true, holder, ageMs: 700_000, lightPastClass: true, lightHoldBoundS: 600, longHold: false, queue: [] }
    const text = statusApi.formatSuiteLockStatus(current, 'holder text')
    expect(text).toContain('stale holder')
    expect(text).not.toContain('light lease past its class:')
    expect(statusApi.formatSuiteLockStatus({ ...current, stale: false }, 'holder text')).toContain('light lease past its class:')
  })
  it('light class status leaves free and unknown-age holders unflagged', () => {
    const root = temp()
    expect(lock.readSuiteLockStatus({ root, env: envFor(root) })).toMatchObject({ lightPastClass: false, lightHoldBoundS: 600 })
    mkdirSync(join(root, 'lock.d')); writeFileSync(join(root, 'lock.d', 'holder.json'), JSON.stringify({ light: true, startedAt: 'unknown' }))
    expect(lock.readSuiteLockStatus({ root, env: envFor(root) })).toMatchObject({ ageMs: null, lightPastClass: false })
  })
  it.each(['bad\n\u001b', '-1', 'Infinity', ''])('light class invalid bound %j emits one safe diagnostic and defaults to 600', (value) => {
    const note = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    expect(priorityApi.suiteLockLightHoldSeconds({ WT_SUITE_LOCK_LIGHT_HOLD_S: value })).toBe(600)
    expect(note).toHaveBeenCalledTimes(1)
    expect(String(note.mock.calls[0]![0])).toContain('invalid WT_SUITE_LOCK_LIGHT_HOLD_S')
    expect(String(note.mock.calls[0]![0]).trim()).not.toMatch(/[\x00-\x1f]/u)
  })
}

describe('read-only status snapshot', () => {
  it.each([1, true, 'partial'])('F5 an acquiring waiter does not throw on primitive %j', async (primitive) => {
    useWaitingClock()
    const root = temp(); const number = takeTicket(join(root, 'queue.d'), primitive); const notices: string[] = []
    const pending = lock.acquireSuiteLock({ root, env: envFor(root), waitS: 1, staleS: 1, pollMs: 10, onWait: (line: string) => notices.push(line) })
      .then((lease: unknown) => { lock.releaseSuiteLock(lease); return 'acquired' }, (error: Error) => error.name)
    await waitFor(() => notices.length > 0); removeTicket(join(root, 'queue.d'), number)
    expect(await settle(pending), `acquisition must not throw for primitive ${JSON.stringify(primitive)}`).toBe('acquired')
  })
  it('C9e reads the clock once and does not initialise a missing queue or counter', () => {
    const root = temp(); const now = vi.fn(() => FIXED_NOW)
    expect(lock.readSuiteLockStatus({ root, env: envFor(root), now })).toMatchObject({ held: false, queue: [], order: 'levels' })
    expect(now).toHaveBeenCalledTimes(1); expect(readdirSync(root)).toEqual([])
  })
})












describe('broker fixture platform and lifecycle locks', () => {
  registerBrokerFixtureAddressTests()
  registerBrokerFixtureTimerTests()
})

function registerBrokerFixtureAddressTests() {
  it.each(['linux', 'darwin', 'win32'] as const)('uses a native IPC address on %s', (platform) => {
    const root = temp(); const address = suiteBrokerAddress(root, 'old-broker.sock', platform)
    if (platform === 'win32') expect(address).toMatch(/^\\\\\.\\pipe\\wt-suite-test-[a-f0-9]{24}$/)
    else expect(address).toBe(join(root, 'old-broker.sock'))
    expect(suiteBrokerAddress(root, 'other.sock', platform)).not.toBe(address)
  })
}


function registerBrokerFixtureTimerTests() {
  it.each(['end', 'close', 'error'] as const)('stops both renewal timers on socket %s before the next tick', (event) => {
    vi.useFakeTimers({ now: FIXED_NOW })
    const socket = new net.Socket(); const write = vi.spyOn(socket, 'write').mockReturnValue(true)
    const stop = renewBrokerFixture(socket)
    try {
      socket.emit(event, Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
      vi.advanceTimersByTime(3000)
      expect(write.mock.calls).toEqual([['progress 1 3 1\n']])
      expect(vi.getTimerCount()).toBe(0)
    } finally { stop(); socket.destroy() }
  })
}


