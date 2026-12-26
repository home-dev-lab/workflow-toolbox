import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { suiteLockPrivateHost } from './helpers/suite-lock-private-host.js'
vi.mock('node:os', async (original) => ({ ...await original<typeof import('node:os')>(), tmpdir: (await import('../../../test-support/host-volume.mjs')).hostTmpdir, homedir: () => '/fixture/home' }))
vi.mock('node:fs', async (original) => {
  const { lotSevenFiles } = await import('./helpers/lot-seven-files.js')
  return lotSevenFiles(await original<typeof import('node:fs')>(), 1_700_000_000_000)
})
// @ts-expect-error plugin runtime module
import type * as Lock from '../../../../plugin/bin/lib/suite-lock.mjs'
// @ts-expect-error plugin runtime module
import type * as Queue from '../../../../plugin/bin/lib/host/suite-lock-queue.mjs'
// @ts-expect-error plugin runtime module
import type * as Restoration from '../../../../plugin/bin/lib/host/suite-lock-restoration.mjs'
// @ts-expect-error plugin runtime module
import type * as Recovery from '../../../../plugin/bin/lib/host/suite-lock-recovery.mjs'
// @ts-expect-error plugin runtime module
import type * as Reservations from '../../../../plugin/bin/lib/host/suite-lock-reservations.mjs'

let host: ReturnType<typeof suiteLockPrivateHost>
let acquireSuiteLock: typeof Lock.acquireSuiteLock, operatorReleaseSuiteLock: typeof Lock.operatorReleaseSuiteLock, releaseSuiteLock: typeof Lock.releaseSuiteLock
let putLockBack: typeof Queue.putLockBack, savedSuiteLockInFlight: typeof Queue.savedSuiteLockInFlight, setLockAside: typeof Queue.setLockAside
let recoverSavedSuiteLocks: typeof Restoration.recoverSavedSuiteLocks, restoreSavedSuiteLock: typeof Restoration.restoreSavedSuiteLock
let cleanSuiteRecoveryFiles: typeof Recovery.cleanSuiteRecoveryFiles, pollReservationLease: typeof Reservations.pollReservationLease
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'wt-restoration-host-')); roots.push(root)
  host = suiteLockPrivateHost(root)
  Object.assign(host.files, { statSync: fs.statSync, lstatSync: fs.lstatSync, chmodSync: fs.chmodSync })
  ;({ acquireSuiteLock, operatorReleaseSuiteLock, releaseSuiteLock } = host.load('lib/suite-lock.mjs'))
  ;({ putLockBack, savedSuiteLockInFlight, setLockAside } = host.load('lib/host/suite-lock-queue.mjs'))
  ;({ recoverSavedSuiteLocks, restoreSavedSuiteLock } = host.load('lib/host/suite-lock-restoration.mjs'))
  ;({ cleanSuiteRecoveryFiles } = host.load('lib/host/suite-lock-recovery.mjs'))
  ;({ pollReservationLease } = host.load('lib/host/suite-lock-reservations.mjs'))
})

const roots: string[] = []
const denied = (code: string) => Object.assign(new Error(`restore refused: ${code}`), { code })
const envFor = (root: string) => ({ HOME: root, WT_SUITE_LOCK_PROJECT: 'fixture', WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: '' })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'wt-restoration-')); roots.push(root)
  const lockDir = join(root, 'lock.d')
  mkdirSync(lockDir)
  const holder = { pid: 4242, leaseId: 'live-holder', startedAt: '2027-01-15T08:00:00.000Z' }
  writeFileSync(join(lockDir, 'holder.json'), JSON.stringify(holder))
  return { root, lockDir, holder }
}
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it('retries EBUSY while putting the saved directory back', () => {
  const { root, lockDir, holder } = fixture()
  const aside = join(root, 'saved.d'); renameSync(lockDir, aside)
  const rename = vi.fn(renameSync).mockImplementationOnce(() => { throw denied('EBUSY') })
  vi.spyOn(host.globals.Date, 'now').mockReturnValue(0)
  expect(putLockBack(aside, lockDir, { rename, maxMs: 1 })).toBe(true)
  expect(rename).toHaveBeenCalledTimes(2)
  expect(JSON.parse(readFileSync(join(lockDir, 'holder.json'), 'utf8'))).toEqual(holder)
})

