import childProcess from 'node:child_process'
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { suiteLockEnv } from './helpers/suite-lock-env.js'

// Mutual exclusion of the suite lock: one holder at a time, even when an acquirer is suspended
// between creating holder.json and writing it, and even on Windows where a PID alone proves nothing.
// Every test runs in-process against a private temporary root with an injected clock, platform and
// host adapter; process launchers are replaced for the whole file, so no variant of the lock code,
// mutated or not, can reach a live queue or start a process.
const lock = await import(new URL('../../../../plugin/bin/lib/suite-lock.mjs', import.meta.url).href)
const publication = await import(new URL('../../../../plugin/bin/lib/host/suite-lock-publication.mjs', import.meta.url).href)
const lockSection = await import(new URL('../../../../plugin/bin/lib/host/suite-lock-section.mjs', import.meta.url).href)

type Options = Record<string, unknown>
type Row = { pid: number, startTime?: number }

const LAUNCHERS = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'] as const
const originals = new Map<string, unknown>()
const roots: string[] = []
const leases: unknown[] = []

beforeAll(() => {
  for (const name of LAUNCHERS) {
    originals.set(name, childProcess[name])
    Object.defineProperty(childProcess, name, { configurable: true, writable: true, value: () => { throw new Error(`process launch forbidden in this file: ${name}`) } })
  }
  syncBuiltinESMExports()
})

afterAll(() => {
  for (const [name, value] of originals) Object.defineProperty(childProcess, name, { configurable: true, writable: true, value })
  syncBuiltinESMExports()
})

// The lock reads Date and measures waits and holds on performance.now: every case starts with both faked (timers stay
// real unless onFakeTimers fakes them). Date starts at the real instant, as onFakeTimers' own clock does without `at`,
// because the lock compares it with the kernel's mtimes of the files the case writes.
const useMonotonicClock = () => vi.useFakeTimers({ toFake: ['Date', 'performance'] })
beforeEach(useMonotonicClock)
afterEach(() => {
  for (const lease of leases.splice(0)) lock.releaseSuiteLock(lease)
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  vi.useRealTimers()
})

function tempRoot(tag: string): string {
  const root = mkdtempSync(join(tmpdir(), `wt-suite-lock-excl-${tag}-`))
  roots.push(root)
  return root
}

function fakeHost(rows: Row[] | null) {
  const calls = { count: 0 }
  const readProcessSnapshot = () => {
    calls.count += 1
    return rows === null ? { supported: false, reason: 'test: snapshot unavailable' } : { supported: true, processes: rows }
  }
  return { calls, adapter: { readProcessSnapshot } }
}

// Options shared by every acquisition: private root and environment, no resource sampler thread.
function acquireOptions(root: string, extra: Options = {}): Options {
  return { root, env: suiteLockEnv(root), resourceSampler: () => ({ stop: () => undefined }), ...extra }
}

async function acquire(root: string, extra: Options = {}) {
  const lease = await lock.acquireSuiteLock(acquireOptions(root, extra))
  leases.push(lease)
  return lease
}

const holderFile = (root: string) => join(root, 'lock.d', 'holder.json')
const START = Date.parse('2026-06-01T10:00:00.000Z')

function placeHolder(root: string, holder: Options): string {
  mkdirSync(join(root, 'lock.d'))
  const text = `${JSON.stringify(holder, null, 2)}\n`
  writeFileSync(holderFile(root), text)
  return text
}

const liveHolder = (leaseId: string) => ({ pid: process.pid, argv: ['live-holder'], startedAt: new Date(START).toISOString(), leaseId })
const sameNamespace = { pidNamespace: 'test-namespace', insideSandbox: false }

// A lock view as readSuiteLock returns it, aged by `ageMs`.
const heldLock = (holder: Options, ageMs: number) => ({ held: true, root: '/unused', lockDir: '/unused/lock.d', holder, ageMs })

function windowsOptions(rows: Row[] | null, extra: Options = {}) {
  const host = fakeHost(rows)
  return { host, options: { platform: 'win32', staleS: 10, hostAdapter: host.adapter, now: () => START, ...sameNamespace, ...extra } }
}

