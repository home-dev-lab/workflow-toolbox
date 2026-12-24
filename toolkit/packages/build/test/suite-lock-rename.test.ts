import { fixtureFs as fs, fixtureTmpdir as tmpdir } from './helpers/lot-memory-fs.js'
const { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } = fs
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { suiteLockPrivateHost } from './helpers/lot-suite-host.js'
// @ts-expect-error plugin runtime module
import type * as Lock from '../../../../plugin/bin/lib/suite-lock.mjs'
// @ts-expect-error plugin runtime module
import type * as Queue from '../../../../plugin/bin/lib/host/suite-lock-queue.mjs'
// @ts-expect-error plugin runtime module
import type * as Rotation from '../../../../plugin/bin/lib/host/suite-lock-journal-rotation.mjs'
// @ts-expect-error plugin runtime module
import type * as Identity from '../../../../plugin/bin/lib/host/suite-lock-saved-identity.mjs'

let host: ReturnType<typeof suiteLockPrivateHost>
let acquireSuiteLock: typeof Lock.acquireSuiteLock, operatorReleaseSuiteLock: typeof Lock.operatorReleaseSuiteLock
let ensureLightCounter: typeof Queue.ensureLightCounter, readLightCounter: typeof Queue.readLightCounter
let recordLightGrant: typeof Queue.recordLightGrant, setLockAside: typeof Queue.setLockAside
let claimJournalRotation: typeof Rotation.claimJournalRotation
let readSavedIdentity: typeof Identity.readSavedIdentity, savedIdentitySuffix: typeof Identity.savedIdentitySuffix
beforeEach(() => {
  host = suiteLockPrivateHost(scratch())
  Object.assign(host.files, { statSync: fs.statSync, lstatSync: fs.lstatSync, chmodSync: fs.chmodSync })
  ;({ acquireSuiteLock, operatorReleaseSuiteLock } = host.load('lib/suite-lock.mjs'))
  ;({ ensureLightCounter, readLightCounter, recordLightGrant, setLockAside } = host.load('lib/host/suite-lock-queue.mjs'))
  ;({ claimJournalRotation } = host.load('lib/host/suite-lock-journal-rotation.mjs'))
  ;({ readSavedIdentity, savedIdentitySuffix } = host.load('lib/host/suite-lock-saved-identity.mjs'))
})

const roots: string[] = []
const attempts = 4
const scratch = () => { const root = mkdtempSync(join(tmpdir(), 'wt-rename-')); roots.push(root); return root }
const denied = (code: string) => Object.assign(new Error(`rename refused: ${code}`), { code })
const refusingRename = (code: string) => vi.fn(() => { throw denied(code) })
const envFor = (root: string) => ({ HOME: root, WT_SUITE_LOCK_PROJECT: 'fixture', WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: '' })

function lockFixture(name = 'lock.d') {
  const root = scratch()
  const directory = join(root, name)
  mkdirSync(directory)
  const holder = JSON.stringify({ pid: 2147483647, leaseId: 'abandoned', startedAt: new Date(0).toISOString() })
  writeFileSync(join(directory, 'holder.json'), holder)
  return { root, directory, holder, inode: statSync(directory).ino }
}

function expectIntact(fixture: ReturnType<typeof lockFixture>) {
  expect(statSync(fixture.directory).ino, 'the original directory remains').toBe(fixture.inode)
  expect(readFileSync(join(fixture.directory, 'holder.json'), 'utf8')).toBe(fixture.holder)
  expect(readdirSync(fixture.root).filter((name) => name.includes('.reclaimed-'))).toEqual([])
}

afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it.each(['EPERM', 'EACCES', 'EBUSY'])('retries a transient %s reclamation rename', (code) => {
  const fixture = lockFixture()
  const rename = vi.fn(renameSync).mockImplementationOnce(() => { throw denied(code) })
  const aside = setLockAside(fixture.directory, { rename })
  expect(rename, 'the injected rename must be retried').toHaveBeenCalledTimes(2)
  expect(readFileSync(join(aside, 'holder.json'), 'utf8')).toBe(fixture.holder)
})

it.each(['EPERM', 'EACCES', 'EBUSY'])('bounds persistent %s reclamation at four attempts and preserves the lock', (code) => {
  const fixture = lockFixture()
  const rename = refusingRename(code)
  expect(setLockAside(fixture.directory, { rename })).toEqual({ busy: true, code, attempts })
  expect(rename).toHaveBeenCalledTimes(attempts)
  expectIntact(fixture)
})