function failRestoration(code: string) {
  const state = fixture()
  const notices: string[] = []
  const putBackRename = vi.fn(() => { throw denied(code) })
  const result = operatorReleaseSuiteLock({ root: state.root, force: true, onWait: (line: string) => notices.push(line),
    beforeReclaimRemoval: () => writeFileSync(join(state.lockDir, 'holder.json'), JSON.stringify({ ...state.holder, leaseId: 'published-late' })),
    putBackOptions: { rename: putBackRename, maxMs: 0 },
  })
  return { ...state, notices, putBackRename, result }
}

it.each(['EPERM', 'EBUSY', 'EINVAL'])('failed %s restoration refuses a second acquisition and remains recoverable', async (code) => {
  const state = failRestoration(code)
  expect(state.result.released).toBe(false)
  const original = readdirSync(state.root).find((name) => name.startsWith('lock.d.reclaimed-'))
  expect(original, 'failed restoration must retain the saved live holder').toBeDefined()
  const aside = join(state.root, original!)
  expect(JSON.parse(readFileSync(join(aside, 'holder.json'), 'utf8')).leaseId).toBe('published-late')
  // Even an aged reclaim section must not erase the restoration barrier.
  const section = join(state.root, 'reclaim.d')
  mkdirSync(section, { recursive: true }); utimesSync(section, new Date(0), new Date(0))
  await expect(acquireSuiteLock({ root: state.root, env: envFor(state.root), waitS: 0, pollMs: 5,
    putBackOptions: { rename: state.putBackRename, maxMs: 0 }, onWait: (line: string) => state.notices.push(line),
  })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
  expect(existsSync(aside)).toBe(true)
  // Clearing the sharing violation restores the live holder, rather than admitting a waiter.
  await expect(acquireSuiteLock({ root: state.root, env: envFor(state.root), waitS: 0, pollMs: 5,
    onWait: () => {}, insideSandbox: false,
  })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
  expect(existsSync(aside)).toBe(false)
  expect(JSON.parse(readFileSync(join(state.lockDir, 'holder.json'), 'utf8')).leaseId).toBe('published-late')
  expect(releaseSuiteLock({ root: state.root, lockDir: state.lockDir, holder: { ...state.holder, leaseId: 'published-late' } })).toBe(true)
})

it('reports failed restoration through onWait', () => {
  const state = failRestoration('EPERM')
  expect(state.notices.some((line) => /restoration busy.*EPERM.*admission blocked/.test(line)), 'the retained barrier must be visible').toBe(true)
})

it('reports thrown restoration failures on stderr when there is no onWait', () => {
  const state = fixture()
  const stderr = vi.spyOn(host.process.stderr, 'write').mockReturnValue(true)
  operatorReleaseSuiteLock({ root: state.root, force: true,
    beforeReclaimRemoval: () => writeFileSync(join(state.lockDir, 'holder.json'), JSON.stringify({ ...state.holder, leaseId: 'published-late' })),
    putBackOptions: { rename: () => { throw denied('EINVAL') }, maxMs: 0 },
  })
  expect(stderr.mock.calls.some(([line]) => /restoration busy.*EINVAL.*admission blocked/.test(String(line)))).toBe(true)
})

it('normal release restores its saved holder before freeing the admission barrier', () => {
  const state = failRestoration('EPERM')
  const lease = { root: state.root, lockDir: state.lockDir, holder: { ...state.holder, leaseId: 'published-late' } }
  expect(releaseSuiteLock(lease)).toBe(true)
  expect(readdirSync(state.root).filter((name) => name.startsWith('lock.d'))).toEqual([])
})

it('normal release reports failure when its saved holder cannot be restored', () => {
  const state = failRestoration('EPERM')
  const lease = { root: state.root, lockDir: state.lockDir, holder: { ...state.holder, leaseId: 'published-late' } }
  expect(releaseSuiteLock(lease, {}, { putBackOptions: { rename: state.putBackRename, maxMs: 0 }, onWait: () => {} })).toBe(false)
  expect(readdirSync(state.root).some((name) => name.startsWith('lock.d.reclaimed-'))).toBe(true)
})

it('residual cleanup retains a live saved holder even when its reclaimer is dead', () => {
  const state = fixture()
  const aside = join(state.root, 'lock.d.reclaimed-2147483647-saved')
  renameSync(state.lockDir, aside); utimesSync(aside, new Date(0), new Date(0))
  cleanSuiteRecoveryFiles(state.root, 'lock.d.reclaimed-')
  expect(existsSync(aside), 'cleanup must judge the saved holder, not just the dead reclaimer').toBe(true)
})

it('removes a saved holder proven gone before admitting a new lease', async () => {
  const state = fixture()
  writeFileSync(join(state.lockDir, 'holder.json'), JSON.stringify({ ...state.holder, pid: 2147483647 }))
  const aside = setLockAside(state.lockDir)
  const lease = await acquireSuiteLock({ root: state.root, env: envFor(state.root), waitS: 0, insideSandbox: false })
  expect(existsSync(aside)).toBe(false)
  expect(releaseSuiteLock(lease)).toBe(true)
})

it('ticket-cleanup rollback failure also keeps the saved holder behind an admission barrier', async () => {
  const state = fixture()
  writeFileSync(join(state.root, 'queue.d'), 'not a directory')
  const rename = () => { throw denied('EBUSY') }
  expect(operatorReleaseSuiteLock({ root: state.root, force: true, putBackOptions: { rename, maxMs: 0 }, onWait: () => {} }).released).toBe(false)
  rmSync(join(state.root, 'queue.d'))
  await expect(acquireSuiteLock({ root: state.root, env: envFor(state.root), waitS: 0,
    putBackOptions: { rename, maxMs: 0 }, onWait: () => {},
  })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
  expect(readdirSync(state.root).some((name) => name.startsWith('lock.d.reclaimed-'))).toBe(true)
})

it.each(['main', 'static'])('reservation admission honors a saved %s holder before starting a watchdog', (domain) => {
  const state = fixture()
  const root = domain === 'main' ? state.root : join(state.root, 'static-lane')
  mkdirSync(root, { recursive: true })
  const aside = join(root, 'lock.d.reclaimed-2147483647-saved')
  renameSync(state.lockDir, aside)
  const readMachine = vi.fn(() => { throw new Error('saved-holder barrier must precede machine admission') })
  expect(pollReservationLease({ root: state.root, ticket: 1, record: {} }, {}, { readMachine })).toBeNull()
  expect(readMachine).not.toHaveBeenCalled()
  expect(existsSync(aside)).toBe(true)
})

it.each(['unexpected character', 'second identity', 'legacy prefix', 'noncanonical tuple'])('R6-2 automatic recovery retains a noncanonical %s record despite its dead PID', (variant) => {
  const state = fixture()
  writeFileSync(join(state.lockDir, 'holder.json'), JSON.stringify({ pid: 2147483647 }))
  const published = setLockAside(state.lockDir)
  const [prefix, encoded] = published.split('.identity-')
  if (prefix === undefined || encoded === undefined) throw new Error('published name must contain identity')
  const alternatives: Record<string, string> = {
    'unexpected character': `${prefix}.identity-!${encoded}`,
    'second identity': `${published}.identity-${encoded}`,
    'legacy prefix': join(state.root, `lock.d.reclaimed-2147483647-saved.identity-${encoded}`),
    'noncanonical tuple': `${prefix}.identity-${Buffer.from(Buffer.from(encoded, 'base64url').toString('utf8').replace('[', '[ ')).toString('base64url')}`,
  }
  const aside = alternatives[variant]
  if (aside === undefined) throw new Error('noncanonical variant must exist')
  renameSync(published, aside)
  writeFileSync(join(aside, 'holder.json'), JSON.stringify(state.holder))
  const rename = vi.fn(() => { throw denied('EPERM') })
  expect(recoverSavedSuiteLocks(state.root, { insideSandbox: false, putBackOptions: { rename, maxMs: 0 }, onWait: () => {} }), 'noncanonical identity must not authorize automatic deletion').toBe(false)
  expect(existsSync(aside)).toBe(true)
  expect(rename).toHaveBeenCalledTimes(1)
})

it.each([{}, { pid: 'x' }, { pid: -1 }])('a saved holder with invalid PID %j is not positive death evidence', async (holder) => {
  const state = fixture()
  const aside = join(state.root, 'lock.d.reclaimed-2147483647-saved')
  writeFileSync(join(state.lockDir, 'holder.json'), JSON.stringify(holder))
  renameSync(state.lockDir, aside)
  await expect(acquireSuiteLock({ root: state.root, env: envFor(state.root), waitS: 0, insideSandbox: false,
    putBackOptions: { rename: () => { throw denied('EPERM') }, maxMs: 0 }, onWait: () => {},
  })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
  expect(existsSync(aside)).toBe(true)
})

it.each([{}, { pid: 'x' }, { pid: -1 }])('residual cleanup retains invalid saved holder %j', (holder) => {
  const state = fixture()
  const aside = join(state.root, 'lock.d.reclaimed-2147483647-saved')
  writeFileSync(join(state.lockDir, 'holder.json'), JSON.stringify(holder))
  renameSync(state.lockDir, aside); utimesSync(aside, new Date(0), new Date(0))
  cleanSuiteRecoveryFiles(state.root, 'lock.d.reclaimed-', { insideSandbox: false })
  expect(existsSync(aside), 'invalid metadata must retain the residual barrier').toBe(true)
  expect(JSON.parse(readFileSync(join(aside, 'holder.json'), 'utf8'))).toEqual(holder)
})

it('residual cleanup still removes a saved holder with a valid dead PID', () => {
  const state = fixture()
  writeFileSync(join(state.lockDir, 'holder.json'), JSON.stringify({ pid: 2147483647 }))
  const published = setLockAside(state.lockDir)
  const aside = join(state.root, `lock.d.reclaimed-2147483647-00000000-0000-4000-8000-000000000000.identity-${published.split('.identity-')[1]}`)
  renameSync(published, aside); utimesSync(aside, new Date(0), new Date(0))
  cleanSuiteRecoveryFiles(state.root, 'lock.d.reclaimed-', { insideSandbox: false })
  expect(existsSync(aside)).toBe(false)
})

it('preserveAside keeps the saved holder when the destination already has a published holder', () => {
  const state = fixture()
  const aside = join(state.root, 'saved.d'); renameSync(state.lockDir, aside)
  mkdirSync(state.lockDir)
  const published = JSON.stringify({ ...state.holder, leaseId: 'destination-holder' })
  writeFileSync(join(state.lockDir, 'holder.json'), published)
  const rename = vi.fn(() => { throw denied('EEXIST') })
  expect(putLockBack(aside, state.lockDir, { rename, preserveAside: true, maxMs: 0 })).toBe(false)
  expect(readFileSync(join(state.lockDir, 'holder.json'), 'utf8')).toBe(published)
  expect(existsSync(aside), 'published destination must not destroy the saved holder').toBe(true)
  expect(JSON.parse(readFileSync(join(aside, 'holder.json'), 'utf8'))).toEqual(state.holder)
})

it('restoreSavedSuiteLock preserves its saved holder when the destination is already published', () => {
  const state = fixture()
  const aside = join(state.root, 'lock.d.reclaimed-saved'); renameSync(state.lockDir, aside)
  mkdirSync(state.lockDir)
  const published = JSON.stringify({ ...state.holder, leaseId: 'destination-holder' })
  writeFileSync(join(state.lockDir, 'holder.json'), published)
  const rename = vi.fn(() => { throw denied('EEXIST') })
  expect(restoreSavedSuiteLock(aside, state.lockDir, { putBackOptions: { rename, maxMs: 0 }, onWait: () => {} })).toBe(false)
  expect(rename).toHaveBeenCalledTimes(1)
  expect(readFileSync(join(state.lockDir, 'holder.json'), 'utf8')).toBe(published)
  expect(existsSync(aside), 'restoration caller must preserve the saved directory').toBe(true)
  expect(JSON.parse(readFileSync(join(aside, 'holder.json'), 'utf8'))).toEqual(state.holder)
})

it('residual cleanup retains an aged saved directory with empty metadata and no parseable reclaimer', () => {
  const state = fixture()
  const aside = join(state.root, 'lock.d.reclaimed-unparseable')
  writeFileSync(join(state.lockDir, 'holder.json'), '{}')
  renameSync(state.lockDir, aside); utimesSync(aside, new Date(0), new Date(0))
  cleanSuiteRecoveryFiles(state.root, 'lock.d.reclaimed-', { insideSandbox: false })
  expect(existsSync(aside), 'a saved directory with invalid metadata remains a barrier').toBe(true)
  expect(savedSuiteLockInFlight(state.root)).toBe(true)
  expect(readFileSync(join(aside, 'holder.json'), 'utf8')).toBe('{}')
})

it('a stray reclaimed file is not an admission barrier', async () => {
  const state = fixture(); rmSync(state.lockDir, { recursive: true })
  const stray = join(state.root, 'lock.d.reclaimed-unparseable')
  writeFileSync(stray, '{}')
  expect(savedSuiteLockInFlight(state.root), 'only saved directories block admission').toBe(false)
  const lease = await acquireSuiteLock({ root: state.root, env: envFor(state.root), waitS: 0, insideSandbox: false })
  expect(existsSync(stray)).toBe(true)
  expect(releaseSuiteLock(lease)).toBe(true)
})

it('saved recovery does not restore a stray file as lock.d', () => {
  const state = fixture(); rmSync(state.lockDir, { recursive: true })
  const stray = join(state.root, 'lock.d.reclaimed-unparseable')
  writeFileSync(stray, '{}')
  const rename = vi.fn(() => { throw denied('EPERM') })
  expect(recoverSavedSuiteLocks(state.root, { insideSandbox: false, putBackOptions: { rename, maxMs: 0 }, onWait: () => {} })).toBe(true)
  expect(rename, 'recovery must ignore non-directory entries').not.toHaveBeenCalled()
  expect(existsSync(state.lockDir)).toBe(false)
  expect(readFileSync(stray, 'utf8')).toBe('{}')
})

it('automatic recovery uses saved identity rather than subsequently changed holder metadata', () => {
  const state = fixture()
  const aside = setLockAside(state.lockDir)
  writeFileSync(join(aside, 'holder.json'), JSON.stringify({ pid: 2147483647 }))
  const rename = vi.fn(() => { throw denied('EPERM') })
  expect(recoverSavedSuiteLocks(state.root, { insideSandbox: false, putBackOptions: { rename, maxMs: 0 }, onWait: () => {} })).toBe(false)
  expect(existsSync(aside)).toBe(true)
  expect(rename).toHaveBeenCalledTimes(1)
})

it('a crash before rename leaves the plain holder intact and after rename leaves a complete identity', () => {
  const state = fixture()
  expect(() => setLockAside(state.lockDir, { rename: () => { throw denied('EINTR') } })).toThrow('EINTR')
  expect(readFileSync(join(state.lockDir, 'holder.json'), 'utf8')).toBe(JSON.stringify(state.holder))
  expect(readdirSync(state.root)).toEqual(['lock.d'])
  const aside = setLockAside(state.lockDir)
  rmSync(join(aside, 'holder.json'))
  expect(recoverSavedSuiteLocks(state.root, { insideSandbox: false, putBackOptions: { rename: () => { throw denied('EPERM') }, maxMs: 0 }, onWait: () => {} })).toBe(false)
  expect(existsSync(aside)).toBe(true)
})
