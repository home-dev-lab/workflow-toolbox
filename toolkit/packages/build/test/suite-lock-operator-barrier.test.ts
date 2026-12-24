import { fixtureFs as fs, fixtureTmpdir as tmpdir } from './helpers/lot-memory-fs.js'
const { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } = fs
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { suiteLockPrivateHost } from './helpers/lot-suite-host.js'
// @ts-expect-error plugin runtime module
import type * as Lock from '../../../../plugin/bin/lib/suite-lock.mjs'
// @ts-expect-error plugin CLI module
import type * as Cli from '../../../../plugin/bin/wt-suite-lock.mjs'
// @ts-expect-error plugin runtime module
import type * as Restoration from '../../../../plugin/bin/lib/host/suite-lock-restoration.mjs'
// @ts-expect-error plugin runtime module
import type * as Identity from '../../../../plugin/bin/lib/host/pid-namespace.mjs'
// @ts-expect-error plugin runtime module
import type * as Artifact from '../../../../plugin/bin/lib/artifact-server.mjs'

let host: ReturnType<typeof suiteLockPrivateHost>
let process: ReturnType<typeof suiteLockPrivateHost>['process']
let acquireSuiteLock: typeof Lock.acquireSuiteLock, operatorReleaseSuiteLock: typeof Lock.operatorReleaseSuiteLock, releaseSuiteLock: typeof Lock.releaseSuiteLock
let runSuiteLockCli: typeof Cli.runSuiteLockCli, recoverSavedSuiteLocks: typeof Restoration.recoverSavedSuiteLocks
let currentPidNamespace: typeof Identity.currentPidNamespace, processStartTime: typeof Identity.processStartTime, pidAlive: typeof Artifact.pidAlive
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'wt-barrier-host-')); roots.push(root)
  host = suiteLockPrivateHost(root); process = host.process
  Object.assign(host.files, { statSync: fs.statSync, lstatSync: fs.lstatSync, chmodSync: fs.chmodSync })
  ;({ acquireSuiteLock, operatorReleaseSuiteLock, releaseSuiteLock } = host.load('lib/suite-lock.mjs'))
  ;({ runSuiteLockCli } = host.load('wt-suite-lock.mjs'))
  ;({ recoverSavedSuiteLocks } = host.load('lib/host/suite-lock-restoration.mjs'))
  ;({ currentPidNamespace, processStartTime } = host.identity)
  pidAlive = host.load('lib/host/process-signal-boundary.mjs').retainProcessOwner
})

const knownStart = (pid: number) => processStartTime(pid) ?? 1

function recordedFixture(pid: unknown, startTime: unknown, holder: unknown = { pid }, aged = false) {
  const state = fixture(holder)
  const identity = Buffer.from(JSON.stringify([pid, startTime, currentPidNamespace()])).toString('base64url')
  const aside = `${state.aside.split('.identity-')[0]}.identity-${identity}`
  renameSync(state.aside, aside)
  if (aged) utimesSync(aside, new Date(0), new Date(0))
  return { root: state.root, aside }
}