it('persistent EPERM reaches the public acquisition timeout, reports busy, and never removes the lock', async () => {
  const fixture = lockFixture()
  const rename = refusingRename('EPERM')
  const notices: string[] = []
  const afterLockAside = vi.fn()
  vi.spyOn(host.globals.Atomics, 'wait').mockReturnValue('timed-out')
  vi.spyOn(host.globals, 'setTimeout').mockImplementation((callback) => {
    queueMicrotask(callback); return { cancelled: false, unref() {} }
  })
  rename.mockImplementation(() => { host.clock.value += 10; throw denied('EPERM') })
  await expect(acquireSuiteLock({ root: fixture.root, env: envFor(fixture.root), waitS: 0.05, staleS: 0,
    pollMs: 5, insideSandbox: false,
    reclaimRename: rename, afterLockAside, onWait: (line: string) => notices.push(line),
  })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
  expect(rename).toHaveBeenCalledTimes(attempts * 3)
  expect(notices.some((line) => /reclamation busy.*EPERM.*4 attempts/.test(line))).toBe(true)
  expect(afterLockAside).not.toHaveBeenCalled()
  expectIntact(fixture)
})

it('operator removal reports failure and prints the refused rename when no wait callback exists', () => {
  const fixture = lockFixture()
  const stderr = vi.spyOn(host.process.stderr, 'write').mockReturnValue(true)
  const rename = refusingRename('EPERM')
  expect(operatorReleaseSuiteLock({ root: fixture.root, force: true, reclaimRename: rename }).released).toBe(false)
  expect(rename).toHaveBeenCalledTimes(attempts)
  expect(stderr.mock.calls.some(([line]) => /reclamation busy.*EPERM.*4 attempts/.test(String(line)))).toBe(true)
  expectIntact(fixture)
})

it('journal rotation leaves a busy abandoned claim intact and returns no lease', () => {
  const fixture = lockFixture('journal-rotate.d')
  const rename = refusingRename('EPERM')
  expect(claimJournalRotation(fixture.root, { rename })).toBeNull()
  expect(rename).toHaveBeenCalledTimes(attempts)
  expectIntact(fixture)
})

it.each(['EPERM', 'EACCES', 'EBUSY'])('retries a transient %s counter publication atomically', (code) => {
  const root = scratch()
  const before = ensureLightCounter(root)
  const rename = vi.fn(renameSync).mockImplementationOnce((source, destination) => {
    expect(readLightCounter(root)).toEqual(before)
    expect(JSON.parse(readFileSync(source, 'utf8')).grants).toBe(1)
    expect(destination).toBe(join(root, 'light-grants'))
    throw denied(code)
  })
  recordLightGrant(root, { rename })
  expect(rename, 'counter publication must retry the injected rename').toHaveBeenCalledTimes(2)
  expect(readLightCounter(root)).toEqual({ ...before, grants: 1 })
})

it.each(['EPERM', 'EACCES', 'EBUSY'])('rethrows persistent %s counter publication after four attempts without changing the old file', (code) => {
  const root = scratch()
  ensureLightCounter(root)
  const before = readFileSync(join(root, 'light-grants'), 'utf8')
  const error = denied(code)
  const rename = vi.fn(() => { throw error })
  expect(() => recordLightGrant(root, { rename })).toThrow(error)
  expect(rename).toHaveBeenCalledTimes(attempts)
  expect(readFileSync(join(root, 'light-grants'), 'utf8')).toBe(before)
})

it('treats only ENOENT as gone and propagates unrelated reclamation errors without retry', () => {
  const fixture = lockFixture()
  const missing = refusingRename('ENOENT')
  expect(setLockAside(fixture.directory, { rename: missing })).toBeNull()
  expect(missing).toHaveBeenCalledTimes(1)
  const invalid = refusingRename('EINVAL')
  expect(() => setLockAside(fixture.directory, { rename: invalid })).toThrow('rename refused: EINVAL')
  expect(invalid).toHaveBeenCalledTimes(1)
  expectIntact(fixture)
})

it('pauses between every refused rename, never before the first or after the last attempt', () => {
  const fixture = lockFixture()
  const events: string[] = []
  const wait = vi.spyOn(host.globals.Atomics, 'wait').mockImplementation((_array, _index, _value, timeout) => {
    events.push(`pause ${timeout}`)
    return 'timed-out'
  })
  const rename = () => { events.push('rename'); throw denied('EPERM') }
  expect(setLockAside(fixture.directory, { rename })).toEqual({ busy: true, code: 'EPERM', attempts })
  expect(events).toEqual(['rename', 'pause 10', 'rename', 'pause 10', 'rename', 'pause 10', 'rename'])
  expect(wait).toHaveBeenCalledTimes(3)
})

it('publishes the saved identity in the same rename without writing inside the original directory', () => {
  const fixture = lockFixture()
  const holder = { pid: 4242, startTime: 123, pidNamespace: 'test-namespace' }
  writeFileSync(join(fixture.directory, 'holder.json'), JSON.stringify(holder))
  const rename = vi.fn((source: string, destination: string) => {
    expect(readdirSync(source)).toEqual(['holder.json'])
    const encoded = destination.split('.identity-')[1]
    if (encoded === undefined) throw new Error('saved destination must contain an identity')
    expect(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))).toEqual([4242, 123, 'test-namespace'])
    renameSync(source, destination)
  })
  const aside = setLockAside(fixture.directory, { rename })
  expect(readFileSync(join(aside, 'holder.json'), 'utf8')).toBe(JSON.stringify(holder))
  expect(rename).toHaveBeenCalledTimes(1)
})