describe('suite lock publication cannot grant twice', () => {
  // POSIX only: Windows refuses to remove a directory holding an open file, so the reclaim that
  // empties lock.d under a suspended writer cannot happen there.
  it.skipIf(process.platform === 'win32')('a holder written after its lock.d was reclaimed is not a grant', async () => {
    const root = tempRoot('suspended')
    let reclaimed = false
    const afterHolderOpen = () => {
      if (reclaimed) return
      reclaimed = true
      const later = statSync(join(root, 'lock.d')).mtimeMs + 61_000
      expect(lock.operatorReleaseSuiteLock({ root, now: () => later }).released).toBe(true)
    }
    const first = await acquire(root, { waitS: 60, pollMs: 1, afterHolderOpen })
    expect(reclaimed).toBe(true)
    await expect(acquire(root, { waitS: 0 })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    expect(lock.readSuiteLock({ root }).holder?.leaseId).toBe(first.holder.leaseId)
  })
})

describe('Windows stale-holder judgement proves process identity, never age alone', () => {
  it('keeps a live holder older than staleS whose process started before it published', () => {
    const { host, options } = windowsOptions([{ pid: process.pid, startTime: START - 2000 }])
    expect(lock.holderIsStale(heldLock(liveHolder('older-than-stale'), 11_000), options)).toBe(false)
    expect(host.calls.count).toBe(1)
  })

  it('a waiter with staleS 0 leaves a live Windows holder in place', async () => {
    const root = tempRoot('win-live')
    const text = placeHolder(root, liveHolder('win-live'))
    const { options } = windowsOptions([{ pid: process.pid, startTime: START - 2000 }], { staleS: 0, now: undefined })
    await expect(acquire(root, { ...options, waitS: 0 })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    expect(readFileSync(holderFile(root), 'utf8')).toBe(text)
  })
})

describe('Windows identity probe: what counts as proof', () => {
  it('reclaims when the PID now names a process created after the holder published', () => {
    const { options } = windowsOptions([{ pid: process.pid, startTime: START + 5001 }])
    expect(lock.holderIsStale(heldLock(liveHolder('reused-pid'), 11_000), options)).toBe(true)
  })

  it('keeps the holder when the process start is within the clock tolerance', () => {
    const { options } = windowsOptions([{ pid: process.pid, startTime: START + 5000 }])
    expect(lock.holderIsStale(heldLock(liveHolder('within-tolerance'), 11_000), options)).toBe(false)
  })

  it('a waiter reclaims a Windows holder whose PID was reused, then takes the lock', async () => {
    const root = tempRoot('win-reused')
    placeHolder(root, liveHolder('win-reused'))
    const { options } = windowsOptions([{ pid: process.pid, startTime: START + 60_000 }], { staleS: 0, now: undefined })
    const { result: lease } = await onFakeTimers(() => acquire(root, { ...options, waitS: 60 }))
    expect(lock.readSuiteLock({ root }).holder?.leaseId).toBe(lease.holder.leaseId)
  })

})

describe('Windows identity probe: unknown evidence keeps the holder, and reads are bounded', () => {
  it.each([
    ['no process table (unsupported)', null],
    ['no row for the PID', [{ pid: process.pid + 1, startTime: START + 60_000 }]],
    ['a row with no start time', [{ pid: process.pid }]],
    ['a row with an unreadable start time', [{ pid: process.pid, startTime: Number.NaN }]],
  ])('keeps the holder on %s', (_case, rows) => {
    const { host, options } = windowsOptions(rows as Row[] | null)
    expect(lock.holderIsStale(heldLock(liveHolder(`unknown-${String(_case)}`), 11_000), options)).toBe(false)
    expect(host.calls.count).toBe(1)
  })

  it('never reads the process table before staleS', () => {
    const { host, options } = windowsOptions([{ pid: process.pid, startTime: START + 60_000 }])
    expect(lock.holderIsStale(heldLock(liveHolder('young'), 9_999), options)).toBe(false)
    expect(host.calls.count).toBe(0)
  })

  it('reads the process table at most once a minute per holder, measured on the injected clock', () => {
    let now = START
    const { host, options } = windowsOptions([{ pid: process.pid, startTime: START - 2000 }], { now: () => now })
    const judge = () => lock.holderIsStale(heldLock(liveHolder('cached'), 11_000), options)
    expect([judge(), (now = START + 59_999, judge())]).toEqual([false, false])
    expect(host.calls.count).toBe(1)
    now = START + 60_000
    expect(judge()).toBe(false)
    expect(host.calls.count).toBe(2)
  })
})

const diskFull = () => Object.assign(new Error('test: disk full while publishing'), { code: 'ENOSPC' })

// Replaces lock.d with another acquirer's published holder, then fails this publication.
function replaceThenFail(root: string, replacement: string, error: Error) {
  return () => {
    rmSync(join(root, 'lock.d'), { recursive: true, force: true })
    mkdirSync(join(root, 'lock.d'))
    writeFileSync(holderFile(root), replacement)
    throw error
  }
}

describe('a failed publication never deletes a replacement holder', () => {
  const replacement = `${JSON.stringify(liveHolder('replacement'), null, 2)}\n`
  async function failPublication(seam: string) {
    const root = tempRoot('publish-error')
    const error = diskFull()
    await expect(acquire(root, { waitS: 60, [seam]: replaceThenFail(root, replacement, error) })).rejects.toBe(error)
    expect(readFileSync(holderFile(root), 'utf8')).toBe(replacement)
  }

  it('before the holder file is created', () => failPublication('beforePublish'))

  // POSIX only: Windows refuses to remove lock.d while holder.json is open.
  it.skipIf(process.platform === 'win32')('between creating and writing the holder file', () => failPublication('afterHolderOpen'))
})

// Moves lock.d aside the way a reclaimer does mid-write; `extra` runs right after.
function moveAsideOnce(root: string, extra: () => void = () => undefined) {
  let moved = false
  return () => {
    if (moved) return
    moved = true
    renameSync(join(root, 'lock.d'), join(root, 'lock.d.reclaimed-test'))
    extra()
  }
}

const asides = (root: string) => readdirSync(root).filter((name) => name.startsWith('lock.d.reclaimed-'))

// POSIX only: Windows refuses to rename lock.d while holder.json is open.
// Runs an acquisition on fake timers: a poll interval elapses only when the test advances it, never in real time.
// `sleeps` counts the timers the acquisition scheduled; Date.now and performance.now move with them, from `at` when given.
async function onFakeTimers<T>(start: () => Promise<T>, at?: number) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'], ...(at === undefined ? {} : { now: at }) })
  const scheduled = vi.spyOn(globalThis, 'setTimeout')
  try {
    const pending = start()
    pending.catch(() => undefined)
    await vi.runAllTimersAsync()
    return { result: await pending, sleeps: scheduled.mock.calls.length }
  } finally {
    scheduled.mockRestore()
    useMonotonicClock()
  }
}

describe('the fake clock of onFakeTimers', () => {
  // A faked Date with no start time keeps Vitest's own start (the current time): an epoch-0 start would put every age
  // bound out of reach. So the helper passes `now` only when a start is given, and never invents one.
  it('passes no start time when none is given, and exactly the given one otherwise', async () => {
    const install = vi.spyOn(vi, 'useFakeTimers')
    try {
      await onFakeTimers(async () => undefined)
      await onFakeTimers(async () => undefined, 1_767_225_600_000)
      expect(install.mock.calls.map(([options]) => options)).toEqual([
        { toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] }, { toFake: ['Date', 'performance'] },
        { toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'], now: 1_767_225_600_000 }, { toFake: ['Date', 'performance'] },
      ])
    } finally { install.mockRestore() }
  })
})

describe.skipIf(process.platform === 'win32')('a publication whose lock.d was moved aside mid-write', () => {
  it('is adopted once recovery puts that lock.d back', async () => {
    const root = tempRoot('adopt')
    const { result: lease, sleeps } = await onFakeTimers(() => acquire(root, { waitS: 0.2, staleS: 0.2, pollMs: 1, afterHolderOpen: moveAsideOnce(root) }))
    expect(sleeps, "the adoption needs no poll sleep").toBe(0)
    expect(lock.readSuiteLock({ root }).holder?.leaseId).toBe(lease.holder.leaseId)
    expect(asides(root)).toEqual([])
  })

  it('is removed when the acquisition is aborted before adopting it', async () => {
    const root = tempRoot('abort-pending')
    const controller = new AbortController()
    const afterHolderOpen = moveAsideOnce(root, () => controller.abort())
    await expect(onFakeTimers(() => acquire(root, { waitS: 60, signal: controller.signal, afterHolderOpen }))).rejects.toMatchObject({ code: 'ABORT_ERR' })
    expect(existsSync(join(root, 'lock.d'))).toBe(false)
    const { result: next, sleeps } = await onFakeTimers(() => acquire(root, { waitS: 0.2, staleS: 0.2, pollMs: 1 }))
    expect(sleeps, "the next acquisition needs no poll sleep").toBe(0)
    expect(lock.readSuiteLock({ root }).holder?.leaseId).toBe(next.holder.leaseId)
  })
})

// Replaces one node:fs function for the duration of `run`; ESM importers see it through syncBuiltinESMExports.
async function withFsStub<T>(name: 'openSync' | 'closeSync' | 'lstatSync' | 'mkdirSync' | 'writeFileSync', stub: (real: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown, run: () => Promise<T>) {
  const real = fs[name] as (...args: unknown[]) => unknown
  Object.defineProperty(fs, name, { configurable: true, writable: true, value: stub(real) })
  syncBuiltinESMExports()
  try { return await run() } finally {
    Object.defineProperty(fs, name, { configurable: true, writable: true, value: real })
    syncBuiltinESMExports()
  }
}

const failure = (code: string) => Object.assign(new Error(`test: ${code}`), { code })

// Fails the next closeSync once armed (the descriptor is still closed), then runs `then`.
function closeFailsOnce(then: () => void = () => undefined) {
  let armed = false
  const stub = (real: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
    if (!armed) return real(...args)
    armed = false
    real(...args)
    then()
    throw failure('EIO')
  }
  return { arm: () => { armed = true }, stub }
}

describe('a failed publication leaves only what the half-created bound clears', () => {
  // The emptied holder blocks the queue until the bound; a waiter's clock is injected on both sides of it.
  it('a write failure leaves its emptied holder file until the half-created bound', async () => {
    const root = tempRoot('write-fails')
    const error = diskFull()
    await expect(acquire(root, { waitS: 60, afterHolderOpen: () => { throw error } })).rejects.toBe(error)
    expect(holderText(root), 'the failed write leaves only an empty holder file').toBe('')
    const created = statSync(join(root, 'lock.d')).mtimeMs
    // waitS 0 judges once, at 59 999 ms; waitS 1 lets the waiter take the lock right after its reclaim.
    const waiter = (waitS: number, at: number) => onFakeTimers(() => acquire(root, { waitS }), at)
    await expect(waiter(0, Math.floor(created) + 59_999)).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    expect(holderText(root), 'nothing reclaims it before the bound').toBe('')
    const { result: lease, sleeps } = await waiter(1, Math.ceil(created) + 60_000)
    expect(sleeps, 'reclaimed at the bound, with no wait').toBe(0)
    expect(lock.readSuiteLock({ root }).holder?.leaseId).toBe(lease.holder.leaseId)
  })

  it('a holder that cannot be serialised never opens the holder file', async () => {
    const lockDir = join(tempRoot('unserialisable'), 'lock.d')
    mkdirSync(lockDir)
    let opened = 0
    const count = (real: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
      if (String(args[0]).startsWith(lockDir)) opened += 1
      return real(...args)
    }
    await withFsStub('openSync', count, async () => {
      expect(() => publication.publishHolderFile(lockDir, { leaseId: 'big', size: 1n })).toThrow(TypeError)
    })
    expect(opened, 'serialisation fails before the exclusive open').toBe(0)
    expect(readdirSync(lockDir)).toEqual([])
  })

  // EACCES is retried as transient for a few seconds; Date is faked so that window elapses without real time.
  it('an exclusive open refused with EACCES removes the acquirer\'s own empty lock.d', async () => {
    const root = tempRoot('open-denied')
    const refuse = (real: (...args: unknown[]) => unknown) => (...args: unknown[]) =>
      String(args[0]).startsWith(join(root, 'lock.d')) ? (() => { throw failure('EACCES') })() : real(...args)
    const start = () => acquire(root, { waitS: 60 })
    await expect(withFsStub('openSync', refuse, () => onFakeTimers(start))).rejects.toMatchObject({ code: 'EACCES' })
    expect(existsSync(join(root, 'lock.d'))).toBe(false)
  })
})

// The truncate on the failure path: the write is the real one, then fails, so the whole holder is on disk first.
describe('a write that fails after writing leaves only an empty holder', () => {
  it('a write that fails after writing the whole holder leaves the file emptied, not removed', async () => {
    const root = tempRoot('write-then-fail')
    const error = diskFull()
    let armed = false
    let written = ''
    const writeThenFail = (real: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
      if (!armed || typeof args[0] !== 'number') return real(...args)
      armed = false
      real(...args)
      written = readFileSync(holderFile(root), 'utf8')
      throw error
    }
    const start = () => acquire(root, { waitS: 60, afterHolderOpen: () => { armed = true } })
    await expect(withFsStub('writeFileSync', writeThenFail, start)).rejects.toBe(error)
    expect(JSON.parse(written).pid, 'the whole holder reached the file before the failure').toBe(process.pid)
    expect(holderText(root), 'the failure path empties its own file and leaves it in place').toBe('')
    await expect(acquire(root, { waitS: 0 })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
  })
})

describe('a failed close is not a grant', () => {
  it('keeps the publication pending, so the acquirer adopts it on a later poll', async () => {
    const root = tempRoot('close-fails')
    const events: string[] = []
    const close = closeFailsOnce(() => events.push('close failed'))
    const start = () => acquire(root, { waitS: 0.2, staleS: 0.2, pollMs: 1, afterHolderOpen: close.arm,
      onQueuePlace: () => events.push('poll'), afterPublish: () => events.push('grant') })
    const { result: lease } = await withFsStub('closeSync', close.stub, () => onFakeTimers(start))
    expect(events.slice(events.indexOf('close failed'), events.indexOf('grant') + 1), 'a poll runs between the failed close and the grant')
      .toEqual(['close failed', 'poll', 'grant'])
    expect(lock.readSuiteLock({ root }).holder?.leaseId).toBe(lease.holder.leaseId)
  })
})

describe.skipIf(process.platform === 'win32')('the read-back tells two publications of one lease apart', () => {
  // The requeue path reuses its leaseId, so only startedAt distinguishes an earlier publication.
  it('a canonical holder with the same leaseId but another startedAt is not this grant', () => {
    const root = tempRoot('requeued')
    const lockDir = join(root, 'lock.d')
    mkdirSync(lockDir)
    const holder = liveHolder('requeued')
    const earlier = { ...holder, startedAt: new Date(START - 1000).toISOString() }
    const replaceWithEarlier = () => { renameSync(lockDir, join(root, 'lock.d.reclaimed-test')); placeHolder(root, earlier) }
    expect(publication.publishHolderFile(lockDir, holder, { afterHolderOpen: replaceWithEarlier })).toBe('unconfirmed')
  })
})

describe.skipIf(process.platform === 'win32')('abandoning a pending publication retries a busy lock section', () => {
  it('removes the publication once the section frees up', async () => {
    const root = tempRoot('abandon-busy')
    const section = join(root, 'reclaim.d')
    const controller = new AbortController()
    const afterHolderOpen = moveAsideOnce(root, () => { controller.abort(); mkdirSync(section) })
    let pauses = 0
    const sectionPause = () => { pauses += 1; rmSync(section, { recursive: true, force: true }) }
    await expect(onFakeTimers(() => acquire(root, { waitS: 60, signal: controller.signal, afterHolderOpen, sectionPause })))
      .rejects.toMatchObject({ code: 'ABORT_ERR' })
    expect(pauses, 'the section was busy at least once').toBeGreaterThan(0)
    expect(existsSync(join(root, 'lock.d'))).toBe(false)
    expect(asides(root)).toEqual([])
  })
})

// A reclaimer moves lock.d only while it holds the lock section (as removeJudgedInstance does), then another
// acquirer publishes there. Returns the section's answer: RECLAIM_BUSY while someone else holds it.
function reclaimAndRepublish(root: string, replacement: string) {
  return lockSection.claimSuiteSection(root, () => {
    renameSync(join(root, 'lock.d'), join(root, 'lock.d.reclaimed-test'))
    mkdirSync(join(root, 'lock.d'))
    writeFileSync(holderFile(root), replacement)
    return true
  })
}

const holderText = (root: string) => existsSync(holderFile(root)) ? readFileSync(holderFile(root), 'utf8') : null

// Runs `inject` once, right after the failed publisher's last close of its holder descriptor (armed by the
// failing write): every step of the failure path that could act by path comes after that close or not at all.
function afterFailedClose(inject: () => void) {
  const state = { armed: false, ran: false }
  const stub = (real: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
    const result = real(...args)
    if (state.armed) { state.armed = false; state.ran = true; inject() }
    return result
  }
  return { state, stub }
}

// The real reclaim of the emptied holder once the section has expired, then a real publication in its place.
function expiredSectionReclaim(root: string) {
  const lockDir = join(root, 'lock.d')
  rmSync(join(root, 'reclaim.d'), { recursive: true, force: true })
  utimesSync(lockDir, (START - 61_000) / 1000, (START - 61_000) / 1000)
  expect(lock.operatorReleaseSuiteLock({ root, now: () => START }).released, 'the emptied holder is reclaimed').toBe(true)
  mkdirSync(lockDir)
  expect(publication.publishHolderFile(lockDir, liveHolder('replacement'))).toBe(true)
}

// POSIX only: Windows refuses to rename lock.d while holder.json is open.
describe.skipIf(process.platform === 'win32')('a failed publication acts on its holder only through its own descriptor', () => {
  const replacement = `${JSON.stringify(liveHolder('replacement'), null, 2)}\n`

  it('a reclaimer that takes the section while the failed publisher finishes keeps its holder', async () => {
    const root = tempRoot('discard-race')
    const error = diskFull()
    let reclaim: unknown
    const hook = afterFailedClose(() => { reclaim = reclaimAndRepublish(root, replacement) })
    const start = () => acquire(root, { waitS: 60, afterHolderOpen: () => { hook.state.armed = true; throw error } })
    await expect(withFsStub('closeSync', hook.stub, start)).rejects.toBe(error)
    expect(reclaim, 'the failure path never holds the lock section').toBe(true)
    expect(holderText(root), 'a holder published meanwhile survives').toBe(replacement)
  })

  it('a reclaim after the section expired cannot delete a holder published meanwhile', async () => {
    const root = tempRoot('discard-expired')
    const error = diskFull()
    const hook = afterFailedClose(() => expiredSectionReclaim(root))
    const start = () => acquire(root, { waitS: 60, afterHolderOpen: () => { hook.state.armed = true; throw error } })
    await expect(withFsStub('closeSync', hook.stub, start)).rejects.toBe(error)
    expect(hook.state.ran, 'the reclaim ran inside the failure path').toBe(true)
    expect(lock.readSuiteLock({ root }).holder?.leaseId, 'the replacement holder and its lock.d survive').toBe('replacement')
    await expect(acquire(root, { waitS: 0 })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
  })

  it('a failed write never claims the lock section', async () => {
    const root = tempRoot('discard-no-section')
    const error = diskFull()
    let claims = 0
    const count = (real: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
      if (String(args[0]) === join(root, 'reclaim.d')) claims += 1
      return real(...args)
    }
    const start = () => acquire(root, { waitS: 60, afterHolderOpen: () => { throw error } })
    await expect(withFsStub('mkdirSync', count, start)).rejects.toBe(error)
    expect(claims, 'the failure path takes no section').toBe(0)
    expect(holderText(root), 'only the empty file is left, for the half-created bound to clear').toBe('')
  })
})

// A canonical pending publication (its close failed) whose acquisition is aborted before the next poll.
// `sectionNow` and `sectionPause` keep the bounded retry on a fake clock; each pause records itself.
function abortedPendingPublication(root: string, onAbort: () => void = () => undefined) {
  const controller = new AbortController()
  const close = closeFailsOnce(() => { controller.abort(); onAbort() })
  const clock = { now: 0, pauses: 0, notices: [] as string[] }
  const options = { waitS: 60, signal: controller.signal, afterHolderOpen: close.arm, onWait: (line: string) => clock.notices.push(line),
    sectionNow: () => clock.now, sectionPause: (ms: number) => { clock.pauses += 1; clock.now += ms } }
  const run = (extra: Options = {}) => withFsStub('closeSync', close.stub, () => onFakeTimers(() => acquire(root, { ...options, ...extra })))
  return { clock, run }
}

// The injected rename may only move entries inside the case's private root; any other path is refused, never renamed.
function insideRoot(root: string, path: string): string {
  const rest = relative(root, path)
  if (rest === '' || rest === '..' || rest.startsWith(`..${sep}`) || isAbsolute(rest)) throw new Error(`rename outside the private root refused: ${path}`)
  return join(root, rest)
}

describe('the private-root rename guard', () => {
  it('maps a path under the root to itself and refuses the root, a parent and an outside path', () => {
    const root = tempRoot('inside-root')
    expect(insideRoot(root, join(root, 'lock.d'))).toBe(join(root, 'lock.d'))
    expect(insideRoot(root, join(root, 'a', 'b'))).toBe(join(root, 'a', 'b'))
    expect(insideRoot(root, join(root, '..inside'))).toBe(join(root, '..inside'))
    for (const outside of [root, join(root, '..'), join(root, '..', 'other'), join(tmpdir(), 'elsewhere')]) {
      expect(() => insideRoot(root, outside)).toThrow('rename outside the private root refused')
    }
  })
})

describe.skipIf(process.platform === 'win32')('abandoning a canonical pending publication retries until it is removed', () => {
  it('retries while the lock section is busy', async () => {
    const root = tempRoot('abandon-section-busy')
    const pending = abortedPendingPublication(root, () => mkdirSync(join(root, 'reclaim.d')))
    const sectionPause = (ms: number) => { pending.clock.pauses += 1; pending.clock.now += ms; rmSync(join(root, 'reclaim.d'), { recursive: true, force: true }) }
    await expect(pending.run({ sectionPause })).rejects.toMatchObject({ code: 'ABORT_ERR' })
    expect(pending.clock.pauses, 'the section was busy at least once').toBeGreaterThan(0)
    expect(existsSync(join(root, 'lock.d'))).toBe(false)
  })

  it('retries when moving the lock directory aside stays busy', async () => {
    const root = tempRoot('abandon-rename-busy')
    let refusals = 4
    const reclaimRename = (from: string, to: string) => { if (refusals-- > 0) throw failure('EBUSY'); renameSync(insideRoot(root, from), insideRoot(root, to)) }
    // The rename retry's own short pause is stubbed, so the test never sleeps.
    const wait = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out')
    const pending = abortedPendingPublication(root)
    let waits = 0
    try {
      await expect(pending.run({ reclaimRename })).rejects.toMatchObject({ code: 'ABORT_ERR' })
    } finally { waits = wait.mock.calls.length; wait.mockRestore() }
    expect(waits, 'the busy rename paused between attempts').toBeGreaterThan(0)
    expect(pending.clock.pauses, 'one busy removal, then a retry').toBeGreaterThan(0)
    expect(existsSync(join(root, 'lock.d'))).toBe(false)
  })
  it('names a rename that stays busy once, at the bound, not once per attempt', async () => {
    const root = tempRoot('abandon-rename-stuck')
    const reclaimRename = () => { throw failure('EBUSY') }
    const wait = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out')
    const pending = abortedPendingPublication(root)
    try {
      await expect(pending.run({ reclaimRename })).rejects.toMatchObject({ code: 'ABORT_ERR' })
    } finally { wait.mockRestore() }
    expect(pending.clock.pauses, 'the busy removal was retried').toBeGreaterThan(1)
    expect(pending.clock.notices.filter((line) => line.includes('reclamation busy')), 'no per-attempt line').toEqual([])
    expect(pending.clock.notices.filter((line) => line.includes('unconfirmed holder publication'))).toHaveLength(1)
  })
})

// Refuses creating the lock section with `code`, `times` times, once armed.
function sectionRefused(root: string, code: string, times: number) {
  const state = { armed: false, left: times }
  const stub = (real: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
    if (state.armed && state.left > 0 && String(args[0]) === join(root, 'reclaim.d')) { state.left -= 1; throw failure(code) }
    return real(...args)
  }
  return { state, stub }
}

describe.skipIf(process.platform === 'win32')('abandoning a pending publication when the lock section throws', () => {
  it('retries a transient refusal, then removes the publication', async () => {
    const root = tempRoot('abandon-transient')
    const refusal = sectionRefused(root, 'EPERM', 1)
    const pending = abortedPendingPublication(root, () => { refusal.state.armed = true })
    await expect(withFsStub('mkdirSync', refusal.stub, () => pending.run())).rejects.toMatchObject({ code: 'ABORT_ERR' })
    expect(refusal.state.left, 'the transient refusal happened').toBe(0)
    expect(existsSync(join(root, 'lock.d'))).toBe(false)
  })

  it('names the leftover when another error stops it, and keeps the acquisition\'s own outcome', async () => {
    const root = tempRoot('abandon-error')
    const refusal = sectionRefused(root, 'EINVAL', Number.POSITIVE_INFINITY)
    const pending = abortedPendingPublication(root, () => { refusal.state.armed = true })
    await expect(withFsStub('mkdirSync', refusal.stub, () => pending.run())).rejects.toMatchObject({ code: 'ABORT_ERR' })
    expect(pending.clock.notices.filter((line) => line.includes('unconfirmed holder publication'))).toHaveLength(1)
    expect(pending.clock.pauses, 'a non-transient error is never retried as busy').toBe(0)
  })
})
