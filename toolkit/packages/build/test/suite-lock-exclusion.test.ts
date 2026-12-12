import childProcess from 'node:child_process'
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { suiteLockEnv } from './helpers/suite-lock-env.js'

// Mutual exclusion of the suite lock: one holder at a time, even when an acquirer is suspended
// between creating holder.json and writing it, and even on Windows where a PID alone proves nothing.
// Every test runs in-process against a private temporary root with an injected clock, platform and
// host adapter; process launchers are replaced for the whole file, so no variant of the lock code,
// mutated or not, can reach a live queue or start a process.
const lock = await import(new URL('../../../../plugin/bin/lib/suite-lock.mjs', import.meta.url).href)
const publication = await import(new URL('../../../../plugin/bin/lib/host/suite-lock-publication.mjs', import.meta.url).href)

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

afterEach(() => {
  for (const lease of leases.splice(0)) lock.releaseSuiteLock(lease)
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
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
    const lease = await acquire(root, { ...options, waitS: 60 })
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
// `sleeps` counts the timers the acquisition scheduled; `clock: ['Date']` also moves Date.now with them.
async function onFakeTimers<T>(start: () => Promise<T>, clock: 'Date'[] = []) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', ...clock] })
  const scheduled = vi.spyOn(globalThis, 'setTimeout')
  try {
    const pending = start()
    pending.catch(() => undefined)
    await vi.runAllTimersAsync()
    return { result: await pending, sleeps: scheduled.mock.calls.length }
  } finally {
    scheduled.mockRestore()
    vi.useRealTimers()
  }
}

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
async function withFsStub<T>(name: 'openSync' | 'closeSync', stub: (real: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown, run: () => Promise<T>) {
  const real = fs[name] as (...args: unknown[]) => unknown
  Object.defineProperty(fs, name, { configurable: true, writable: true, value: stub(real) })
  syncBuiltinESMExports()
  try { return await run() } finally {
    Object.defineProperty(fs, name, { configurable: true, writable: true, value: real })
    syncBuiltinESMExports()
  }
}

const failure = (code: string) => Object.assign(new Error(`test: ${code}`), { code })

describe('a failed publication leaves nothing behind', () => {
  it('a write failure removes its own holder file and lock.d at once', async () => {
    const root = tempRoot('write-fails')
    const error = diskFull()
    await expect(acquire(root, { waitS: 60, afterHolderOpen: () => { throw error } })).rejects.toBe(error)
    expect(existsSync(join(root, 'lock.d'))).toBe(false)
  })

  it('a holder that cannot be serialised never creates the holder file', () => {
    const lockDir = join(tempRoot('unserialisable'), 'lock.d')
    mkdirSync(lockDir)
    expect(() => publication.publishHolderFile(lockDir, { leaseId: 'big', size: 1n })).toThrow(TypeError)
    expect(readdirSync(lockDir)).toEqual([])
  })

  // EACCES is retried as transient for a few seconds; Date is faked so that window elapses without real time.
  it('an exclusive open refused with EACCES removes the acquirer\'s own empty lock.d', async () => {
    const root = tempRoot('open-denied')
    const refuse = (real: (...args: unknown[]) => unknown) => (...args: unknown[]) =>
      String(args[0]).startsWith(join(root, 'lock.d')) ? (() => { throw failure('EACCES') })() : real(...args)
    const start = () => acquire(root, { waitS: 60 })
    await expect(withFsStub('openSync', refuse, () => onFakeTimers(start, ['Date']))).rejects.toMatchObject({ code: 'EACCES' })
    expect(existsSync(join(root, 'lock.d'))).toBe(false)
  })

  it('a failed close keeps the publication pending, so the acquirer adopts it', async () => {
    const root = tempRoot('close-fails')
    let armed = false
    const failOnce = (real: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
      if (!armed) return real(...args)
      armed = false
      real(...args)
      throw failure('EIO')
    }
    const start = () => acquire(root, { waitS: 0.2, staleS: 0.2, pollMs: 1, afterHolderOpen: () => { armed = true } })
    const { result: lease } = await withFsStub('closeSync', failOnce, () => onFakeTimers(start))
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