it('R6-1 oversized malformed holder can be reclaimed, reported and forcibly removed', () => {
  const fixture = lockFixture()
  writeFileSync(join(fixture.directory, 'holder.json'), JSON.stringify({ pid: 'x'.repeat(200) }))
  const aside = setLockAside(fixture.directory)
  expect(typeof aside, 'oversized malformed metadata must not prevent reclamation').toBe('string')
  expect(Buffer.byteLength(aside.split(/[\\/]/).pop())).toBeLessThanOrEqual(208)
  expect(operatorReleaseSuiteLock({ root: fixture.root, insideSandbox: false }).reason).toBe('saved-barrier')
  const result = operatorReleaseSuiteLock({ root: fixture.root, force: true, insideSandbox: false })
  expect(result.released).toBe(true)
  expect(result.barriers[0].detail).toContain('removed (malformed')
  expect(readdirSync(fixture.root).filter((name) => name.startsWith('lock.d.reclaimed-'))).toEqual([])
})

it.each([
  [{ pid: 'x'.repeat(200) }, [null, null, null]],
  [{ pid: 2147483648, startTime: Infinity }, [null, null, null]],
  [{ pid: 1, startTime: Infinity, pidNamespace: 'x'.repeat(200) }, [1, null, null]],
  [{ pid: 1, startTime: 'x'.repeat(200), pidNamespace: 'x'.repeat(33) }, [1, null, null]],
  [{ pid: 1, startTime: 1, pidNamespace: 'bad/namespace' }, [1, 1, null]],
  [{ pid: 1, startTime: 1, pidNamespace: 'pid:[123]\n' }, [1, 1, null]],
  [{ pid: 2147483647, startTime: -Number.MAX_VALUE, pidNamespace: 'x'.repeat(32) }, [2147483647, -Number.MAX_VALUE, 'x'.repeat(32)]],
])('R6-1 only bounded validated identity fields are encoded: %j', (holder, tuple) => {
  const suffix = savedIdentitySuffix(holder, { processStartTime: () => 42 })
  const name = `journal-rotate.d.reclaimed-2147483647-00000000-0000-4000-8000-000000000000${suffix}`
  expect(Buffer.byteLength(name), 'saved basename must stay within 208 ASCII bytes').toBeLessThanOrEqual(208)
  expect(readSavedIdentity(name)).toEqual({ pid: tuple[0], startTime: tuple[1], pidNamespace: tuple[2] })
})

it('R6-2 rejects a trailing newline without creating a platform-invalid filename', () => {
  const name = `lock.d.reclaimed-1-00000000-0000-4000-8000-000000000000${savedIdentitySuffix({ pid: 1, startTime: 1 })}`
  expect(readSavedIdentity(name)).toMatchObject({ pid: 1, startTime: 1 })
  expect(readSavedIdentity(`${name}\n`)).toBeNull()
})