const roots: string[] = []
const blocked = { rename: () => { throw Object.assign(new Error('sharing violation'), { code: 'EPERM' }) }, maxMs: 0 }
function fixture(holder: unknown = { pid: process.pid, leaseId: 'saved-live' }) {
  const root = mkdtempSync(join(tmpdir(), 'wt-operator-barrier-')); roots.push(root)
  const record = holder as { pid?: unknown; startTime?: number } | null
  const identity = Buffer.from(JSON.stringify([record?.pid ?? null, record?.startTime ?? (typeof record?.pid === 'number' ? knownStart(record.pid) : null), currentPidNamespace()])).toString('base64url')
  const aside = join(root, `lock.d.reclaimed-2147483647-00000000-0000-4000-8000-000000000000.identity-${identity}`); mkdirSync(aside)
  if (holder !== null) writeFileSync(join(aside, 'holder.json'), JSON.stringify(holder))
  return { root, aside }
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it('non-forced release reports the saved barrier, PID and recovery reason without saying free', async () => {
  const { root, aside } = fixture()
  process.env.WT_SUITE_LOCK_DIR = root
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  expect(await runSuiteLockCli(['release'])).toBe(1)
  const output = stderr.mock.calls.map(([line]) => String(line)).join('')
  expect(output).toContain(aside)
  expect(output).toContain(`pid ${process.pid}`)
  expect(output).toMatch(/saved.*barrier.*restoration.*death evidence/)
  expect(output).toContain('wt-suite-lock release --force')
  expect(stdout.mock.calls.map(([line]) => String(line)).join('')).not.toContain('already free')
  expect(existsSync(aside)).toBe(true)
})

it('forced release clears an unreadable saved barrier when restoration is impossible and permits acquisition', async () => {
  const { root, aside } = fixture(null)
  const notices: string[] = []
  const result = operatorReleaseSuiteLock({ root, force: true, insideSandbox: false, putBackOptions: blocked, onWait: (line: string) => notices.push(line) })
  expect(result).toMatchObject({ released: true, reason: 'forced' })
  expect(existsSync(aside)).toBe(false)
  expect(notices).toEqual([])
  const lease = await acquireSuiteLock({ root, env: { ...process.env, WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: '' }, waitS: 0, insideSandbox: false })
  expect(releaseSuiteLock(lease)).toBe(true)
})

it('forced release retains a readable live saved holder', () => {
  const holder = { pid: process.pid, leaseId: 'live' }
  const { root, aside } = fixture(holder)
  const result = operatorReleaseSuiteLock({ root, force: true, insideSandbox: false, processStartTime: knownStart, putBackOptions: blocked, onWait: () => {} })
  expect(result).toMatchObject({ released: false, reason: 'saved-barrier' })
  expect(existsSync(aside)).toBe(true)
  expect(JSON.parse(readFileSync(join(aside, 'holder.json'), 'utf8'))).toEqual(holder)
})

it('forced release recovers a proven-dead saved holder under the reclaim section', () => {
  const { root, aside } = fixture({ pid: 2147483647 })
  const rename = vi.fn(() => {
    expect(existsSync(join(root, 'reclaim.d')), 'saved recovery must own the reclaim section').toBe(true)
    throw Object.assign(new Error('sharing violation'), { code: 'EPERM' })
  })
  expect(operatorReleaseSuiteLock({ root, force: true, insideSandbox: false, putBackOptions: { rename, maxMs: 0 }, onWait: () => {} }).released).toBe(true)
  expect(rename).not.toHaveBeenCalled()
  expect(existsSync(aside)).toBe(false)
})

it('forced CLI release retains a live saved holder in place and prints the outcome', async () => {
  const { root, aside } = fixture()
  process.env.WT_SUITE_LOCK_DIR = root
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  if (processStartTime(process.pid) === null) {
    vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    expect(await runSuiteLockCli(['release', '--force'])).toBe(0)
    expect(stderr.mock.calls.map(([line]) => String(line)).join('')).toContain('removed (malformed')
    expect(existsSync(aside)).toBe(false)
    return
  }
  expect(await runSuiteLockCli(['release', '--force'])).toBe(1)
  const output = stderr.mock.calls.map(([line]) => String(line)).join('')
  expect(output).toContain(aside)
  expect(output).toContain(`pid ${process.pid}`)
  expect(output).toMatch(/retained: live holder/)
  expect(JSON.parse(readFileSync(join(aside, 'holder.json'), 'utf8')).leaseId).toBe('saved-live')
  expect(existsSync(join(root, 'lock.d'))).toBe(false)
})

it('forced CLI release prints successful unreadable-barrier recovery', async () => {
  const { root, aside } = fixture(null)
  process.env.WT_SUITE_LOCK_DIR = root
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  expect(await runSuiteLockCli(['release', '--force'])).toBe(0)
  const output = stderr.mock.calls.map(([line]) => String(line)).join('')
  expect(output).toContain(aside)
  expect(output).toMatch(/removed.*malformed/)
  expect(output).not.toContain('already free')
  expect(output.trim().split('\n')).toHaveLength(1)
  expect(stdout.mock.calls.map(([line]) => String(line)).join('')).toContain('suite lock released (forced)')
  expect(existsSync(join(root, 'lock.d'))).toBe(false)
})

it.each([{}, { pid: 'x' }, { pid: -1 }])('two force/recovery cycles clear malformed saved holder %j and admit the queue', async (holder) => {
  const { root, aside } = fixture(holder)
  const options = { root, force: true, insideSandbox: false, putBackOptions: blocked, onWait: () => {} }
  for (let cycle = 0; cycle < 2; cycle++) {
    const result = operatorReleaseSuiteLock(options)
    expect(result.reason, 'force must not strand a malformed saved barrier').not.toBe('saved-barrier')
    expect(existsSync(aside)).toBe(false)
    expect(recoverSavedSuiteLocks(root, options)).toBe(true)
  }
  const lease = await acquireSuiteLock({ root, env: { ...process.env, WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: '' }, waitS: 0, insideSandbox: false })
  expect(releaseSuiteLock(lease)).toBe(true)
})

it.each([false, true])('force leaves a live child identity saved in place (restoration blocked: %s)', (restoreBlocked) => {
  const child = { pid: 4343 }
    const holder = { pid: child.pid, leaseId: 'child-live' }
    const { root, aside } = fixture(holder)
    const rename = vi.fn(restoreBlocked ? blocked.rename : renameSync)
    const result = operatorReleaseSuiteLock({ root, force: true, insideSandbox: false, processStartTime: knownStart, putBackOptions: { rename, maxMs: 0 }, onWait: () => {} })
    expect(result).toMatchObject({ released: false, reason: 'saved-barrier', holder: { pid: child.pid } })
    expect(result.barriers[0].detail).toContain(`pid ${child.pid}`)
    expect(existsSync(aside), 'live saved holder must stay in its original directory').toBe(true)
    expect(JSON.parse(readFileSync(join(aside, 'holder.json'), 'utf8'))).toEqual(holder)
    expect(rename, 'live holder refusal must precede restoration').not.toHaveBeenCalled()
})

it.each([[null, 'malformed'], [{}, 'malformed'], [{ pid: 'x' }, 'malformed'], [{ pid: 2147483647 }, 'dead']])('forced CLI removal reports %j as %s on stderr', async (holder, reason) => {
  const { root, aside } = fixture(holder)
  process.env.WT_SUITE_LOCK_DIR = root
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  expect(await runSuiteLockCli(['release', '--force'])).toBe(0)
  const lines = stderr.mock.calls.map(([line]) => String(line)).join('').trim().split('\n')
  expect(lines).toHaveLength(1)
  expect(lines[0]).toContain(aside)
  expect(lines[0]).toContain(`removed (${reason}`)
  expect(existsSync(aside)).toBe(false)
})

it('forced release removes malformed identity without restoration', () => {
  const { root, aside } = fixture(null)
  const rename = vi.fn(renameSync)
  expect(operatorReleaseSuiteLock({ root, force: true, insideSandbox: false, putBackOptions: { rename } }).released).toBe(true)
  expect(rename).not.toHaveBeenCalled()
  expect(existsSync(aside)).toBe(false)
  expect(existsSync(join(root, 'lock.d'))).toBe(false)
})

it('P1-1 repeated force uses the recorded live identity even when holder metadata disappears', () => {
  const { root, aside } = recordedFixture(process.pid, knownStart(process.pid), null)
  const rename = vi.fn(renameSync)
  for (let cycle = 0; cycle < 2; cycle++) {
    const result = operatorReleaseSuiteLock({ root, force: true, insideSandbox: false, processStartTime: knownStart, putBackOptions: { rename } })
    expect(result.reason, 'recorded live identity must survive repeated force').toBe('saved-barrier')
    expect(existsSync(aside), 'force must never restore a recorded live barrier').toBe(true)
    expect(existsSync(join(root, 'lock.d'))).toBe(false)
  }
  expect(rename).not.toHaveBeenCalled()
})

it('P1-2 force removes an out-of-range PID despite the real conservative pidAlive boundary', () => {
  expect(pidAlive(2147483648), 'the real legacy boundary retains unknown PID probes').toBe(true)
  const { root, aside } = recordedFixture(2147483648, 1)
  const result = operatorReleaseSuiteLock({ root, force: true, insideSandbox: false, putBackOptions: blocked, onWait: () => {} })
  expect(result.released, 'unknown liveness must not strand the barrier').toBe(true)
  expect(result.barriers[0].detail).toContain('removed (malformed')
  expect(existsSync(aside)).toBe(false)
})

it('P2-3 force checks aged identity before residual cleanup and prints the removal reason', async () => {
  const holder = { pid: process.pid, startTime: -1, pidNamespace: currentPidNamespace() }
  const { root, aside } = recordedFixture(process.pid, -1, holder, true)
  process.env.WT_SUITE_LOCK_DIR = root
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  expect(await runSuiteLockCli(['release', '--force'])).toBe(0)
  expect(stderr.mock.calls.map(([line]) => String(line)).join(''), 'force removal must not be silent').toContain(`removed (malformed`)
  expect(stderr.mock.calls.map(([line]) => String(line)).join('')).toContain(aside)
  expect(stdout.mock.calls.map(([line]) => String(line)).join('')).not.toContain('already free')
  expect(existsSync(aside)).toBe(false)
})

it('P2-4 the first identity check refuses before restoration or deletion', () => {
  const { root, aside } = recordedFixture(process.pid, knownStart(process.pid), { pid: 2147483647 })
  const readStart = vi.fn().mockReturnValueOnce(knownStart(process.pid)).mockReturnValue(knownStart(process.pid) + 1)
  const rename = vi.fn(renameSync)
  const beforeSavedRemoval = vi.fn(() => { throw new Error('first refusal must precede removal preparation') })
  const result = operatorReleaseSuiteLock({ root, force: true, insideSandbox: false, processStartTime: readStart, beforeSavedRemoval, putBackOptions: { rename } })
  expect(result.released, 'first recorded-identity refusal must keep the barrier').toBe(false)
  expect(readStart).toHaveBeenCalledTimes(1)
  expect(rename).not.toHaveBeenCalled()
  expect(beforeSavedRemoval).not.toHaveBeenCalled()
  expect(existsSync(aside)).toBe(true)
})

it('P2-4 the final identity check refuses a process that now matches before deletion', () => {
  const start = knownStart(process.pid)
  const { root, aside } = recordedFixture(process.pid, start, { pid: 2147483647 })
  const readStart = vi.fn().mockReturnValueOnce(start + 1).mockReturnValue(start)
  const result = operatorReleaseSuiteLock({ root, force: true, insideSandbox: false, processStartTime: readStart, putBackOptions: blocked, onWait: () => {} })
  expect(result.released, 'final recorded-identity refusal must keep the barrier').toBe(false)
  expect(readStart).toHaveBeenCalledTimes(2)
  expect(existsSync(aside)).toBe(true)
  expect(existsSync(join(root, 'lock.d'))).toBe(false)
})

it.each([{}, { pid: 4242 }, { pid: 'x' }])('legacy saved directory without identity %j is malformed under force', (holder) => {
  const state = fixture(holder)
  const aside = state.aside.split('.identity-')[0]
  if (aside === undefined) throw new Error('saved directory must have a prefix')
  renameSync(state.aside, aside)
  const result = operatorReleaseSuiteLock({ root: state.root, force: true, insideSandbox: false })
  expect(result.released).toBe(true)
  expect(result.barriers[0].detail).toContain('removed (malformed')
  expect(existsSync(aside)).toBe(false)
})

it.each(['unknown', 'gone'])('force classifies a %s identity probe explicitly', (status) => {
  const { root, aside } = recordedFixture(process.pid, processStartTime(process.pid))
  const result = operatorReleaseSuiteLock({ root, force: true, insideSandbox: false, readProcessLiveness: () => ({ status }) })
  expect(result.released).toBe(true)
  expect(result.barriers[0].detail).toContain(`removed (${status === 'unknown' ? 'malformed' : 'dead'}`)
  expect(existsSync(aside)).toBe(false)
})

it.each(['win32', 'darwin', 'linux'])('unavailable start time is malformed on %s', (platform) => {
  const { root, aside } = recordedFixture(process.pid, 1)
  const result = operatorReleaseSuiteLock({ root, force: true, platform, insideSandbox: false, processStartTime: () => null })
  expect(result.released).toBe(true)
  expect(result.barriers[0].detail).toContain('removed (malformed')
  expect(existsSync(aside)).toBe(false)
})

it('the public CLI defaults to its private argv and preserves import-time inactivity', async () => {
  expect(host.output).toEqual({ stdout: '', stderr: '' })
  const { root, aside } = fixture(null)
  host.process.env.WT_SUITE_LOCK_DIR = root
  host.process.argv = ['/node', '/fixture', 'release', '--force']
  expect(await runSuiteLockCli()).toBe(0)
  expect(host.output.stdout).toContain('suite lock released (forced)')
  expect(host.output.stderr).toContain(aside)
  expect(existsSync(aside)).toBe(false)
})

it('the original direct-entry condition runs the CLI argv slice', async () => {
  const filename = fileURLToPath(new URL('../../../../plugin/bin/wt-suite-lock.mjs', import.meta.url))
  const direct = suiteLockPrivateHost(host.process.env.HOME)
  direct.process.argv = ['/node', filename, '--help']
  direct.load('wt-suite-lock.mjs')
  for (let turn = 0; turn < 10; turn++) await Promise.resolve()
  expect(direct.output.stdout).toContain('Usage:')
  expect(direct.output.stderr).toBe('')
  expect((direct.process as typeof direct.process & { exitCode: number }).exitCode).toBe(0)
})
