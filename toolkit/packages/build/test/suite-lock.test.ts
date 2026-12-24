import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync, tmpdir, lotFiles } from './helpers/lot11-memory-files.js'
import path, { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { suiteLockPrivateHost, installSuiteCommandDouble } from './helpers/suite-lock-private-host.js'
import { moduleSandbox } from './helpers/module-sandbox.js'
import { PTY_HELPER_SCRIPT, ptyUnavailableReason } from './helpers/environment-guards.js'
// @ts-expect-error ESM module-linking adapter.
import { sourceFunctions } from '../../../test-support/source-functions.mjs'

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const roots: string[] = []
let library: ReturnType<typeof suiteLockPrivateHost>
let lib: ReturnType<ReturnType<typeof suiteLockPrivateHost>['load']>
let process: ReturnType<typeof suiteLockPrivateHost>['process']
let Date: typeof globalThis.Date
const forbidden = () => { throw new Error('unexpected external dependency') }

function tempRoot(tag: string): string {
  const root = mkdtempSync(join(tmpdir(), `wt-suite-lock-${tag}-`))
  roots.push(root)
  return root
}

beforeEach(() => {
  library = suiteLockPrivateHost(tempRoot('unit-host'), { files: lotFiles })
  // Explicitly controlled timers for concurrent waiters; no wall-clock or process-table reads.
  vi.useFakeTimers({ now: library.clock.value, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  const stat = library.files.statSync
  const lstat = library.files.lstatSync
  const fixtureStat = (info: { mtimeMs: number | bigint } | undefined) => info && Object.assign(info, { mtimeMs: Math.min(Number(info.mtimeMs), 1_700_000_000_000) })
  Object.assign(library.files, {
    statSync: (...args: Parameters<typeof stat>) => fixtureStat(stat(...args)),
    lstatSync: (...args: Parameters<typeof lstat>) => fixtureStat(lstat(...args)),
  })
  Object.assign(library.globals, { Date: globalThis.Date, performance, setTimeout, clearTimeout, setInterval, clearInterval })
  lib = library.load('lib/suite-lock.mjs')
  process = library.process
  Date = globalThis.Date
})
afterEach(() => { vi.useRealTimers(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

const acquireSuiteLock = (options: Record<string, unknown>) => lib.acquireSuiteLock({ ...options, env: options.env ?? { ...library.process.env, WT_SUITE_LOCK_DIR: options.root } })
const releaseSuiteLock = (lease: unknown) => lib.releaseSuiteLock(lease)
const readSuiteLock = (options: object) => lib.readSuiteLock(options)
const formatSuiteLockHolder = (holder: unknown) => lib.formatSuiteLockHolder(holder)
const queueRecords = (root: string) => existsSync(join(root, 'queue.d')) ? readdirSync(join(root, 'queue.d')).filter((name) => name.endsWith('.json')) : []

type Lease = { holder: { pid: number; leaseId: string } }
async function settle<T>(pending: Promise<T>, ms = 5000): Promise<T> {
  await vi.advanceTimersByTimeAsync(ms)
  return pending
}

describe('PTY capability guard', () => {
  const ok = { status: 0, signal: null, stdout: 'PTY READY', stderr: '' }
  it('runs when the real PTY child exits successfully with its marker', () => {
    expect(ptyUnavailableReason(ok)).toBeNull()
  })
  it('skips with a diagnostic reason when the probe times out', () => {
    const error = Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })
    const result = { ...ok, status: null, signal: 'SIGTERM' as const, error, stderr: 'probe stderr' }
    const reason = ptyUnavailableReason(result)
    for (const detail of ['forkpty', 'SIGTERM', 'ETIMEDOUT', 'probe stderr']) expect(reason).toContain(detail)
  })
  it('skips with a diagnostic reason when the probe dies on a signal', () => {
    expect(ptyUnavailableReason({ ...ok, status: null, signal: 'SIGKILL' })).toContain('signal=SIGKILL')
  })
  it('rejects a nonzero exit, missing marker, or unavailable python3', () => {
    expect(ptyUnavailableReason({ ...ok, status: 1 })).toContain('status=1')
    expect(ptyUnavailableReason({ ...ok, stdout: '' })).toContain('probe failed')
    const error = Object.assign(new Error('not found'), { code: 'ENOENT' })
    expect(ptyUnavailableReason({ ...ok, status: null, error })).toContain('error=ENOENT')
  })
})

describe('PTY probe execution', () => {
  it.each(['linux', 'darwin'] as const)('probes one real controlling-terminal child with a deadline on %s', (platform) => {
    const start = vi.fn(() => ({ status: 0, signal: null, stdout: 'PTY READY', stderr: '' }))
    const probePty = moduleSandbox({ 'node:child_process': { spawnSync: forbidden } }, { process })
      .load(join(ROOT, 'toolkit/packages/build/test/helpers/environment-guards.ts')).probePty as (...args: unknown[]) => unknown
    expect(probePty({}, platform, start)).toBeNull()
    expect(start).toHaveBeenCalledExactlyOnceWith('python3', [
      '-c', PTY_HELPER_SCRIPT, process.execPath, '-e', expect.stringContaining('/dev/tty'),
    ], { env: {}, encoding: 'utf8', timeout: 5000 })
  })
  it('declares the missing POSIX capability on Windows without spawning python3', () => {
    const start = vi.fn()
    const probePty = moduleSandbox({ 'node:child_process': { spawnSync: forbidden } }, { process })
      .load(join(ROOT, 'toolkit/packages/build/test/helpers/environment-guards.ts')).probePty as (...args: unknown[]) => unknown
    expect(probePty({}, 'win32', start)).toContain('POSIX PTY')
    expect(start).not.toHaveBeenCalled()
  })
})

describe('suite lock library', () => {
  registerLibraryJournal()
  registerLibraryBasics()
  registerLibraryReclaim()
  registerLibraryPublication()
  registerLibraryIdentity()
  registerHolderDisplay()
})

function registerLibraryJournal() {
  it('records declared metadata and served duration in the lease journal', async () => {
    const root = tempRoot('rank-journal')
    const lease = await lib.acquireSuiteLock({ root, project: 'alpha', size: 'M' })
    lib.releaseSuiteLock(lease, { served: true, exit: 0, heldMs: 123.456 })
    const events = readFileSync(join(root, 'journal.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    expect(events[0]).toMatchObject({ project: 'alpha', size: 'M', tier: 2 })
    expect(events[2]).toMatchObject({ served: true, heldMs: 123.456 })
  })
}

function seedTicket(root: string, number: number, record: unknown, ageMs = 0) {
  const queue = join(root, 'queue.d')
  mkdirSync(queue, { recursive: true })
  const base = join(queue, String(number).padStart(16, '0'))
  writeFileSync(`${base}.ticket`, '')
  writeFileSync(`${base}.json`, typeof record === 'string' ? record : JSON.stringify(record))
  const then = new Date(Date.now() - ageMs)
  utimesSync(`${base}.json`, then, then)
  return `${base}.json`
}
const liveRecord = (extra: Record<string, unknown> = {}) => ({ pid: process.pid, argv: ['x'], cwd: '/', startedAt: new Date().toISOString(), platform: process.platform, pidNamespace: null, startTime: null, ...extra })
const timesOut = (options: Record<string, unknown>) => settle(acquireSuiteLock({ waitS: 0.2, staleS: 0.2, pollMs: 10, insideSandbox: false, ...options }).then(
  (lease: { holder: unknown }) => { releaseSuiteLock(lease); return 'acquired' },
  (error: { code?: string }) => error.code,
), Number(options.waitS ?? 0.2) * 1000 + 100)

describe('suite lock queue tickets', () => {
  registerTicketPolling()
  registerTicketLiveness()
  registerTicketNamespaces()
  registerTicketSilence()
  registerTicketNumbering()
})

function registerTicketPolling() {
  it('polls fast at the head of the queue, so a release is picked up within a fraction of its poll interval', async () => {
    const root = tempRoot('ticket-head'), blocker = await acquireSuiteLock({ root })
    let acquired = false
    const waiting = acquireSuiteLock({ root, pollMs: 5000, waitS: 20 }).then((lease: { holder: { pid: number } }) => { acquired = true; return lease })
    await vi.advanceTimersByTimeAsync(0)
    expect(queueRecords(root), 'the waiter must reach the queue before release').toHaveLength(1)
    releaseSuiteLock(blocker)
    await vi.advanceTimersByTimeAsync(99)
    expect(acquired, 'the head poll must remain pending until its scheduled tick').toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(acquired, 'the head must poll at 100 virtual ms despite its 5000 ms input').toBe(true)
    const admitted = await waiting
    expect(admitted.holder.pid).toBe(process.pid)
    releaseSuiteLock(admitted)
  })
}

function registerTicketLiveness() {
  it('waits behind a live ticket even while the lock itself is free', async () => {
    const root = tempRoot('ticket-live')
    seedTicket(root, 1, liveRecord())
    expect(await timesOut({ root })).toBe('WT_SUITE_LOCK_TIMEOUT')
  })
  it('reclaims a ticket whose pid is dead or reused, with the holder rule', async () => {
    const dead = tempRoot('ticket-dead'), deadFile = seedTicket(dead, 1, liveRecord({ pid: 2_147_483_647 }))
    expect(await timesOut({ root: dead })).toBe('acquired')
    expect(existsSync(deadFile)).toBe(false)
    const reused = tempRoot('ticket-reused')
    seedTicket(reused, 1, liveRecord({ startTime: 111, pidNamespace: 'pid:[4026531836]' }))
    const view = { root: reused, pidNamespace: 'pid:[4026531836]', insideSandbox: false, platform: 'linux' }
    expect(await timesOut({ ...view, processStartTime: () => 111 })).toBe('WT_SUITE_LOCK_TIMEOUT')
    expect(await timesOut({ ...view, processStartTime: () => 222 })).toBe('acquired')
  })
}

function registerTicketNamespaces() {
  it('judges a ticket from another PID namespace like the holder: by its namespace from the host, by its heartbeat inside a sandbox', async () => {
    const host = tempRoot('ticket-host')
    seedTicket(host, 1, liveRecord({ pid: 7, pidNamespace: 'pid:[4026532999]' }))
    const hostView = { root: host, pidNamespace: 'pid:[4026531836]', insideSandbox: false }
    expect(await timesOut({ ...hostView, namespaceHasProcesses: () => true })).toBe('WT_SUITE_LOCK_TIMEOUT')
    expect(await timesOut({ ...hostView, namespaceHasProcesses: () => false })).toBe('acquired')
    const sandboxView = { pidNamespace: 'pid:[4026532999]', insideSandbox: true, namespaceHasProcesses: () => false, waitS: 1, staleS: 60 }
    const fresh = tempRoot('ticket-sandbox-fresh')
    const beating = seedTicket(fresh, 1, liveRecord({ pid: 7, pidNamespace: 'pid:[4026531836]' }))
    const heartbeat = setInterval(() => { const now = new Date(); utimesSync(beating, now, now) }, 50)
    try { expect(await timesOut({ root: fresh, ...sandboxView })).toBe('WT_SUITE_LOCK_TIMEOUT') } finally { clearInterval(heartbeat) }
    const silent = tempRoot('ticket-sandbox-silent')
    seedTicket(silent, 1, liveRecord({ pid: 7, pidNamespace: 'pid:[4026531836]' }), 3_600_000)
    expect(await timesOut({ root: silent, ...sandboxView })).toBe('acquired')
  })
}

function registerTicketSilence() {
  it('reclaims a ticket silent for minutes where its PID cannot prove it dead, and keeps a beating one', async () => {
    const windows = { platform: 'win32', insideSandbox: false, pidNamespace: null }
    const recycled = tempRoot('ticket-win-recycled')
    seedTicket(recycled, 1, liveRecord({ platform: 'win32' }), 180_000)
    expect(await timesOut({ root: recycled, ...windows, waitS: 5 })).toBe('acquired')
    const beating = tempRoot('ticket-win-beating')
    seedTicket(beating, 1, liveRecord({ platform: 'win32' }), 10_000)
    expect(await timesOut({ root: beating, ...windows })).toBe('WT_SUITE_LOCK_TIMEOUT')
    const hostWaiter = tempRoot('ticket-sandbox-silent-minutes')
    seedTicket(hostWaiter, 1, liveRecord({ pid: 7, pidNamespace: 'pid:[4026531836]' }), 180_000)
    expect(await timesOut({ root: hostWaiter, pidNamespace: 'pid:[4026532999]', insideSandbox: true, waitS: 600 })).toBe('acquired')
  })
  it('keeps an unreadable ticket for a grace period, then reclaims it', async () => {
    const young = tempRoot('ticket-unreadable-young')
    seedTicket(young, 1, '')
    expect(await timesOut({ root: young })).toBe('WT_SUITE_LOCK_TIMEOUT')
    const old = tempRoot('ticket-unreadable-old')
    seedTicket(old, 1, '', 60_000)
    expect(await timesOut({ root: old })).toBe('acquired')
  })
}

function registerTicketNumbering() {
  it('numbers past every allocated marker, prunes old markers, and restores a live waiter\'s removed record under its number', async () => {
    const root = tempRoot('ticket-numbering'), queue = join(root, 'queue.d')
    mkdirSync(queue, { recursive: true })
    for (const number of [1, 300]) writeFileSync(join(queue, `${String(number).padStart(16, '0')}.ticket`), '')
    const blocker = await acquireSuiteLock({ root })
    let acquired = false
    const waiting = acquireSuiteLock({ root, pollMs: 10, waitS: 5 }).then((lease: unknown) => { acquired = true; return lease })
    const mine = join(queue, `${String(302).padStart(16, '0')}.json`)
    await vi.advanceTimersByTimeAsync(0)
    expect(existsSync(mine)).toBe(true)
    expect(existsSync(join(queue, `${String(1).padStart(16, '0')}.ticket`)), 'a marker 256 below the new ticket is pruned').toBe(false)
    rmSync(mine)
    await vi.advanceTimersByTimeAsync(100)
    expect(existsSync(mine)).toBe(true)
    expect(acquired).toBe(false)
    releaseSuiteLock(blocker)
    releaseSuiteLock(await settle(waiting, 100))
    expect(existsSync(mine)).toBe(false)
  })
}

function registerLibraryBasics() {
  it('recognizes a matching marker while held, and refuses it once the holder is gone', async () => {
    const root = tempRoot('inherited-identity')
    const lease = await lib.acquireSuiteLock({ root })
    const env = { HOME: process.env.HOME, WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: `${root}|${lease.holder.leaseId}` }
    try { expect(await lib.hasSuiteLeaseAsync(env)).toBe(true) } finally { lib.releaseSuiteLock(lease) }
    await expect(lib.hasSuiteLeaseAsync(env)).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_UNAVAILABLE' })
  })
  it('writes the holder shape and gives the lock to a waiter after release', async () => {
    const root = tempRoot('handoff'), startedAt = new Date().toISOString()
    const first = await lib.acquireSuiteLock({ root, argv: ['pnpm', 'test'] })
    expect(lib.readSuiteLock({ root }).holder).toEqual({
      journal: first.journal.base, leaseId: expect.stringMatching(/^11111111-2222-4333-8444-\d{12}$/),
      level: 1, project: 'fixture', size: 'L', pid: 4242, argv: ['pnpm', 'test'], cwd: process.env.HOME, startedAt,
      startedUptimeMs: 1_000_000, bootId: 'fixture-boot', platform: 'linux', pidNamespace: 'pid:[42]', startTime: 123,
    })
    let acquired = false, released: boolean | undefined
    const waited: string[] = []
    const pending = lib.acquireSuiteLock({ root, pollMs: 10, noticeMs: 10, waitS: 1, onWait: (line: string) => {
      waited.push(line)
      if (released === undefined) { expect(acquired).toBe(false); released = lib.releaseSuiteLock(first) }
    } }).then((lease: { holder: { leaseId: string } }) => { acquired = true; return lease })
    const second = await settle(pending) as Lease
    expect(released).toBe(true)
    expect(waited[0]).toMatch(/^waiting for suite lock: position 1 of 1, holder pid 4242 \(pnpm test\)/)
    expect(second.holder.leaseId).not.toBe(first.holder.leaseId)
    expect(lib.releaseSuiteLock(second)).toBe(true)
  })
}

function registerLibraryReclaim() {
  it('reclaims a holder whose pid is dead', async () => {
    const root = tempRoot('stale'), lock = join(root, 'lock.d')
    const seeded = await lib.acquireSuiteLock({ root })
    writeFileSync(join(lock, 'holder.json'), `${JSON.stringify({ ...seeded.holder, pid: 2_147_483_647 })}\n`)
    const replacement = await settle(lib.acquireSuiteLock({ root, waitS: 0.1, pollMs: 10 })) as Lease
    expect(replacement.holder.pid).toBe(4242)
    expect(replacement.holder.leaseId).not.toBe(seeded.holder.leaseId)
    expect(lib.releaseSuiteLock(replacement)).toBe(true)
  })
  it('reclaims a lock.d whose holder was never published, after its grace', async () => {
    const root = tempRoot('unpublished')
    mkdirSync(join(root, 'lock.d'), { recursive: true })
    const old = new Date(Date.now() - 61_000)
    utimesSync(join(root, 'lock.d'), old, old)
    const lease = await settle(lib.acquireSuiteLock({ root, waitS: 0.5, pollMs: 5 })) as Lease
    expect(lease.holder.pid).toBe(4242)
    lib.releaseSuiteLock(lease)
  })
  it('keeps a lock.d whose holder is still being published', async () => {
    const root = tempRoot('publishing')
    mkdirSync(join(root, 'lock.d'), { recursive: true })
    const now = new Date()
    utimesSync(join(root, 'lock.d'), now, now)
    const rejected = expect(lib.acquireSuiteLock({ root, waitS: 0.2, staleS: 0.2, pollMs: 5 })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    await settle(rejected, 200)
    expect(existsSync(join(root, 'lock.d'))).toBe(true)
  })
}

function registerLibraryPublication() {
  it('does not delete a replacement holder that wins the publication race', async () => {
    const root = tempRoot('publish-replaced'), lockDir = join(root, 'lock.d')
    const replacement = { pid: 4242, argv: ['replacement'], startedAt: new Date().toISOString() }
    let replaced = false
    const rejected = expect(lib.acquireSuiteLock({ root, waitS: 0.2, staleS: 0.2, pollMs: 10, beforePublish: () => {
      if (replaced) return
      replaced = true
      rmSync(lockDir, { recursive: true }); mkdirSync(lockDir)
      writeFileSync(join(lockDir, 'holder.json'), JSON.stringify(replacement))
    } })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    await settle(rejected, 200)
    expect(replaced).toBe(true)
    expect(JSON.parse(readFileSync(join(lockDir, 'holder.json'), 'utf8'))).toEqual(replacement)
  })
  it('aborts before and immediately after publishing without leaving a lock', async () => {
    for (const afterPublish of [false, true]) {
      const root = tempRoot(`abort-${afterPublish}`)
      let reads = 0
      const signal = { get aborted() { reads += 1; return afterPublish ? reads >= 2 : true }, addEventListener() {}, removeEventListener() {} }
      await expect(lib.acquireSuiteLock({ root, signal })).rejects.toMatchObject({ code: 'ABORT_ERR' })
      expect(existsSync(join(root, 'lock.d'))).toBe(false)
    }
  })
}

function registerLibraryIdentity() {
  it('uses leaseId so a late release cannot remove a same-millisecond replacement', async () => {
    const root = tempRoot('lease-id'), startedAt = '2026-09-27T00:00:00.000Z'
    const first = await lib.acquireSuiteLock({ root, startedAt })
    rmSync(first.lockDir, { recursive: true })
    const second = await lib.acquireSuiteLock({ root, startedAt })
    expect(lib.releaseSuiteLock(first)).toBe(false)
    expect(lib.readSuiteLock({ root }).holder?.leaseId).toBe(second.holder.leaseId)
    lib.releaseSuiteLock(second)
  })
  it('sanitises untrusted holder fields and caps argv elements', () => {
    const output = formatSuiteLockHolder({ pid: '1\nX', argv: ['pnpm', `test\n\u001b[31mFAKE holder pid 1\u202e${'x'.repeat(100)}`], startedAt: 'bad' })
    expect(output).toContain('holder pid unknown')
    expect(output).not.toMatch(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u)
    expect(output).toContain('...)')
  })
}

function registerHolderDisplay() {
  it('replaces control characters, caps the command, and never prints a non-integer pid', () => {
    const line = formatSuiteLockHolder({ pid: '1\nforged line', argv: ['pnpm\u001b[31m', `test\r\n${'x'.repeat(200)}`], startedAt: 'nope' })
    expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/)
    expect(line).toContain('holder pid unknown (pnpm?[31m test??')
    expect(line).toMatch(/\.\.\.\) since unknown time$/)
    expect(line.length).toBeLessThan(140)
    expect(formatSuiteLockHolder({ pid: 42, argv: ['a\u202eb'], startedAt: 'nope' })).toBe('holder pid 42 (a?b) since unknown time')
    expect(formatSuiteLockHolder('string holder')).toBe('holder unknown')
  })
}

async function cli(args: string[], root: string, extraEnv: NodeJS.ProcessEnv = {}) {
  installSuiteCommandDouble(library)
  Object.assign(process.env, { WT_SUITE_LOCK_DIR: root, ...extraEnv })
  library.output.stdout = ''; library.output.stderr = ''
  const entry = library.load('wt-suite-lock.mjs') as { runSuiteLockCliEntrypoint: (args: string[]) => Promise<number> }
  const status = await settle(entry.runSuiteLockCliEntrypoint(args))
  return { status, ...library.output }
}

async function runner(args: string[], root: string) {
  const functions = sourceFunctions(join(ROOT, 'plugin/bin/wt-suite-lock-run.mjs'), ['parseRunnerArguments', 'main'], {
    process, ACCEPTED_FORMS: 'accepted forms: <command> [args...], run [--light] -- <command> [args...], [--light] -- <command> [args...]',
    lightRunCommand: lib.lightRunCommand,
    runSuiteLockCliEntrypoint: (command: string[]) => cli(command, root).then((result) => result.status),
  })
  library.output.stdout = ''; library.output.stderr = ''
  const status = await functions.main(args)
  return { status, ...library.output }
}

describe('wt-suite-lock-run runner', () => {
  it('runs the given argv verbatim under the lock', async () => {
    const result = await runner([process.execPath, '-e', 'process.stdout.write("ran")'], tempRoot('runner-verbatim'))
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe('ran')
  })
  it('strips one leading "run --" from an older adopted launcher template without doubling it', async () => {
    const result = await runner(['run', '--', process.execPath, '-e', 'process.stdout.write("ran")'], tempRoot('runner-compat-run'))
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe('ran')
  })
  it('strips a single leading "--" the same way', async () => {
    const result = await runner(['--', process.execPath, '-e', 'process.stdout.write("ran")'], tempRoot('runner-compat-dashes'))
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe('ran')
  })
  registerRunnerPrefixes()
  registerRunnerFlagRefusals()
})

function registerRunnerPrefixes() {
  it.each([{ prefix: ['run', '--light', '--'] }, { prefix: ['--light', '--'] }])('honours the explicit light launcher prefix $prefix', async ({ prefix }) => {
    const result = await runner([...prefix, process.execPath, '-e', 'process.stdout.write("ran")'], tempRoot('runner-light'))
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe('ran')
  })
  it('keeps a real command containing a later separator verbatim', async () => {
    const command = [process.execPath, '-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', '--', 'foo']
    let seen: unknown[] = []
    let stdout = ''
    const functions = sourceFunctions(join(ROOT, 'plugin/bin/wt-suite-lock-run.mjs'), ['parseRunnerArguments', 'main'], {
      process, lightRunCommand: () => false, runSuiteLockCliEntrypoint: (args: unknown[]) => {
        seen = args
        const program = args[4] as string
        runInNewContext(program, { process: { argv: ['/node', ...args.slice(6)], stdout: { write: (text: string) => { stdout += text } } } })
        return 0
      },
    })
    expect(await functions.main(command)).toBe(0)
    expect(seen).toEqual(['run', '--', ...command])
    expect(stdout).toBe('["foo"]')
  })
}

function registerRunnerFlagRefusals() {
  it.each([
    { prefix: ['run', '--priority', 'P0', '--'], flag: '--priority' },
    { prefix: ['run', '--light', '--light', '--'], flag: '--light' },
    { prefix: ['--wait-s', '--'], flag: '--wait-s' },
    { prefix: ['run', '--static', '--'], flag: '--static' },
    { prefix: ['run', '-x', '--'], flag: '-x' },
    { prefix: ['run', '--light', '-x', '--'], flag: '-x' },
    { prefix: ['run', 'task', '--verbose', '--'], flag: 'task' },
  ])('refuses unsupported launcher flags before taking the lock: $prefix', async ({ prefix, flag }) => {
    const root = tempRoot('runner-refused-flag'), marker = join(root, 'ran')
    const result = await runner([...prefix, process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`], root)
    expect(result.status).toBe(2)
    expect(result.stderr).toContain(`unsupported flag: ${flag}`)
    expect(result.stderr).toContain('accepted forms: <command> [args...], run [--light] -- <command> [args...], [--light] -- <command> [args...]')
    expect(result.stderr.trim().split('\n')).toHaveLength(1)
    expect(existsSync(marker)).toBe(false)
    expect(existsSync(join(root, 'lock.d'))).toBe(false)
    expect(existsSync(join(root, 'queue.d'))).toBe(false)
  })
}

describe('package gate lease boundary', () => {
  it.each([['test', 'vitest'], ['test --blocking', 'release-blocking-tests.mjs']])('forwards selection arguments through %s', (variant, finalCommand) => {
    const calls: string[][] = []
    const runtime = { ...process, argv: ['/node', '/script', ...variant!.split(' '), 'selected.test.ts'] }
    moduleSandbox({ 'node:child_process': { spawnSync: (command: string, args: string[]) => { calls.push([command, ...args]); return { status: 0 } } },
      '../../plugin/bin/lib/suite-lock.mjs': { spawnNeedsShell: () => false } }, { process: runtime })
      .load(join(ROOT, 'toolkit/scripts/script-gates.mjs'))
    const last = calls.at(-1)?.join(' ') ?? ''
    expect(last).toContain(finalCommand)
    expect(last).toContain('selected.test.ts')
  })
})

// The command-line entry awaits at top level, which makes moduleSandbox isolate the module's microtask queue: certify()
// would then never resume after its first await. The entry never runs here, so its await is dropped from the loaded source.
function certificationSource(file: string) {
  return readFileSync(file, 'utf8').replace('process.exitCode = await certify(', 'process.exitCode = certify(')
}

function certification() {
  return moduleSandbox({ 'node:fs': { mkdirSync, readFileSync, writeFileSync }, 'node:os': {},
    'node:child_process': { spawn: forbidden }, '../../plugin/bin/lib/suite-lock.mjs': lib,
    '../../plugin/bin/lib/host/entry-guard.mjs': { isInvokedDirectly: () => false },
    '../../plugin/bin/lib/host/suite-lock-host.mjs': {},
  }, { ...library.globals, process }, certificationSource).load(join(ROOT, 'toolkit/scripts/release-certify.mjs')) as {
    certify: (options: object) => Promise<number>
    sampleLoad: (options: object) => { load: number | null; source: string; capacity: number }
  }
}

describe('certification admission receipt', () => {
  it('refuses high load and records start and end under its exclusive lease', async () => {
    const root = tempRoot('cert-load'), toolkit = join(root, 'toolkit')
    mkdirSync(toolkit)
    const code = await settle(certification().certify({ root: toolkit, lockRoot: join(root, 'locks'), gates: [], probe: () => ({ load: 10, capacity: 2, source: '/proc/loadavg' }) }))
    expect(code).toBe(75)
    const receipt = JSON.parse(readFileSync(join(root, '.lane', 'certifications', readdirSync(join(root, '.lane', 'certifications'))[0]!), 'utf8'))
    expect(receipt).toMatchObject({ exit: 75, start: { load: 10, capacity: 2 }, end: { load: 10, capacity: 2 } })
    expect(receipt.admission).toContain('refused: load')
  })
  it('labels unsupported load unavailable instead of claiming zero', () => {
    const { sampleLoad } = certification()
    expect(sampleLoad({ platform: 'win32', cores: () => 8, osLoad: () => [0, 0, 0] })).toMatchObject({ load: null, source: 'unavailable', capacity: 8 })
    expect(sampleLoad({ platform: 'linux', cores: () => 8, read: () => '' })).toMatchObject({ load: null, source: 'unavailable', capacity: 8 })
    expect(sampleLoad({ platform: 'darwin', cores: () => 8, osLoad: () => [null, 0, 0] })).toMatchObject({ load: null, source: 'unavailable', capacity: 8 })
  })
})

function virtualShellDecision() {
  return sourceFunctions(join(ROOT, 'plugin/bin/lib/suite-lock.mjs'), [
    'spawnNeedsShell', 'resolveWindowsExecutable', 'windowsExecutableInDirectories',
  ], { path, process: { platform: 'linux', env: {} }, WINDOWS_SHELL_EXTENSIONS: new Set(['.cmd', '.bat']),
    hasWindowsPath: (name: string) => name.includes('/') || name.includes('\\'), statSync: forbidden,
  })
}

describe('spawn shell decision (Windows shims only)', () => {
  it('never asks for a shell off Windows, whatever the executable', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      expect(lib.spawnNeedsShell('pnpm.cmd', { platform })).toBe(false)
      expect(lib.spawnNeedsShell('pnpm', { platform })).toBe(false)
      expect(lib.spawnNeedsShell(process.execPath, { platform })).toBe(false)
    }
  })
  it('asks for a shell on Windows only for a .cmd or .bat shim', () => {
    const platform = 'win32' as const
    expect(lib.spawnNeedsShell('pnpm.cmd', { platform })).toBe(true)
    expect(lib.spawnNeedsShell('C:\\tools\\opencode.CMD', { platform })).toBe(true)
    expect(lib.spawnNeedsShell('run.bat', { platform })).toBe(true)
    expect(lib.spawnNeedsShell('node.exe', { platform })).toBe(false)
    expect(lib.spawnNeedsShell('C:\\Program Files\\nodejs\\node.exe', { platform })).toBe(false)
    expect(lib.spawnNeedsShell('C:\\tools\\runner.mjs', { platform })).toBe(false)
  })
  registerWindowsResolution()
})

function registerWindowsResolution() {
  it('resolves a bare Windows name through PATHEXT and shells only when it lands on a shim', () => {
    const platform = 'win32' as const
    expect(virtualShellDecision().spawnNeedsShell('opencode', { platform, resolve: () => 'C:\\npm\\opencode.cmd' })).toBe(true)
    expect(virtualShellDecision().spawnNeedsShell('node', { platform, resolve: () => 'C:\\nodejs\\node.exe' })).toBe(false)
    expect(virtualShellDecision().spawnNeedsShell('nowhere', { platform, resolve: () => null })).toBe(false)
  })
  it('reads PATH and PATHEXT in order when resolving a bare name', () => {
    const seen: string[] = []
    const needsShell = virtualShellDecision().spawnNeedsShell('tool', { platform: 'win32',
      env: { PATH: ['/a', '/b'].join(delimiter), PATHEXT: '.EXE;.CMD' },
      exists: (candidate: string) => { seen.push(candidate); return candidate === join('/b', 'tool.CMD') },
    })
    expect(needsShell).toBe(true)
    expect(seen[0]).toBe(join('/a', 'tool.EXE'))
    expect(seen.length).toBeGreaterThan(1)
  })
  it('resolves an extensionless Windows path against PATHEXT', () => {
    const seen: string[] = []
    const needsShell = virtualShellDecision().spawnNeedsShell('C:\\tools\\opencode', {
      platform: 'win32', env: { PATHEXT: '.EXE;.CMD' }, exists: (candidate: string) => { seen.push(candidate); return candidate.endsWith('.CMD') },
    })
    expect(needsShell).toBe(true)
    expect(seen).toEqual(['C:\\tools\\opencode.EXE', 'C:\\tools\\opencode.CMD'])
  })
  it('refuses Windows shim arguments that cmd.exe would re-parse', () => {
    expect(lib.windowsShimArgumentRefusal(['C:\\tools\\tool.cmd', 'safe & whoami'], { platform: 'win32' })).toContain('unsafe Windows shim argument')
    expect(lib.windowsShimArgumentRefusal(['C:\\tools\\tool.bat', 'say "hello"'], { platform: 'win32' })).toContain('unsafe Windows shim argument')
    expect(lib.windowsShimArgumentRefusal(['C:\\tools\\tool.cmd', '--reporter=dot'], { platform: 'win32' })).toBeNull()
  })
}

describe('suite lock no-progress budget', () => {
  registerVirtualQueueProgress()
  registerVirtualHeadProgress()
  registerVirtualTimeouts()
  registerVirtualExclusion()
  registerVirtualReclaimBounds()
  registerVirtualWindowsExclusion()
  registerAbandonedReclaim()
  registerTicketOwnership()
})

function registerVirtualQueueProgress() {
  it('keeps an advancing exclusive ticket past its total wait budget', async () => {
    const root = tempRoot('progress'), order: string[] = [], positions: string[] = []
    const holder = await acquireSuiteLock({ root, argv: ['H'] }); order.push('H')
    const peers = [1, 2, 3].map((number) => acquireSuiteLock({ root, argv: [`W${number}`], pollMs: 30 }).then(async (lease: unknown) => {
      order.push(`W${number}`)
      await new Promise((resolve) => setTimeout(resolve, 1250))
      releaseSuiteLock(lease)
    }))
    await vi.advanceTimersByTimeAsync(0)
    const pending = acquireSuiteLock({ root, argv: ['T'], pollMs: 30, noticeMs: 30, waitS: 2.5, onWait: (line: string) => positions.push(line) })
    await vi.advanceTimersByTimeAsync(0)
    expect(positions.at(-1)).toContain('position 4 of 4')
    const releasedAt = performance.now()
    releaseSuiteLock(holder)
    const target = await settle(pending, 5000); order.push('T')
    await Promise.all(peers)
    expect(performance.now() - releasedAt, 'target waited more than a full budget while advancing').toBeGreaterThan(3500)
    expect(order).toEqual(['H', 'W1', 'W2', 'W3', 'T'])
    for (const position of [4, 3, 2, 1]) expect(positions.join('\n')).toContain(`position ${position} of`)
    releaseSuiteLock(target)
  })
  it('counts reaching the head on an immediate retry as progress', async () => {
    const root = tempRoot('head-on-retry')
    mkdirSync(join(root, 'lock.d'))
    writeFileSync(join(root, 'lock.d', 'holder.json'), JSON.stringify({ pid: 2_147_483_647, argv: ['dead'], startedAt: new Date().toISOString(), pidNamespace: null }))
    let slowed = false
    const beforeReclaimRemoval = () => {
      if (slowed) return
      slowed = true
      vi.setSystemTime(Date.now() + 1200)
    }
    const lease = await settle(acquireSuiteLock({ root, waitS: 1, staleS: 5, pollMs: 30, insideSandbox: false, beforeReclaimRemoval })) as Lease
    expect(slowed).toBe(true)
    expect(lease.holder.pid).toBe(process.pid)
    releaseSuiteLock(lease)
  })
}

function registerVirtualHeadProgress() {
  it('keeps the head ticket at position 1 past waitS until its holder releases', async () => {
    const root = tempRoot('head-progress'), holder = await acquireSuiteLock({ root, argv: ['H'] }), waitS = 1
    const positions: string[] = []
    const started = performance.now()
    let acquired = false
    const target = acquireSuiteLock({ root, argv: ['T'], pollMs: 30, noticeMs: 30, waitS, staleS: 60,
      onWait: (line: string) => positions.push(line) }).then((lease: unknown) => { acquired = true; return lease })
    await vi.advanceTimersByTimeAsync(1100)
    expect(positions.join('\n')).toContain('position 1 of 1')
    expect(performance.now() - started, 'head witness must measure more than the configured waitS').toBeGreaterThan(waitS * 1000)
    expect(queueRecords(root), 'head ticket remains present after waitS').toHaveLength(1)
    expect(acquired, 'head still waits at position 1').toBe(false)
    releaseSuiteLock(holder)
    const lease = await settle(target, 100)
    expect(acquired).toBe(true)
    releaseSuiteLock(lease)
  })
  it('keeps the head budget when a light ticket passes the head after waitS', async () => {
    const root = tempRoot('head-passed'), holder = await acquireSuiteLock({ root, argv: ['H'] })
    const pending = acquireSuiteLock({ root, waitS: 0.5, staleS: 6, pollMs: 30, argv: ['T'] }).then(
      (lease: unknown) => { releaseSuiteLock(lease); return 'acquired' },
      (error: { code?: string }) => error.code ?? 'error',
    )
    await vi.advanceTimersByTimeAsync(1100)
    const light = seedTicket(root, 3, liveRecord({ argv: ['light'], light: true }))
    await vi.advanceTimersByTimeAsync(700)
    rmSync(light); rmSync(light.replace(/\.json$/, '.ticket'))
    releaseSuiteLock(holder)
    expect(await settle(pending, 100)).toBe('acquired')
  })
}

describe('suite lock fail-fast budget', () => registerFailFast())

function registerFailFast() {
  it('keeps --wait-s 0 fail-fast at the head of the queue', async () => {
    const root = tempRoot('zero-wait-head'), holder = await acquireSuiteLock({ root, argv: ['H'] })
    const firstAttempt = new AbortController()
    let headAttempts = 0
    const beforeAcquire = () => { headAttempts += 1; firstAttempt.abort() }
    const error = await acquireSuiteLock({ root, waitS: 0, pollMs: 30, signal: firstAttempt.signal, beforeAcquire }).catch((cause: Error & { code?: string }) => cause)
    expect(error).toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    expect(headAttempts).toBeGreaterThan(0)
    releaseSuiteLock(holder)
  })
}

function registerVirtualTimeouts() {
  it('times out a stuck non-head and a stuck head, naming the live holder', async () => {
    const root = tempRoot('stuck'), holder = await acquireSuiteLock({ root, argv: ['live-holder'] })
    const pending = acquireSuiteLock({ root, waitS: 1, staleS: 2.4, pollMs: 30, argv: ['ahead'] }).catch((cause: Error) => cause)
    await vi.advanceTimersByTimeAsync(0)
    expect(queueRecords(root)).toHaveLength(1)
    const result = acquireSuiteLock({ root, waitS: 1, staleS: 1.4, pollMs: 30 }).catch((cause: Error) => cause)
    await vi.advanceTimersByTimeAsync(1000)
    const error = await result
    expect(error).toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT', holder: { pid: process.pid } })
    expect(error.message).toContain(`holder pid ${process.pid} (live-holder)`)
    expect(error.message).toContain('no queue progress for')
    expect(error.message).toContain('position 2 of 2')
    expect(readSuiteLock({ root }).holder?.leaseId, 'timing out must not steal the live lease').toBe(holder.holder.leaseId)
    await vi.advanceTimersByTimeAsync(1400)
    const headError = await pending
    expect(headError.message).toContain(`holder pid ${process.pid} (live-holder)`)
    expect(headError.message).toContain('no queue progress for')
    expect(headError.message).toContain('position 1 of')
    releaseSuiteLock(holder)
  })
  it('times out naming a dead holder whose foreign PID cannot be judged inside a sandbox', async () => {
    const root = tempRoot('foreign-stuck')
    mkdirSync(join(root, 'lock.d'))
    const holder = { pid: 2_147_483_647, argv: ['foreign-holder'], startedAt: new Date().toISOString(), pidNamespace: 'pid:[4026531836]' }
    writeFileSync(join(root, 'lock.d', 'holder.json'), JSON.stringify(holder))
    const pending = acquireSuiteLock({ root, insideSandbox: true, pidNamespace: 'pid:[4026532999]', waitS: 0.4, staleS: 0.7, pollMs: 30 }).catch((cause: Error) => cause)
    const error = await settle(pending, 700) as Error
    expect(error).toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT', holder })
    expect(error.message).toContain('holder pid 2147483647 (foreign-holder)')
    expect(error.message).toContain('no queue progress for')
    expect(existsSync(join(root, 'lock.d', 'holder.json'))).toBe(true)
  })
}

function registerVirtualExclusion() {
  it('never reclaims a live POSIX holder on elapsed time when its PID namespace is foreign', async () => {
    const root = tempRoot('excl-bound')
    await acquireSuiteLock({ root })
    const hourAgo = new Date(Date.now() - 3_600_000)
    utimesSync(join(root, 'lock.d'), hourAgo, hourAgo)
    const sandboxView = { root, pidNamespace: 'pid:[4026532999]', insideSandbox: true, waitS: 0.2, staleS: 0.2, pollMs: 10 }
    await settle(expect(acquireSuiteLock(sandboxView)).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' }), 200)
    const windowsView = { ...sandboxView, platform: 'win32' }
    await settle(expect(acquireSuiteLock(windowsView)).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' }), 200)
    await settle(expect(acquireSuiteLock({ ...sandboxView, staleS: 0.3 })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' }), 300)
    expect(readSuiteLock({ root }).holder?.pid).toBe(process.pid)
  })
  it('only the head of the queue reclaims a dead holder', async () => {
    const root = tempRoot('excl-head-only')
    mkdirSync(join(root, 'lock.d'))
    const dead = { pid: 2_147_483_647, argv: ['dead'], cwd: '/', startedAt: new Date().toISOString(), platform: process.platform, pidNamespace: null, startTime: null }
    writeFileSync(join(root, 'lock.d', 'holder.json'), JSON.stringify(dead))
    seedTicket(root, 1, { ...dead, pid: process.pid, argv: ['head'] })
    await settle(expect(acquireSuiteLock({ root, waitS: 0.3, pollMs: 10, insideSandbox: false })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' }), 300)
    expect(JSON.parse(readFileSync(join(root, 'lock.d', 'holder.json'), 'utf8')).argv).toEqual(['dead'])
  })
}

function registerVirtualReclaimBounds() {
  it('reclaims a half-created lock.d (no valid holder.json) after its bound, and not before', async () => {
    const young = tempRoot('excl-half-young')
    mkdirSync(join(young, 'lock.d'))
    const now = new Date(); utimesSync(join(young, 'lock.d'), now, now)
    await settle(expect(acquireSuiteLock({ root: young, waitS: 0.2, staleS: 0.2, pollMs: 10 })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' }), 200)
    const old = tempRoot('excl-half-old')
    mkdirSync(join(old, 'lock.d')); writeFileSync(join(old, 'lock.d', 'holder.json'), '{"truncat')
    const twoMinutesAgo = new Date(Date.now() - 120_000)
    utimesSync(join(old, 'lock.d'), twoMinutesAgo, twoMinutesAgo)
    const lease = await settle(acquireSuiteLock({ root: old, waitS: 2, pollMs: 10 })) as Lease
    expect(lease.holder.pid).toBe(process.pid)
    releaseSuiteLock(lease)
  })
  it('reclaims a silent foreign-namespace ticket from the host even while its namespace is populated', async () => {
    const root = tempRoot('foreign-silent')
    seedTicket(root, 1, liveRecord({ pid: 7, pidNamespace: 'pid:[4026532999]' }), 180_000)
    expect(await timesOut({ root, pidNamespace: 'pid:[4026531836]', namespaceHasProcesses: () => true })).toBe('acquired')
  })
  it('keeps a recently beating ticket whatever the newcomer\'s wait or stale bound, in every view', async () => {
    const sandboxView = tempRoot('foreign-fresh')
    seedTicket(sandboxView, 1, liveRecord({ pid: 7, pidNamespace: 'pid:[4026531836]' }), 500)
    expect(await timesOut({ root: sandboxView, pidNamespace: 'pid:[4026532999]', insideSandbox: true, waitS: 0.2 })).toBe('WT_SUITE_LOCK_TIMEOUT')
    const windows = tempRoot('windows-fresh')
    seedTicket(windows, 1, liveRecord({ platform: 'win32' }), 10_000)
    expect(await timesOut({ root: windows, platform: 'win32', pidNamespace: null, staleS: 1 })).toBe('WT_SUITE_LOCK_TIMEOUT')
  })
}

function registerVirtualWindowsExclusion() {
  it('on win32 reclaims an old holder only when its PID names a newer process, and keeps a younger or still-running one', async () => {
    const view = { platform: 'win32', insideSandbox: false, pidNamespace: null, staleS: 60, pollMs: 10 }
    const table = (pid: number, startTime: number) => ({ readProcessSnapshot: () => ({ supported: true, processes: [{ pid, startTime }] }) })
    const young = tempRoot('excl-win-young'), youngHolder = await acquireSuiteLock({ root: young, argv: ['young'] })
    const youngAt = Date.parse(youngHolder.holder.startedAt)
    await expect(acquireSuiteLock({ root: young, ...view, waitS: 0, hostAdapter: table(process.pid, youngAt + 60_000) })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    expect(readSuiteLock({ root: young }).holder?.leaseId).toBe(youngHolder.holder.leaseId)
    const old = tempRoot('excl-win-old'), oldHolder = await acquireSuiteLock({ root: old, argv: ['old'] })
    const oldAt = Date.parse(oldHolder.holder.startedAt), twoMinutesAgo = new Date(Date.now() - 120_000)
    utimesSync(join(old, 'lock.d'), twoMinutesAgo, twoMinutesAgo)
    await expect(acquireSuiteLock({ root: old, ...view, waitS: 0, hostAdapter: table(process.pid, oldAt - 1000) })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    expect(readSuiteLock({ root: old }).holder?.leaseId).toBe(oldHolder.holder.leaseId)
    const lease = await settle(acquireSuiteLock({ root: old, ...view, waitS: 5, now: () => Date.now() + 60_000, hostAdapter: table(process.pid, oldAt + 60_000) })) as Lease
    expect(lease.holder.pid).toBe(process.pid)
    expect(lease.holder.leaseId).not.toBe(oldHolder.holder.leaseId)
    releaseSuiteLock(lease)
  })
}

function registerAbandonedReclaim() {
  it('times out on schedule behind an abandoned reclaim.d, and reclaims one older than its bound', async () => {
    const seedStaleHolder = (root: string, reclaimAgeMs: number) => {
      mkdirSync(join(root, 'lock.d'), { recursive: true })
      writeFileSync(join(root, 'lock.d', 'holder.json'), JSON.stringify(liveRecord({ pid: 2_147_483_647 })))
      mkdirSync(join(root, 'reclaim.d'))
      const then = new Date(Date.now() - reclaimAgeMs)
      utimesSync(join(root, 'reclaim.d'), then, then)
    }
    const fresh = tempRoot('reclaim-fresh')
    seedStaleHolder(fresh, 0)
    expect(await timesOut({ root: fresh })).toBe('WT_SUITE_LOCK_TIMEOUT')
    expect(existsSync(join(fresh, 'reclaim.d')), 'a fresh reclaim mutex must survive the timeout').toBe(true)
    const abandoned = tempRoot('reclaim-abandoned')
    seedStaleHolder(abandoned, 120_000)
    expect(await timesOut({ root: abandoned, waitS: 2 })).toBe('acquired')
  })
}

function registerTicketOwnership() {
  it('never returns a number whose record another waiter already published', () => {
    const root = tempRoot('ticket-owner'), queue = join(root, 'queue.d')
    const theirs = seedTicket(root, 1, liveRecord({ argv: ['theirs'] }))
    rmSync(theirs.replace(/\.json$/, '.ticket'))
    let stale = true
    const list = (dir: string) => {
      if (stale) { stale = false; return { markers: [], records: [] } }
      const names = readdirSync(dir)
      const numbers = (suffix: string) => names.filter((name) => name.endsWith(suffix)).map((name) => Number(name.slice(0, 16)))
      return { markers: numbers('.ticket'), records: numbers('.json') }
    }
    const queueModule = library.load('lib/host/suite-lock-queue.mjs')
    const mine = queueModule.takeTicket(queue, liveRecord({ argv: ['mine'] }), { list })
    expect(mine).not.toBe(1)
    expect(JSON.parse(readFileSync(theirs, 'utf8')).argv).toEqual(['theirs'])
    expect(JSON.parse(readFileSync(join(queue, `${String(mine).padStart(16, '0')}.json`), 'utf8')).argv).toEqual(['mine'])
  })
  it('prunes allocation markers only below the lowest live ticket', () => {
    const root = tempRoot('ticket-prune'), queue = join(root, 'queue.d')
    seedTicket(root, 1, liveRecord())
    writeFileSync(join(queue, `${String(300).padStart(16, '0')}.ticket`), '')
    expect(library.load('lib/host/suite-lock-queue.mjs').takeTicket(queue, liveRecord())).toBe(301)
    expect(existsSync(join(queue, `${String(1).padStart(16, '0')}.ticket`)), 'marker of a live ticket survives').toBe(true)
  })
}
