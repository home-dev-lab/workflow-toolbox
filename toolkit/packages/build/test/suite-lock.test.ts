import { HOOK_SPAWN_TIMEOUT_MS, spawn, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { competitorArgs, POSIX_STALENESS } from './helpers/suite-lock-platform.js'
import { hermeticPath } from './helpers/hermetic-path.js'
// @ts-expect-error ESM test module linker
import { sourceFunctions } from '../../../test-support/source-functions.mjs'
import path from 'node:path'
import { acquireTestSuiteLock as acquireSuiteLock, suiteLockEnv } from './helpers/suite-lock-env.js'
import { probePty, PTY_HELPER_SCRIPT, ptyUnavailableReason, spawnDiagnostics } from './helpers/environment-guards.js'
// @ts-expect-error Plain ESM test-support script has no TypeScript declarations.
import { spawnHeld, stopHeld } from '../../../test-support/held-processes.mjs'
// @ts-expect-error Node script under toolkit/scripts/
import * as certification from '../../../scripts/release-certify.mjs'
const { certify, sampleLoad } = certification
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { acquireSuiteLock as acquireAmbientSuiteLock, formatSuiteLockHolder, hasSuiteLeaseAsync, readSuiteLock, releaseSuiteLock, spawnNeedsShell, windowsShimArgumentRefusal } from '../../../../plugin/bin/lib/suite-lock.mjs'

// The FIFO fixture has four sequential queue witnesses, followed by cleanup.
const CONTAINMENT_TEST_BUDGET_MS = HOOK_SPAWN_TIMEOUT_MS * 4 + 5000
const HEAD_READINESS_CEILING_MS = HOOK_SPAWN_TIMEOUT_MS
const HEAD_OBSERVATION_CEILING_MS = HOOK_SPAWN_TIMEOUT_MS
const HEAD_TEARDOWN_BUDGET_MS = 5000
// Holder readiness, ticket readiness, elapsed-budget witness, exit publication, then reaping.
const HEAD_TEST_BUDGET_MS = HEAD_READINESS_CEILING_MS * 2 + HEAD_OBSERVATION_CEILING_MS + HOOK_SPAWN_TIMEOUT_MS + HEAD_TEARDOWN_BUDGET_MS
// Five queue publications (holder, three peers, target), then child completion and reaping.
const ADVANCING_TEST_BUDGET_MS = HOOK_SPAWN_TIMEOUT_MS * 6 + HEAD_TEARDOWN_BUDGET_MS
const GATE_BOOTSTRAP_CEILING_MS = 12_000
const GATE_BOOTSTRAP_TEST_BUDGET_MS = GATE_BOOTSTRAP_CEILING_MS + HEAD_TEARDOWN_BUDGET_MS
const INHERITED_CLI_TEST_BUDGET_MS = HOOK_SPAWN_TIMEOUT_MS + HEAD_TEARDOWN_BUDGET_MS

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const CLI = join(ROOT, 'plugin/bin/wt-suite-lock.mjs')
const RUNNER = process.env.WT_SUITE_LOCK_RUNNER_TEST_PATH ?? join(ROOT, 'plugin/bin/wt-suite-lock-run.mjs')
const roots: string[] = []
// Same probe as wt-lane-launcher.test.ts: the ubuntu-latest GitHub runner in cross-os run
// 36238137992 had no working zsh, so an unconditional spawn returned status: null (spawn error,
// never a real exit code) — `expected null to be 7`. Gate on the same real-zsh probe and name why.
const ZSH_WORKS = process.platform !== 'win32' && spawnSync('zsh', ['--version'], { stdio: 'ignore' }).status === 0
const PTY_UNAVAILABLE = probePty({ PATH: hermeticPath([]) })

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
    expect(probePty({}, platform, start)).toBeNull()
    expect(start).toHaveBeenCalledExactlyOnceWith('python3', [
      '-c', PTY_HELPER_SCRIPT, process.execPath, '-e', expect.stringContaining('/dev/tty'),
    ], { env: {}, encoding: 'utf8', timeout: 5000 })
  })

  it('declares the missing POSIX capability on Windows without spawning python3', () => {
    const start = vi.fn()
    expect(probePty({}, 'win32', start)).toContain('POSIX PTY')
    expect(start).not.toHaveBeenCalled()
  })
})

// Each child exits by itself at once; this cap only stops a helper that never returns, so it sits above
// the fixed-wait census threshold rather than racing a slow host.
const HELPER_HANG_CAP_MS = 15_000

describe('PTY helper execution', () => {
  it.for([
    { name: 'preserves exit status 3', child: 'process.exit(3)', status: 3, output: '' },
    { name: 'relays child output', child: 'process.stdout.write("PTY OUTPUT")', status: 0, output: 'PTY OUTPUT' },
    { name: 'maps a child signal to status 1', child: 'process.kill(process.pid, "SIGTERM")', status: 1, output: '' },
  ])('$name', { timeout: 2 * HELPER_HANG_CAP_MS + 5000 }, ({ child, status, output }, { skip }) => {
    if (process.platform === 'win32') skip('POSIX forkpty is unavailable on Windows')
    const env = { PATH: hermeticPath([]) }
    const python = spawnSync('python3', ['--version'], { env, encoding: 'utf8', timeout: HELPER_HANG_CAP_MS })
    if ((python.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') skip('python3 is unavailable: ENOENT')
    expect(python.status, spawnDiagnostics(python)).toBe(0)
    const result = spawnSync('python3', ['-c', PTY_HELPER_SCRIPT, process.execPath, '-e', child], {
      env, encoding: 'utf8', timeout: HELPER_HANG_CAP_MS,
    })
    expect(result.status, spawnDiagnostics(result)).toBe(status)
    expect(result.stdout).toBe(output)
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(tag: string): string {
  const root = mkdtempSync(join(tmpdir(), `wt-suite-lock-${tag}-`))
  roots.push(root)
  return root
}

function cli(args: string[], root: string, extraEnv: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: suiteLockEnv(root, { PATH: hermeticPath([]), ...extraEnv }),
  })
}

function runner(args: string[], root: string, extraEnv: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [RUNNER, ...args], {
    encoding: 'utf8',
    env: suiteLockEnv(root, { PATH: hermeticPath([]), ...extraEnv }),
  })
}

// Held: the runner's own child stays in its process group, so stopping the runner stops that child too.
function runAsync(args: string[], root: string) {
  const child = spawnHeld(process.execPath, [CLI, ...args], {
    env: suiteLockEnv(root, { PATH: hermeticPath([]) }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr!.on('data', (chunk: Buffer) => { stderr += String(chunk) })
  return { child, stderr: () => stderr, done: new Promise<number | null>((resolve) => child.once('exit', resolve)) }
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH' }
}

async function waitFor(predicate: () => boolean, timeoutMs: number = HOOK_SPAWN_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for fixture state: ${predicate}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('suite lock library', () => {
  registerLibraryJournal()
  registerLibraryBasics()
  registerLibraryReclaim()
  registerLibraryPublication()
  registerLibraryIdentity()
})

function registerLibraryJournal() {
  it('records declared metadata and served duration in the lease journal', async () => {
    const root = tempRoot('rank-journal')
    const lease = await acquireSuiteLock({ root, project: 'alpha', size: 'M' })
    releaseSuiteLock(lease, { served: true, exit: 0, heldMs: 123.456 })
    const events = readFileSync(join(root, 'journal.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    expect(events[0]).toMatchObject({ project: 'alpha', size: 'M', tier: 2 })
    expect(events[2]).toMatchObject({ served: true, heldMs: 123.456 })
  })
}

function registerLibraryBasics() {
  it('recognizes a matching marker while held, and refuses it once the holder is gone', async () => {
    const root = tempRoot('inherited-identity')
    const lease = await acquireSuiteLock({ root })
    const env = { ...process.env, PATH: hermeticPath([]), WT_SUITE_LOCK_PRIORITY: undefined, WT_SUITE_LOCK_LONG_HOLD_S: undefined, WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: `${root}|${lease.holder.leaseId}` }
    try {
      expect(await hasSuiteLeaseAsync(env)).toBe(true)
    } finally { releaseSuiteLock(lease) }
    await expect(hasSuiteLeaseAsync(env)).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_UNAVAILABLE' })
  })

  it('writes the holder shape and gives the lock to a waiter after release', async () => {
    const root = tempRoot('handoff')
    const first = await acquireSuiteLock({ root, argv: ['pnpm', 'test'] })
    expect(readSuiteLock({ root }).holder).toEqual({
      journal: first.journal.base,
      leaseId: expect.any(String),
      level: 1,
      project: expect.any(String), size: 'L',
      pid: process.pid,
      argv: ['pnpm', 'test'],
      cwd: process.cwd(),
      startedAt: expect.any(String),
      startedUptimeMs: expect.any(Number),
      bootId: process.platform === 'linux' ? expect.stringMatching(/^[a-f0-9-]+$/) : null,
      platform: process.platform,
      pidNamespace: process.platform === 'linux' ? expect.stringMatching(/^pid:\[\d+\]$/) : null,
      startTime: process.platform === 'linux' ? expect.any(Number) : null,
    })
    let acquired = false
    const secondPromise = acquireSuiteLock({ root, pollMs: 10, noticeMs: 10, waitS: 1 }).then((lease: unknown) => { acquired = true; return lease })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(acquired).toBe(false)
    expect(releaseSuiteLock(first)).toBe(true)
    const second = await secondPromise
    expect(releaseSuiteLock(second)).toBe(true)
  })
}

function registerLibraryReclaim() {
  it('reclaims a holder whose pid is dead', async () => {
    const root = tempRoot('stale')
    const lock = join(root, 'lock.d')
    const seeded = await acquireSuiteLock({ root })
    writeFileSync(join(lock, 'holder.json'), `${JSON.stringify({ ...seeded.holder, pid: 2_147_483_647 })}\n`)
    const replacement = await acquireSuiteLock({ root, waitS: 0.1, pollMs: 10 })
    expect(replacement.holder.pid).toBe(process.pid)
    expect(releaseSuiteLock(replacement)).toBe(true)
  })

  it('reclaims a lock.d whose holder was never published, after its grace', async () => {
    const root = tempRoot('unpublished')
    mkdirSync(join(root, 'lock.d'), { recursive: true })
    const old = new Date(Date.now() - 61_000)
    utimesSync(join(root, 'lock.d'), old, old)
    const lease = await acquireSuiteLock({ root, waitS: 0.5, pollMs: 5 })
    expect(lease.holder.pid).toBe(process.pid)
    releaseSuiteLock(lease)
  })

  it('keeps a lock.d whose holder is still being published', async () => {
    const root = tempRoot('publishing')
    mkdirSync(join(root, 'lock.d'), { recursive: true })
    await expect(acquireSuiteLock({ root, waitS: 0.2, staleS: 0.2, pollMs: 5 })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    expect(existsSync(join(root, 'lock.d'))).toBe(true)
  })
}

function registerLibraryPublication() {
  it('does not delete a replacement holder that wins the publication race', async () => {
    const root = tempRoot('publish-replaced')
    const lockDir = join(root, 'lock.d')
    const replacement = { pid: process.pid, argv: ['replacement'], startedAt: new Date().toISOString() }
    let replaced = false
    // Windows uses staleS as the head wait budget and, past it, reads the real process table; fail fast so neither applies.
    await expect(acquireSuiteLock({ root, waitS: process.platform === 'win32' ? 0 : 0.2, staleS: process.platform === 'win32' ? 2 : 0.2, pollMs: 10, beforePublish: () => {
      if (replaced) return
      replaced = true
      rmSync(lockDir, { recursive: true })
      mkdirSync(lockDir)
      writeFileSync(join(lockDir, 'holder.json'), JSON.stringify(replacement))
    } })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    expect(replaced).toBe(true)
    expect(JSON.parse(readFileSync(join(lockDir, 'holder.json'), 'utf8'))).toEqual(replacement)
  })

  it('aborts before and immediately after publishing without leaving a lock', async () => {
    for (const afterPublish of [false, true]) {
      const root = tempRoot(`abort-${afterPublish}`)
      let reads = 0
      const signal = { get aborted() { reads += 1; return afterPublish ? reads >= 2 : true }, addEventListener() {}, removeEventListener() {} }
      await expect(acquireSuiteLock({ root, signal })).rejects.toMatchObject({ code: 'ABORT_ERR' })
      expect(existsSync(join(root, 'lock.d'))).toBe(false)
    }
  })
}

function registerLibraryIdentity() {
  it('uses leaseId so a late release cannot remove a same-millisecond replacement', async () => {
    const root = tempRoot('lease-id')
    const startedAt = '2026-09-27T00:00:00.000Z'
    const first = await acquireSuiteLock({ root, startedAt })
    rmSync(first.lockDir, { recursive: true })
    const second = await acquireSuiteLock({ root, startedAt })
    expect(releaseSuiteLock(first)).toBe(false)
    expect(readSuiteLock({ root }).holder?.leaseId).toBe(second.holder.leaseId)
    releaseSuiteLock(second)
  })

  it('sanitises untrusted holder fields and caps argv elements', () => {
    const output = formatSuiteLockHolder({ pid: '1\nX', argv: ['pnpm', `test\n\u001b[31mFAKE holder pid 1\u202e${'x'.repeat(100)}`], startedAt: 'bad' })
    expect(output).toContain('holder pid unknown')
    expect(output).not.toMatch(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u)
    expect(output).toContain('...)')
  })
}

describe('suite lock default environment', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it.each(['holder shape', 'status display'])('keeps the default %s at P1 under ambient P0 and other lock settings', async (scenario) => {
    const root = tempRoot('ambient-default')
    const foreign = tempRoot('ambient-foreign')
    const pollution = {
      WT_SUITE_LOCK_PRIORITY: 'P0', WT_SUITE_LOCK_DIR: foreign, WT_SUITE_LOCK_BROKER: join(foreign, 'missing.sock'),
      WT_SUITE_LEASE: `${foreign}|missing`, WT_SUITE_LOCK_LONG_HOLD_S: '0', WT_SUITE_LOCK_LIGHT_HOLD_S: '0',
      WT_SUITE_LOCK_CMD: join(foreign, 'missing-command'), WT_SUITE_LOCK_STATIC_LANE: '1', WT_SUITE_LOCK: '0',
      WT_SUITE_LOCK_WAIT_S: 'invalid',
    }
    for (const [key, value] of Object.entries(pollution)) vi.stubEnv(key, value)
    const lease = await acquireSuiteLock({ root, argv: ['pnpm', 'test'] })
    try {
      if (scenario === 'holder shape') expect(readSuiteLock({ root }).holder).toMatchObject({ level: 1 })
      else expect(cli(['status'], root).stdout).toMatch(/, P1\n$/)
      const status = cli(['status', '--json'], root)
      expect(status.status, status.stderr).toBe(0)
      expect(JSON.parse(status.stdout)).toMatchObject({ holder: { level: 1 }, longHoldBoundS: 3600, lightHoldBoundS: 600 })
      expect(existsSync(join(foreign, 'lock.d'))).toBe(false)
    } finally { releaseSuiteLock(lease) }
  })

  it('honours a deliberately set ambient P0 in the direct API without an env option', async () => {
    const root = tempRoot('ambient-priority')
    vi.stubEnv('WT_SUITE_LOCK_PRIORITY', 'P0')
    const lease = await acquireAmbientSuiteLock({ root, waitS: 1 })
    try { expect(readSuiteLock({ root }).holder.level).toBe(0) }
    finally { releaseSuiteLock(lease) }
  })
})

describe('package gate lease boundary', () => {
  registerGateBootstrap.call(this)
  registerGateAdmission.call(this)
})

function registerGateBootstrap() {
  it.each([['test', 'vitest'], ['test --blocking', 'release-blocking-tests.mjs']])('forwards selection arguments through %s', (variant, finalCommand) => {
    const script = join(ROOT, 'toolkit/scripts/script-gates.mjs')
    const bootstrap = `import cp from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';cp.spawnSync=(cmd,args)=>{process.stdout.write(JSON.stringify([cmd,...args])+'\\n');return {status:0}};syncBuiltinESMExports();process.argv=[process.execPath,${JSON.stringify(script)},...${JSON.stringify(variant.split(' '))},'selected.test.ts'];await import(${JSON.stringify(pathToFileURL(script).href)})`
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', bootstrap], { encoding: 'utf8', timeout: GATE_BOOTSTRAP_CEILING_MS })
    expect(result.status, result.stderr).toBe(0)
    const last = result.stdout.trim().split('\n').at(-1) ?? ''
    expect(last).toContain(finalCommand)
    expect(last).toContain('selected.test.ts')
  }, GATE_BOOTSTRAP_TEST_BUDGET_MS)

}

function registerGateAdmission() {
  it('holds focused Vitest and package typecheck behind a certification, then admits both on release', async () => {
    const root = tempRoot('gate-boundary')
    const env = { ...process.env, PATH: hermeticPath([]), WT_SUITE_LOCK_PRIORITY: undefined, WT_SUITE_LOCK_LONG_HOLD_S: undefined, WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: '' }
    const marker = join(root, 'exclusive-started')
    const holder = spawnHeld(process.execPath, [CLI, 'run', '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'yes');setInterval(()=>{},1000)`], { env, stdio: 'ignore' })
    const clients: Array<ReturnType<typeof spawn>> = []
    try {
      await waitFor(() => existsSync(marker), 15_000)
      const launch = (args: string[]) => {
        const start = join(root, `started-${clients.length}`)
        const program = `require('fs').writeFileSync(${JSON.stringify(start)}, 'yes');const r=require('child_process').spawnSync(process.execPath,${JSON.stringify(args)},{stdio:'inherit'});process.exit(r.status ?? 1)`
        const child = spawn(process.execPath, ['scripts/with-suite-lease.mjs', '--', process.execPath, '-e', program], { cwd: join(ROOT, 'toolkit'), env, stdio: ['ignore', 'pipe', 'pipe'] })
        clients.push(child)
        let stderr = ''
        let stdout = ''
        child.stderr!.on('data', (chunk) => { stderr += String(chunk) })
        child.stdout!.on('data', (chunk) => { stdout += String(chunk) })
        return { child, start, stderr: () => stderr + stdout, done: new Promise<number | null>((resolve) => child.once('exit', resolve)) }
      }
      const vitest = launch(['node_modules/vitest/vitest.mjs', 'run', 'packages/build/test/suite-lock.test.ts', '-t', 'sanitises untrusted holder fields'])
      const typecheck = launch(['-e', 'process.stdout.write("typecheck gate completed")'])
      await waitFor(() => existsSync(join(root, 'queue.d')) && readdirSync(join(root, 'queue.d')).filter((name) => name.endsWith('.json')).length >= 2, 15_000)
      expect(existsSync(vitest.start), 'Vitest started while certification held the lock').toBe(false)
      expect(existsSync(typecheck.start), 'typecheck started while certification held the lock').toBe(false)
      expect(vitest.child.exitCode).toBeNull()
      expect(typecheck.child.exitCode).toBeNull()
      holder.kill('SIGTERM')
      expect(await vitest.done, vitest.stderr()).toBe(0)
      expect(await typecheck.done, typecheck.stderr()).toBe(0)
    } finally {
      stopHeld(holder)
      for (const client of clients) if (client.exitCode === null) client.kill('SIGKILL')
    }
  }, 180_000)
}

describe('certification admission receipt', () => {
  it('refuses high load and records start and end under its exclusive lease', async () => {
    const root = tempRoot('cert-load')
    const toolkit = join(root, 'toolkit'); mkdirSync(toolkit)
    const code = await certify({ root: toolkit, lockRoot: join(root, 'locks'), gates: [], probe: () => ({ load: 10, capacity: 2, source: '/proc/loadavg' }) })
    expect(code).toBe(75)
    const receipt = JSON.parse(readFileSync(join(root, '.lane', 'certifications', readdirSync(join(root, '.lane', 'certifications'))[0]!), 'utf8'))
    expect(receipt).toMatchObject({ exit: 75, start: { load: 10, capacity: 2 }, end: { load: 10, capacity: 2 } })
    expect(receipt.admission).toContain('refused: load')
  })

  it('labels unsupported load unavailable instead of claiming zero', () => {
    expect(sampleLoad({ platform: 'win32', cores: () => 8, osLoad: () => [0, 0, 0] })).toMatchObject({ load: null, source: 'unavailable', capacity: 8 })
    expect(sampleLoad({ platform: 'linux', cores: () => 8, read: () => '' })).toMatchObject({ load: null, source: 'unavailable', capacity: 8 })
    expect(sampleLoad({ platform: 'darwin', cores: () => 8, osLoad: () => [null, 0, 0] })).toMatchObject({ load: null, source: 'unavailable', capacity: 8 })
  })
})

// A waiter process driven through the library, so each one can be given its own poll interval: the
// starvation needs a slow poller (asleep between polls when the lock is released) and fast arrivals.
const LIB_URL = new URL('../../../../plugin/bin/lib/suite-lock.mjs', import.meta.url).href
const WAITER_SCRIPT = `
import { appendFileSync } from 'node:fs'
import { acquireSuiteLock, releaseSuiteLock } from ${JSON.stringify(LIB_URL)}
const cfg = JSON.parse(process.argv[1])
let headObservedAt
let elapsedReported = false
const onWait = (line) => {
  process.stdout.write(line + '\\n')
  if (!cfg.observeHeadWait || !line.includes('position 1 of 1')) return
  headObservedAt ??= performance.now()
  if (!elapsedReported && performance.now() - headObservedAt > cfg.waitS * 1000) {
    elapsedReported = true
    process.stdout.write('HEAD WAIT BUDGET ELAPSED=' + (performance.now() - headObservedAt) + '\\n')
  }
}
let lease
try {
   lease = await acquireSuiteLock({ root: cfg.root, pollMs: cfg.pollMs, noticeMs: cfg.observeHeadWait ? cfg.pollMs : 60000, waitS: cfg.waitS, staleS: cfg.staleS, platform: cfg.platform, argv: [cfg.name], onWait })
} catch (error) {
  // An error that is not a timeout names its code, so a failure on another OS says what it met.
  appendFileSync(cfg.order, (error?.code === 'WT_SUITE_LOCK_TIMEOUT' ? 'TIMEOUT-' : 'ERROR-' + (error?.code ?? error?.message) + '-') + cfg.name + '\\n')
  process.exit(75)
}
appendFileSync(cfg.order, cfg.name + '\\n')
if (cfg.releaseFile) {
  const { existsSync } = await import('node:fs')
  while (!existsSync(cfg.releaseFile)) await new Promise((resolve) => setTimeout(resolve, 20))
}
await new Promise((resolve) => setTimeout(resolve, cfg.holdMs))
releaseSuiteLock(lease)
`

interface Waiter { child: ReturnType<typeof spawn>, stdout: () => string, done: Promise<number | null> }

async function stopWaiters(waiters: Waiter[]) {
  for (const waiter of waiters) waiter.child.kill('SIGKILL')
  await Promise.all(waiters.map((waiter) => waiter.done))
}

function startWaiter(root: string, order: string, name: string, pollMs: number, holdMs: number, waitS = 30, extra: Record<string, unknown> = {}): Waiter {
  const child = spawn(process.execPath, ['--input-type=module', '-e', WAITER_SCRIPT, JSON.stringify({ root, order, name, pollMs, holdMs, waitS, ...extra })], {
    env: suiteLockEnv(root),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  child.stdout!.on('data', (chunk) => { stdout += String(chunk) })
  return { child, stdout: () => stdout, done: new Promise((resolve) => child.once('exit', resolve)) }
}

const readOrder = (order: string) => (existsSync(order) ? readFileSync(order, 'utf8').split('\n').filter(Boolean) : [])
const queueRecords = (root: string) => (existsSync(join(root, 'queue.d')) ? readdirSync(join(root, 'queue.d')).filter((name) => name.endsWith('.json')) : [])

describe('suite lock no-progress budget', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  registerAdvancingTicket()
  registerHeadWait()
  registerPassedHead()
  registerRetryProgress()
  registerStuckTickets()
})

function registerAdvancingTicket() {
  it('keeps an advancing exclusive ticket past its total wait budget', async () => {
    const root = tempRoot('progress')
    const order = join(root, 'order.log')
    const release = join(root, 'release-holder')
    const holder = startWaiter(root, order, 'H', 30, 0, 30, { releaseFile: release })
    const peers: Waiter[] = []
    try {
      await waitFor(() => readOrder(order).includes('H') && existsSync(join(root, 'lock.d', 'holder.json')))
      for (let n = 1; n <= 3; n += 1) {
        const peer = startWaiter(root, order, `W${n}`, 30, 1250)
        peers.push(peer)
        await waitFor(() => peer.stdout().includes(`position ${n} of ${n}`) && queueRecords(root).length === n)
      }
      const target = startWaiter(root, order, 'T', 30, 0, 2.5)
      peers.push(target)
      await waitFor(() => target.stdout().includes('position 4 of 4') && queueRecords(root).length === 4)
      const releasedAt = performance.now()
      writeFileSync(release, 'go')
      expect(await Promise.all([holder, ...peers].map((waiter) => waiter.done))).toEqual([0, 0, 0, 0, 0])
      expect(performance.now() - releasedAt, 'target waited more than a full budget while advancing').toBeGreaterThan(3500)
      expect(readOrder(order)).toEqual(['H', 'W1', 'W2', 'W3', 'T'])
      for (const position of [4, 3, 2, 1]) expect(target.stdout()).toContain(`position ${position} of`)
    } finally {
      writeFileSync(release, 'go')
      for (const waiter of [holder, ...peers]) if (waiter.child.exitCode === null) waiter.child.kill('SIGKILL')
    }
  }, ADVANCING_TEST_BUDGET_MS)

}

function registerHeadWait() {
  it('keeps the head ticket at position 1 past waitS until its holder releases', async () => {
    const root = tempRoot('head-progress')
    const order = join(root, 'order.log')
    const release = join(root, 'release-holder')
    const holder = startWaiter(root, order, 'H', 30, 0, 30, { releaseFile: release })
    let target: Waiter | undefined
    const waitS = 1
    try {
      await waitFor(() => readOrder(order).includes('H'), HEAD_READINESS_CEILING_MS)
      // Keep the watchdog beyond the entire outer budget, including delayed parent scheduling.
      // POSIX_STALENESS also keeps Windows from probing the live holder's process identity.
      target = startWaiter(root, order, 'T', 30, 0, waitS, { staleS: (HEAD_TEST_BUDGET_MS + HOOK_SPAWN_TIMEOUT_MS) / 1000, observeHeadWait: true, ...POSIX_STALENESS })
      await waitFor(() => target!.stdout().includes('position 1 of 1') && queueRecords(root).length === 1, HEAD_READINESS_CEILING_MS)
      await waitFor(() => /HEAD WAIT BUDGET ELAPSED=([\d.]+)\n/.test(target!.stdout()), HEAD_OBSERVATION_CEILING_MS)
      const elapsedMs = Number(target.stdout().match(/HEAD WAIT BUDGET ELAPSED=([\d.]+)\n/)?.[1])
      expect(elapsedMs, 'head witness must measure more than the configured waitS').toBeGreaterThan(waitS * 1000)
      expect(queueRecords(root), 'head ticket remains present after waitS').toHaveLength(1)
      expect(target.child.exitCode, 'head still waits at position 1').toBeNull()
      writeFileSync(release, 'go')
      await waitFor(() => holder.child.exitCode !== null && target!.child.exitCode !== null)
      expect(await Promise.all([holder.done, target.done])).toEqual([0, 0])
      expect(readOrder(order)).toEqual(['H', 'T'])
    } finally {
      writeFileSync(release, 'go')
      await stopWaiters([holder, ...(target ? [target] : [])])
    }
  }, HEAD_TEST_BUDGET_MS)

}

function registerPassedHead() {
  // A head that a light ticket passes after it has waited longer than waitS at the head keeps the head
  // budget: being passed is not a reason to fall back to the shorter budget of a ticket behind another.
  it('keeps the head budget when a light ticket passes the head after waitS', async () => {
    const root = tempRoot('head-passed')
    const holder = await acquireSuiteLock({ root, argv: ['H'] })
    const pending = acquireSuiteLock({ root, waitS: 0.5, staleS: 6, pollMs: 30, argv: ['T'] }).then(
      (lease: unknown) => { releaseSuiteLock(lease); return 'acquired' },
      (error: { code?: string }) => error.code ?? 'error',
    )
    let light = ''
    try {
      await waitFor(() => queueRecords(root).length === 1)
      await new Promise((resolve) => setTimeout(resolve, 1100))
      const queue = join(root, 'queue.d')
      const next = Math.max(...readdirSync(queue).map((name) => Number.parseInt(name, 10)).filter(Number.isFinite)) + 1
      light = join(queue, String(next).padStart(16, '0'))
      writeFileSync(`${light}.ticket`, '')
      writeFileSync(`${light}.json`, JSON.stringify({ pid: process.pid, argv: ['light'], cwd: '/', startedAt: new Date().toISOString(), platform: process.platform, pidNamespace: null, startTime: null, light: true }))
      await new Promise((resolve) => setTimeout(resolve, 700))
      rmSync(`${light}.json`, { force: true })
      rmSync(`${light}.ticket`, { force: true })
      light = ''
      releaseSuiteLock(holder)
      expect(await pending).toBe('acquired')
    } finally {
      if (light) { rmSync(`${light}.json`, { force: true }); rmSync(`${light}.ticket`, { force: true }) }
      releaseSuiteLock(holder)
      await pending
    }
  }, CONTAINMENT_TEST_BUDGET_MS)

}

function registerRetryProgress() {
  // Reaching the head on a poll that ends in an immediate retry (here: the head reclaims a dead holder)
  // is progress too. The reclaim is slowed past waitS, so a retry that dropped its place timed out.
  it('counts reaching the head on an immediate retry as progress', async () => {
    const root = tempRoot('head-on-retry')
    mkdirSync(join(root, 'lock.d'))
    writeFileSync(join(root, 'lock.d', 'holder.json'), JSON.stringify({ pid: 2_147_483_647, argv: ['dead'], startedAt: new Date().toISOString(), pidNamespace: null }))
    let slowed = false
    const beforeReclaimRemoval = () => {
      if (slowed) return
      slowed = true
      const until = Date.now() + 1200
      while (Date.now() < until) { /* hold the reclaim past waitS */ }
    }
    const lease = await acquireSuiteLock({ root, waitS: 1, staleS: 5, pollMs: 30, insideSandbox: false, beforeReclaimRemoval })
    expect(slowed).toBe(true)
    expect(lease.holder.pid).toBe(process.pid)
    releaseSuiteLock(lease)
  }, 8000)

  // An explicit zero wait is a fail-fast request, at the head as well as behind another ticket.
  // Asserted on the decision, not on wall time: the signal is aborted the first time the waiter reaches the
  // head and tries the lock, so a wait or a new poll before the decision rejects with ABORT_ERR instead of
  // the timeout. A wall-time bound measured the queue's filesystem work, which a hosted Windows runner can
  // stretch past a second; the filesystem retries take no signal, so they cannot turn this test red.
  it('keeps --wait-s 0 fail-fast at the head of the queue', async () => {
    const root = tempRoot('zero-wait-head')
    const holder = await acquireSuiteLock({ root, argv: ['H'] })
    try {
      const firstAttempt = new AbortController()
      let headAttempts = 0
      const beforeAcquire = () => { headAttempts += 1; firstAttempt.abort() }
      const error = await acquireSuiteLock({ root, waitS: 0, pollMs: 30, signal: firstAttempt.signal, beforeAcquire }).catch((cause: Error & { code?: string }) => cause)
      expect(error).toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
      expect(headAttempts).toBeGreaterThan(0)
    } finally { releaseSuiteLock(holder) }
  }, 5000)

}

function registerStuckTickets() {
  it('times out a stuck non-head and a stuck head, naming the live holder', async () => {
    const root = tempRoot('stuck')
    const holder = await acquireSuiteLock({ root, argv: ['live-holder'] })
    vi.useFakeTimers()
    // POSIX_STALENESS: this test is about the queue budget; past staleS Windows would read the real process table.
    const pending = acquireSuiteLock({ root, waitS: 1, staleS: 2.4, pollMs: 30, argv: ['ahead'], ...POSIX_STALENESS }).catch((cause: Error) => cause)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(queueRecords(root)).toHaveLength(1)
      const result = acquireSuiteLock({ root, waitS: 1, staleS: 1.4, pollMs: 30, ...POSIX_STALENESS }).catch((cause: Error) => cause)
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
    } finally {
      releaseSuiteLock(holder)
      try { await vi.runOnlyPendingTimersAsync(); await pending } finally { vi.useRealTimers() }
    }
  }, HOOK_SPAWN_TIMEOUT_MS)

  it('times out naming a dead holder whose foreign PID cannot be judged inside a sandbox', async () => {
    const root = tempRoot('foreign-stuck')
    mkdirSync(join(root, 'lock.d'))
    const holder = { pid: 2_147_483_647, argv: ['foreign-holder'], startedAt: new Date().toISOString(), pidNamespace: 'pid:[4026531836]' }
    writeFileSync(join(root, 'lock.d', 'holder.json'), JSON.stringify(holder))
    const error = await acquireSuiteLock({ root, insideSandbox: true, pidNamespace: 'pid:[4026532999]', waitS: 0.4, staleS: 0.7, pollMs: 30 }).catch((cause: Error) => cause)
    expect(error).toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT', holder })
    expect(error.message).toContain('holder pid 2147483647 (foreign-holder)')
    expect(error.message).toContain('no queue progress for')
    expect(existsSync(join(root, 'lock.d', 'holder.json'))).toBe(true)
  }, HOOK_SPAWN_TIMEOUT_MS)
}

describe('suite lock FIFO queue (card 1873075570439357968)', () => {
  // Red on the "first poller wins" lock: the oldest waiter polls every second, the arrivals every
  // 10 ms, so each release went to an arrival and the oldest waiter ran last.
  registerFifoOldest.call(this)
  registerFifoKilled.call(this)
})

function registerFifoOldest() {
  it('gives the lock to the OLDEST waiter while new arrivals keep coming, and prints each position', async () => {
    const root = tempRoot('fifo')
    const order = join(root, 'order.log')
    const releaseFile = join(root, 'release-holder')
    const holder = startWaiter(root, order, 'H', 10, 0, 30, { releaseFile })
    const waiters = [holder]
    try {
      await waitFor(() => readOrder(order).includes('H'))
      const oldest = startWaiter(root, order, 'W1', 1000, 200)
      waiters.push(oldest)
      await waitFor(() => oldest.stdout().includes('waiting for suite lock'))
      const second = startWaiter(root, order, 'A2', 10, 400)
      waiters.push(second)
      await waitFor(() => second.stdout().includes('waiting for suite lock'))
      const third = startWaiter(root, order, 'A3', 10, 400)
      waiters.push(third)
      await waitFor(() => third.stdout().includes('waiting for suite lock'))
      expect(readOrder(order), 'the holder must still hold when the last arrival queues').toEqual(['H'])
      writeFileSync(releaseFile, 'release')
      const exits = await Promise.all([holder, oldest, second, third].map((waiter) => waiter.done))
      expect(readOrder(order)).toEqual(['H', 'W1', 'A2', 'A3'])
      expect(exits).toEqual([0, 0, 0, 0])
      expect(oldest.stdout()).toMatch(/waiting for suite lock: position 1 of 1, holder pid \d+ \(H\) since \d\d:\d\d/)
      expect(third.stdout()).toMatch(/waiting for suite lock: position 3 of 3, holder pid \d+ \(H\) since \d\d:\d\d/)
      expect(queueRecords(root)).toEqual([])
    } finally { await stopWaiters(waiters) }
  }, CONTAINMENT_TEST_BUDGET_MS)
}

function registerFifoKilled() {
  it('does not let a waiter killed mid-queue block the waiters behind it', async () => {
    const root = tempRoot('fifo-crash')
    const order = join(root, 'order.log')
    const releaseFile = join(root, 'release-holder')
    const holder = startWaiter(root, order, 'H', 10, 0, 30, { releaseFile })
    const waiters = [holder]
    try {
      await waitFor(() => readOrder(order).includes('H'))
      const killed = startWaiter(root, order, 'K', 50, 100)
      waiters.push(killed)
      await waitFor(() => killed.stdout().includes('waiting for suite lock'))
      const behind = startWaiter(root, order, 'W', 50, 100, 6)
      waiters.push(behind)
      await waitFor(() => behind.stdout().includes('position 2 of 2'))
      killed.child.kill('SIGKILL')
      await killed.done
      writeFileSync(releaseFile, 'release')
      expect(await holder.done).toBe(0)
      expect(await behind.done).toBe(0)
      expect(readOrder(order)).toEqual(['H', 'W'])
      expect(queueRecords(root)).toEqual([])
    } finally { await stopWaiters(waiters) }
  }, CONTAINMENT_TEST_BUDGET_MS)
}

describe('suite lock queue tickets', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  registerTicketPolling()
  registerTicketLiveness()
  registerTicketNamespaces()
  registerTicketSilence()
  registerTicketNumbering()
})

function seedTicket(root: string, number: number, record: unknown, ageMs = 0) {
  const queue = join(root, 'queue.d')
  mkdirSync(queue, { recursive: true })
  const base = join(queue, String(number).padStart(16, '0'))
  writeFileSync(`${base}.ticket`, '')
  writeFileSync(`${base}.json`, typeof record === 'string' ? record : JSON.stringify(record))
  if (ageMs > 0) {
    const then = new Date(Date.now() - ageMs)
    utimesSync(`${base}.json`, then, then)
  }
  return `${base}.json`
}
const liveRecord = (extra: Record<string, unknown> = {}) => ({ pid: process.pid, argv: ['x'], cwd: '/', startedAt: new Date().toISOString(), platform: process.platform, pidNamespace: null, startTime: null, ...extra })
const timesOut = (options: Record<string, unknown>) => acquireSuiteLock({ waitS: 0.2, staleS: 0.2, pollMs: 10, insideSandbox: false, ...options }).then(
  (lease: { holder: unknown }) => { releaseSuiteLock(lease); return 'acquired' },
  (error: { code?: string }) => error.code,
)

function registerTicketPolling() {
  // A launcher from an older release takes no ticket; the head of the queue out-polls it by polling
  // at 100 ms whatever its own interval, which also bounds the hand-over after a release.
  it('polls fast at the head of the queue, so a release is picked up within a fraction of its poll interval', async () => {
    const root = tempRoot('ticket-head')
    const blocker = await acquireSuiteLock({ root })
    vi.useFakeTimers()
    let acquired = false
    try {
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
    } finally { vi.useRealTimers(); releaseSuiteLock(blocker) }
  }, HOOK_SPAWN_TIMEOUT_MS)

}

function registerTicketLiveness() {
  it('waits behind a live ticket even while the lock itself is free', async () => {
    const root = tempRoot('ticket-live')
    seedTicket(root, 1, liveRecord())
    expect(await timesOut({ root })).toBe('WT_SUITE_LOCK_TIMEOUT')
  })

  it('reclaims a ticket whose pid is dead or reused, with the holder rule', async () => {
    const dead = tempRoot('ticket-dead')
    const deadFile = seedTicket(dead, 1, liveRecord({ pid: 2_147_483_647 }))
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
    // Inside a sandbox the host waiter is invisible: its ticket lives while its heartbeat does, and is
    // reclaimed after min(staleS, waitS) of silence, the holder's own bound.
    const sandboxView = { pidNamespace: 'pid:[4026532999]', insideSandbox: true, namespaceHasProcesses: () => false, waitS: 1, staleS: 60 }
    const fresh = tempRoot('ticket-sandbox-fresh')
    const beating = seedTicket(fresh, 1, liveRecord({ pid: 7, pidNamespace: 'pid:[4026531836]' }))
    const heartbeat = setInterval(() => { const now = new Date(); utimesSync(beating, now, now) }, 50)
    try {
      expect(await timesOut({ root: fresh, ...sandboxView })).toBe('WT_SUITE_LOCK_TIMEOUT')
    } finally { clearInterval(heartbeat) }
    const silent = tempRoot('ticket-sandbox-silent')
    seedTicket(silent, 1, liveRecord({ pid: 7, pidNamespace: 'pid:[4026531836]' }), 3_600_000)
    expect(await timesOut({ root: silent, ...sandboxView })).toBe('acquired')
  })

}

function registerTicketSilence() {
  // A ticket heartbeats and the holder does not, so a ticket's age bound is its silence (at least two
  // minutes), not the holder's 45-minute/3-hour bounds: a recycled Windows PID or an invisible host
  // waiter cannot hold the queue for hours.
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
    // waitS 600: the holder's own sandbox bound, min(staleS, waitS), would not reclaim it for ten minutes.
    expect(await timesOut({ root: hostWaiter, pidNamespace: 'pid:[4026532999]', insideSandbox: true, waitS: 600 })).toBe('acquired')
  }, 15_000)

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
    const root = tempRoot('ticket-numbering')
    const queue = join(root, 'queue.d')
    mkdirSync(queue, { recursive: true })
    for (const number of [1, 300]) writeFileSync(join(queue, `${String(number).padStart(16, '0')}.ticket`), '')
    const blocker = await acquireSuiteLock({ root })
    let acquired = false
    const waiting = acquireSuiteLock({ root, pollMs: 10, waitS: 5 }).then((lease: unknown) => { acquired = true; return lease })
    // The blocker took 301 (past marker 300, never the freed 2), so this waiter holds 302.
    const mine = join(queue, `${String(302).padStart(16, '0')}.json`)
    await waitFor(() => existsSync(mine))
    expect(existsSync(join(queue, `${String(1).padStart(16, '0')}.ticket`)), 'a marker 256 below the new ticket is pruned').toBe(false)
    rmSync(mine)
    await waitFor(() => existsSync(mine))
    expect(acquired).toBe(false)
    releaseSuiteLock(blocker)
    releaseSuiteLock(await waiting)
    expect(existsSync(mine)).toBe(false)
  })
}

describe('holder display', () => {
  it('replaces control characters, caps the command, and never prints a non-integer pid', () => {
    const line = formatSuiteLockHolder({ pid: '1\nforged line', argv: ['pnpm\u001b[31m', `test\r\n${'x'.repeat(200)}`], startedAt: 'nope' })
    expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/)
    expect(line).toContain('holder pid unknown (pnpm?[31m test??')
    expect(line).toMatch(/\.\.\.\) since unknown time$/)
    expect(line.length).toBeLessThan(140)
    expect(formatSuiteLockHolder({ pid: 42, argv: ['a\u202eb'], startedAt: 'nope' })).toBe('holder pid 42 (a?b) since unknown time')
    expect(formatSuiteLockHolder('string holder')).toBe('holder unknown')
  })
})

describe('wt-suite-lock CLI', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  registerCliNesting()
  registerCliTimeout()
  registerCliProgressTimeout()
  registerCliSerialization()
  registerCliOperator()
  registerCliLiteralCommands()
})

function registerCliNesting() {
  it('preserves /dev/tty for an interactive child (skips: controlling-terminal PTY probe fails)', ({ skip }) => {
    if (PTY_UNAVAILABLE) skip(PTY_UNAVAILABLE)
    const root = tempRoot('controlling-tty')
    const command = 'require("fs").openSync("/dev/tty","r");process.stdout.write("TTY OK")'
    const result = spawnSync('python3', ['-c', PTY_HELPER_SCRIPT, process.execPath, CLI, 'run', '--', process.execPath, '-e', command], {
      encoding: 'utf8', timeout: 5000, env: suiteLockEnv(root, { PATH: hermeticPath([]), HOME: root }),
    })
    expect(result.status, spawnDiagnostics(result)).toBe(0)
    expect(result.stdout).toContain('TTY OK')
  }, 8000)

  it('reuses an inherited ancestor in the direct library entrypoint without releasing its lease', () => {
    const root = tempRoot('direct-nesting')
    const script = `import {acquireSuiteLock,releaseSuiteLock} from ${JSON.stringify(LIB_URL)};const lease=await acquireSuiteLock({waitS:0.3});releaseSuiteLock(lease);process.stdout.write('direct ok')`
    const result = spawnSync(process.execPath, [CLI, 'run', '--', process.execPath, '--input-type=module', '-e', script], { env: suiteLockEnv(root, { PATH: hermeticPath([]), XDG_STATE_HOME: root }), encoding: 'utf8', timeout: 12_000 })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe('direct ok')
  }, INHERITED_CLI_TEST_BUDGET_MS)

  it('covers a nested run without waiting on its own holder', () => {
    const root = tempRoot('nested-cli')
    const result = cli(['run', '--', process.execPath, CLI, 'run', '--wait-s', '0.2', '--', process.execPath, '-e', 'process.stdout.write("nested ok")'], root)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe('nested ok')
  })

}

function registerCliTimeout() {
  it('times out with 75 and never runs the command', async () => {
    const root = tempRoot('timeout')
    const marker = join(root, 'ran')
    const holderPid = join(root, 'holder.pid')
    const owner = runAsync(['run', '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(holderPid)}, String(process.pid));setInterval(()=>{},1000)`], root)
    try {
      await waitFor(() => existsSync(join(root, 'lock.d', 'holder.json')))
       const result = cli(['run', ...competitorArgs({ waitS: 0.05, staleS: 0.05 }), '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`], root)
      expect(result.status).toBe(75)
      expect(result.stderr).toContain('timed out waiting for suite lock: holder pid')
      expect(existsSync(marker)).toBe(false)
    } finally { stopHeld(owner.child); await owner.done }
    // The runner dies by SIGKILL and cannot forward it: its keepalive child must still be gone.
    await waitFor(() => existsSync(holderPid) && !processAlive(Number(readFileSync(holderPid, 'utf8'))), 15_000)
  }, CONTAINMENT_TEST_BUDGET_MS)

}

function registerCliProgressTimeout() {
  it('exits 75 behind a live holder with the no-progress detail and never runs the command', async () => {
    const root = tempRoot('cli-no-progress')
    const marker = join(root, 'ran')
    const owner = await acquireSuiteLock({ root, argv: ['live-holder'] })
    try {
      const result = cli(['run', ...competitorArgs({ waitS: 1, staleS: 1 }), '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'yes')`], root)
      expect(result.status).toBe(75)
      expect(result.stderr).toContain(`holder pid ${process.pid} (live-holder)`)
      expect(result.stderr).toContain('no queue progress for')
      expect(existsSync(marker)).toBe(false)
    } finally { releaseSuiteLock(owner) }
  }, CONTAINMENT_TEST_BUDGET_MS)

  it('bypasses visibly and runs when WT_SUITE_LOCK=0', () => {
    const root = tempRoot('bypass')
    const result = cli(['run', '--', process.execPath, '-e', 'process.stdout.write("ran")'], root, { WT_SUITE_LOCK: '0' })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('ran')
    expect(result.stderr).toContain('bypassed because WT_SUITE_LOCK=0')
  })

}

function registerCliSerialization() {
  it('serializes two real run commands and reports the holder', async () => {
    const root = tempRoot('integration')
    const program = 'setTimeout(() => {}, 3000)'
    const started = performance.now()
    const first = runAsync(['run', '--', process.execPath, '-e', program], root)
    await waitFor(() => existsSync(join(root, 'lock.d', 'holder.json')))
    await new Promise((resolve) => setTimeout(resolve, 1000))
    const second = runAsync(['run', '--', process.execPath, '-e', program], root)
    expect(await first.done).toBe(0)
    expect(await second.done).toBe(0)
    expect(performance.now() - started).toBeGreaterThanOrEqual(5900)
    expect(second.stderr()).toMatch(/waiting for suite lock: position 1 of 1, holder pid \d+ \(.+\) since \d\d:\d\d/)
    expect(existsSync(join(root, 'lock.d'))).toBe(false)
    // Windows worst 6359 ms on cross-os runs 36967768077/36971793287/36974201587; budget about 2.5x (was 10000 ms).
  }, CONTAINMENT_TEST_BUDGET_MS)

}

function registerCliOperator() {
  it('reports status as JSON and release refuses a live holder without force', async () => {
    const root = tempRoot('operator')
    const lease = await acquireSuiteLock({ root })
    const status = cli(['status', '--json'], root)
    expect(JSON.parse(status.stdout)).toMatchObject({ held: true, holder: { pid: process.pid } })
    const refused = cli(['release'], root)
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('refused to release live holder')
    expect(readFileSync(join(root, 'lock.d', 'holder.json'), 'utf8')).toContain(`"pid": ${process.pid}`)
    expect(cli(['release', '--force'], root).status).toBe(0)
    expect(releaseSuiteLock(lease)).toBe(true)
  })

}

function registerCliLiteralCommands() {
  it.skipIf(!ZSH_WORKS)('runs commands named status and run literally through WT_SUITE_LOCK_CMD in zsh (skips: zsh unavailable)', () => {
    const root = tempRoot('literal-zsh')
    const bin = join(root, 'bin')
    const stub = '#!/bin/sh\nprintf "literal command: %s\\n" "$0"\nexit 7\n'
    writeFileSync(join(root, 'status'), stub)
    writeFileSync(join(root, 'run'), stub)
    chmodSync(join(root, 'status'), 0o755)
    chmodSync(join(root, 'run'), 0o755)
    for (const command of ['status', 'run']) {
      const result = spawnSync('zsh', ['-c', '"$WT_SUITE_LOCK_CMD" "$1"', 'zsh', command], {
        encoding: 'utf8',
        env: suiteLockEnv(bin, { PATH: hermeticPath([root]), WT_SUITE_LOCK_CMD: RUNNER }),
      })
      expect(result.error, 'zsh spawn itself failed rather than the child exiting').toBeUndefined()
      expect(result.status).toBe(7)
      expect(result.stdout).toContain(`literal command: ${join(root, command)}`)
    }
  })

  it('rejects an unknown subcommand with usage and does not run it', () => {
    const root = tempRoot('unknown-subcommand')
    const marker = join(root, 'statsu-ran')
    const result = cli(['statsu', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`], root)
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('unknown subcommand: statsu')
    expect(result.stderr).toContain('Usage:')
    expect(existsSync(marker)).toBe(false)
  })
}

describe('wt-suite-lock-run runner', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  registerRunnerPrefixes()
  registerRunnerQueueClasses()
  registerRunnerFlagRefusals()

  it('runs the given argv verbatim under the lock', () => {
    const root = tempRoot('runner-verbatim')
    const result = runner([process.execPath, '-e', 'process.stdout.write("ran")'], root)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe('ran')
  })

  // An adopted `~/.claude/scripts/wt-lane.mjs` predating this runner still builds
  // `node <suiteLockCli> run --` itself (card 1872232864, review r3). With WT_SUITE_LOCK_CMD now
  // naming this dedicated runner (which always forwards ['run', '--', ...argv] on its own), that
  // older template doubles the prefix into `run -- run -- <command>` and the runner's own `run`
  // subcommand tries to spawn a program literally named `run`. Strip one leading `run --` (or a
  // bare `--`) so both the old and the new launcher template work.
  it('strips one leading "run --" from an older adopted launcher template without doubling it', () => {
    const root = tempRoot('runner-compat-run')
    const result = runner(['run', '--', process.execPath, '-e', 'process.stdout.write("ran")'], root)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe('ran')
  })

  it('strips a single leading "--" the same way', () => {
    const root = tempRoot('runner-compat-dashes')
    const result = runner(['--', process.execPath, '-e', 'process.stdout.write("ran")'], root)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe('ran')
  })

  it('takes the suite lock itself while the child runs, and a second runner waits for it', async () => {
    const root = tempRoot('runner-takes-lock')
    const child = spawn(process.execPath, [RUNNER, process.execPath, '-e', 'setTimeout(() => {}, 1500)'], {
      env: suiteLockEnv(root, { PATH: hermeticPath([]) }),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    await waitFor(() => existsSync(join(root, 'lock.d', 'holder.json')))
    const holder = JSON.parse(readFileSync(join(root, 'lock.d', 'holder.json'), 'utf8'))
    expect(holder.pid).toBe(child.pid)
    const statusWhileHeld = cli(['status'], root)
    expect(statusWhileHeld.stdout).toContain('suite lock held')
    const second = runner([process.execPath, '-e', 'process.stdout.write("second ran")'], root)
    expect(second.stderr).toMatch(/waiting for suite lock: position 1 of 1, holder pid \d+ /)
    expect(second.stdout).toBe('second ran')
    await new Promise((resolve) => child.once('exit', resolve))
  })
})

function registerRunnerPrefixes() {
  it.each([{ prefix: ['run', '--light', '--'] }, { prefix: ['--light', '--'] }])('honours the explicit light launcher prefix $prefix', ({ prefix }) => {
    const result = runner([...prefix, process.execPath, '-e', 'process.stdout.write("ran")'], tempRoot('runner-light'))
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe('ran')
  })

  it('keeps a real command containing a later separator verbatim', () => {
    const command = [process.execPath, '-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', '--', 'foo']
    const result = runner(command, tempRoot('runner-later-separator'))
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe('["foo"]')
  })
}

async function queuedRunner(prefix: string[], light: boolean) {
  const root = tempRoot('runner-queue-class')
  const holder = await acquireSuiteLock({ root })
  const command = [process.execPath, '-e', 'process.stdout.write("ran")']
  const child = spawnHeld(process.execPath, [RUNNER, ...prefix, ...command], {
    env: suiteLockEnv(root, { PATH: hermeticPath([]) }), stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''; let stdout = ''
  child.stderr!.on('data', (chunk: Buffer) => { stderr += String(chunk) })
  child.stdout!.on('data', (chunk: Buffer) => { stdout += String(chunk) })
  const done = new Promise<number | null>((resolve) => child.once('exit', resolve))
  try {
    await waitFor(() => queueRecords(root).length === 1)
    const status = cli(['status', '--json'], root)
    expect(status.status, status.stderr).toBe(0)
    const ticket = JSON.parse(status.stdout).queue[0]
    expect(ticket.light, light ? 'an explicit light command must queue light' : 'a full command must remain exclusive').toBe(light)
    const record = JSON.parse(readFileSync(join(root, 'queue.d', queueRecords(root)[0]!), 'utf8'))
    expect(record.argv).toEqual(command)
  } finally {
    releaseSuiteLock(holder)
    await done
    await stopHeld(child)
  }
  expect(await done, stderr).toBe(0)
  expect(stdout).toBe('ran')
}

function registerRunnerQueueClasses() {
  it.each([{ prefix: ['run', '--light', '--'] }, { prefix: ['--light', '--'] }])('queues an explicit light launcher prefix $prefix with the real command argv', async ({ prefix }) => {
    await queuedRunner(prefix, true)
  })

  it.each([{ prefix: ['run', '--'] }, { prefix: [] }])('keeps a full command exclusive with prefix $prefix', async ({ prefix }) => {
    await queuedRunner(prefix, false)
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
  ])('refuses unsupported launcher flags before taking the lock: $prefix', ({ prefix, flag }) => {
    const root = tempRoot('runner-refused-flag')
    const marker = join(root, 'ran')
    const result = runner([...prefix, process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`], root)
    expect(result.status).toBe(2)
    expect(result.stderr).toContain(`unsupported flag: ${flag}`)
    expect(result.stderr).toContain('accepted forms: <command> [args...], run [--light] -- <command> [args...], [--light] -- <command> [args...]')
    expect(result.stderr.trim().split('\n')).toHaveLength(1)
    expect(existsSync(marker)).toBe(false)
    expect(existsSync(join(root, 'lock.d'))).toBe(false)
    expect(existsSync(join(root, 'queue.d'))).toBe(false)
  })
}

describe('spawn shell decision (Windows shims only)', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  registerSpawnShell1.call(this)
  registerSpawnShell2.call(this)
  registerSpawnShell3.call(this)
  registerSpawnShell4.call(this)
  registerSpawnShell5.call(this)
  registerSpawnShell6.call(this)
  registerSpawnShell7.call(this)
})

function registerSpawnShell1() {
  // The 0.182.0 tag run went red on windows-latest with `expected 1 to be +0` on both CLI run tests:
  // a blanket `shell: true` sent `node -e 'process.stdout.write("ran")'` through cmd.exe, which
  // re-parsed the quotes. These lock the DECISION, so they fail on any platform when it regresses.
  it('never asks for a shell off Windows, whatever the executable', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      expect(spawnNeedsShell('pnpm.cmd', { platform })).toBe(false)
      expect(spawnNeedsShell('pnpm', { platform })).toBe(false)
      expect(spawnNeedsShell(process.execPath, { platform })).toBe(false)
    }
  })

}

function registerSpawnShell2() {
  it('asks for a shell on Windows only for a .cmd or .bat shim', () => {
    const platform = 'win32' as const
    expect(spawnNeedsShell('pnpm.cmd', { platform })).toBe(true)
    expect(spawnNeedsShell('C:\\tools\\opencode.CMD', { platform })).toBe(true)
    expect(spawnNeedsShell('run.bat', { platform })).toBe(true)
    expect(spawnNeedsShell('node.exe', { platform })).toBe(false)
    expect(spawnNeedsShell('C:\\Program Files\\nodejs\\node.exe', { platform })).toBe(false)
    expect(spawnNeedsShell('C:\\tools\\runner.mjs', { platform })).toBe(false)
  })

}

function registerSpawnShell3() {
  it('resolves a bare Windows name through PATHEXT and shells only when it lands on a shim', () => {
    const platform = 'win32' as const
    expect(virtualShellDecision().spawnNeedsShell('opencode', { platform, resolve: () => 'C:\\npm\\opencode.cmd' })).toBe(true)
    expect(virtualShellDecision().spawnNeedsShell('node', { platform, resolve: () => 'C:\\nodejs\\node.exe' })).toBe(false)
    // Unresolvable: no shell, so spawn reports its own ENOENT instead of cmd.exe swallowing it.
    expect(virtualShellDecision().spawnNeedsShell('nowhere', { platform, resolve: () => null })).toBe(false)
  })

}

function registerSpawnShell4() {
  it('reads PATH and PATHEXT in order when resolving a bare name', () => {
    const seen: string[] = []
    const needsShell = virtualShellDecision().spawnNeedsShell('tool', {
      platform: 'win32',
      env: { PATH: ['/a', '/b'].join(delimiter), PATHEXT: '.EXE;.CMD' },
      exists: (candidate: string) => {
        seen.push(candidate)
        return candidate === join('/b', 'tool.CMD')
      },
    })
    expect(needsShell).toBe(true)
    expect(seen[0]).toBe(join('/a', 'tool.EXE'))
    expect(seen.length).toBeGreaterThan(1)
  })

}

function registerSpawnShell5() {
  it('resolves an extensionless Windows path against PATHEXT', () => {
    const seen: string[] = []
    const needsShell = virtualShellDecision().spawnNeedsShell('C:\\tools\\opencode', {
      platform: 'win32',
      env: { PATHEXT: '.EXE;.CMD' },
      exists: (candidate: string) => { seen.push(candidate); return candidate.endsWith('.CMD') },
    })
    expect(needsShell).toBe(true)
    expect(seen).toEqual(['C:\\tools\\opencode.EXE', 'C:\\tools\\opencode.CMD'])
  })

}

function virtualShellDecision() {
  return sourceFunctions(join(ROOT, 'plugin/bin/lib/suite-lock.mjs'), [
    'spawnNeedsShell', 'resolveWindowsExecutable', 'windowsExecutableInDirectories',
  ], {
    path, process: { platform: 'linux', env: {} }, WINDOWS_SHELL_EXTENSIONS: new Set(['.cmd', '.bat']),
    hasWindowsPath: (name: string) => name.includes('/') || name.includes('\\'),
    statSync: () => { throw new Error('filesystem access forbidden') },
  })
}

function registerSpawnShell6() {
  it('refuses Windows shim arguments that cmd.exe would re-parse', () => {
    expect(windowsShimArgumentRefusal(['C:\\tools\\tool.cmd', 'safe & whoami'], { platform: 'win32' })).toContain('unsafe Windows shim argument')
    expect(windowsShimArgumentRefusal(['C:\\tools\\tool.bat', 'say "hello"'], { platform: 'win32' })).toContain('unsafe Windows shim argument')
    expect(windowsShimArgumentRefusal(['C:\\tools\\tool.cmd', '--reporter=dot'], { platform: 'win32' })).toBeNull()
  })

}

function registerSpawnShell7() {
  it('runs a command whose arguments carry quotes, through the lock, exit 0', () => {
    const root = tempRoot('quoted')
    const result = cli(['run', '--', process.execPath, '-e', 'process.stdout.write("quoted ok")'], root)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('quoted ok')
  })
}

interface QueueModule {
  takeTicket: (queueDir: string, record: unknown, seams?: { list?: (queueDir: string) => { markers: number[], records: number[] } }) => number
}
const queueModule = (await import(new URL('../../../../plugin/bin/lib/host/suite-lock-queue.mjs', import.meta.url).href)) as QueueModule

// Round 2 (review of the first FIFO commit): each case is red on that commit.
describe('suite lock queue — round 2', () => {
  registerForeignTicketGrace()
  registerTicketOwnership()
  registerAbandonedReclaim()
})

const pad = (number: number) => String(number).padStart(16, '0')
function seed(root: string, number: number, record: unknown, ageMs = 0, marker = true) {
  const queue = join(root, 'queue.d')
  mkdirSync(queue, { recursive: true })
  if (marker) writeFileSync(join(queue, `${pad(number)}.ticket`), '')
  const file = join(queue, `${pad(number)}.json`)
  writeFileSync(file, JSON.stringify(record))
  if (ageMs > 0) { const then = new Date(Date.now() - ageMs); utimesSync(file, then, then) }
  return file
}
const record = (extra: Record<string, unknown> = {}) => ({ pid: process.pid, argv: ['x'], cwd: '/', startedAt: new Date().toISOString(), platform: process.platform, pidNamespace: null, startTime: null, ...extra })
const attempt = (options: Record<string, unknown>) => acquireSuiteLock({ waitS: 0.2, staleS: 0.2, pollMs: 10, insideSandbox: false, ...options }).then(
  (lease: { holder: unknown }) => { releaseSuiteLock(lease); return 'acquired' },
  (error: { code?: string }) => error.code,
)
const HOST = 'pid:[4026531836]'
const SANDBOX = 'pid:[4026532999]'

function registerForeignTicketGrace() {
  // F1: a populated namespace proves nothing about the ticket's owner; silence past the bound wins.
  it('reclaims a silent foreign-namespace ticket from the host even while its namespace is populated', async () => {
    const root = tempRoot('r2-f1')
    seed(root, 1, record({ pid: 7, pidNamespace: SANDBOX }), 180_000)
    expect(await attempt({ root, pidNamespace: HOST, namespaceHasProcesses: () => true })).toBe('acquired')
  })

  // F3: the caller's --wait-s / --stale-s never shorten another waiter's grace below the fixed floor.
  it('keeps a recently beating ticket whatever the newcomer\'s wait or stale bound, in every view', async () => {
    const sandboxView = tempRoot('r2-f3-sandbox')
    seed(sandboxView, 1, record({ pid: 7, pidNamespace: HOST }), 500)
    expect(await attempt({ root: sandboxView, pidNamespace: SANDBOX, insideSandbox: true, waitS: 0.2 })).toBe('WT_SUITE_LOCK_TIMEOUT')
    const windows = tempRoot('r2-f3-windows')
    seed(windows, 1, record({ platform: 'win32' }), 10_000)
    expect(await attempt({ root: windows, platform: 'win32', pidNamespace: null, staleS: 1 })).toBe('WT_SUITE_LOCK_TIMEOUT')
  })

}

function registerTicketOwnership() {
  // F5: a lost race on <n>.json means the number is not mine.
  it('never returns a number whose record another waiter already published', () => {
    const root = tempRoot('r2-f5-owner')
    const queue = join(root, 'queue.d')
    const theirs = seed(root, 1, record({ argv: ['theirs'] }), 0, false)
    let stale = true
    const list = (dir: string) => {
      if (stale) { stale = false; return { markers: [], records: [] } }
      const names = readdirSync(dir)
      const numbers = (suffix: string) => names.filter((name) => name.endsWith(suffix)).map((name) => Number(name.slice(0, 16)))
      return { markers: numbers('.ticket'), records: numbers('.json') }
    }
    const mine = queueModule.takeTicket(queue, record({ argv: ['mine'] }), { list })
    expect(mine).not.toBe(1)
    expect(JSON.parse(readFileSync(theirs, 'utf8')).argv).toEqual(['theirs'])
    expect(JSON.parse(readFileSync(join(queue, `${pad(mine)}.json`), 'utf8')).argv).toEqual(['mine'])
  })

  it('prunes allocation markers only below the lowest live ticket', () => {
    const root = tempRoot('r2-f5-prune')
    const queue = join(root, 'queue.d')
    seed(root, 1, record())
    writeFileSync(join(queue, `${pad(300)}.ticket`), '')
    expect(queueModule.takeTicket(queue, record())).toBe(301)
    expect(existsSync(join(queue, `${pad(1)}.ticket`)), 'marker of a live ticket survives').toBe(true)
  })

}

function registerAbandonedReclaim() {
  // F8: an abandoned reclaim.d must neither spin the loop past its wait nor block reclaim forever.
  it('times out on schedule behind an abandoned reclaim.d, and reclaims one older than its bound', async () => {
    const seedStaleHolder = (root: string, reclaimAgeMs: number) => {
      mkdirSync(join(root, 'lock.d'), { recursive: true })
      writeFileSync(join(root, 'lock.d', 'holder.json'), JSON.stringify({ ...record({ pid: 2_147_483_647 }) }))
      mkdirSync(join(root, 'reclaim.d'))
      if (reclaimAgeMs > 0) { const then = new Date(Date.now() - reclaimAgeMs); utimesSync(join(root, 'reclaim.d'), then, then) }
    }
    const fresh = tempRoot('r2-f8-fresh')
    seedStaleHolder(fresh, 0)
    expect(await attempt({ root: fresh })).toBe('WT_SUITE_LOCK_TIMEOUT')
    expect(existsSync(join(fresh, 'reclaim.d')), 'a fresh reclaim mutex must survive the timeout').toBe(true)
    const abandoned = tempRoot('r2-f8-abandoned')
    seedStaleHolder(abandoned, 120_000)
    // The reclaim takes two waiter iterations by design, each with queue-file I/O. A 0.2 s wait left no
    // margin on a loaded Windows runner (timed out after 430 and 743 ms, cross-OS run 36984414559), so
    // this case gets a 2 s budget; the fresh case above keeps 0.2 s, since it is the on-schedule check.
    expect(await attempt({ root: abandoned, waitS: 2 })).toBe('acquired')
  }, HOOK_SPAWN_TIMEOUT_MS)
}

// Card 1873134162710365740: the lock must never reclaim a LIVE holder, whatever the waiter's own
// --wait-s, and a reclaim must remove the lock instance it judged, not a newer one.
describe('suite lock exclusion', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  const fixture = exclusionFixture()
  registerSandboxExclusion.call(this, fixture)
  const BWRAP_WORKS = process.platform === 'linux' && spawnSync('bwrap', ['--unshare-pid', '--unshare-user', '--dev-bind', '/', '/', '--proc', '/proc', 'true'], { stdio: 'ignore' }).status === 0
  registerBwrapExclusion.call(this, fixture, BWRAP_WORKS)
  registerForeignExclusion.call(this)
  registerWindowsExclusion.call(this)
  registerIncompleteExclusion.call(this)
  registerHeadExclusion.call(this)
  registerReplacementExclusion.call(this, fixture)
})

function exclusionFixture() {
  const EXCL_SCRIPT = `
import { appendFileSync } from 'node:fs'
import { acquireSuiteLock, releaseSuiteLock } from ${JSON.stringify(LIB_URL)}
const cfg = JSON.parse(process.argv[1])
let lease
try {
  lease = await acquireSuiteLock({ root: cfg.root, pollMs: 50, waitS: cfg.waitS, argv: [cfg.name], ...cfg.view })
} catch (error) {
  appendFileSync(cfg.log, cfg.name + ' TIMEOUT ' + Date.now() + '\\n')
  process.exit(75)
}
appendFileSync(cfg.log, cfg.name + ' START ' + Date.now() + '\\n')
await new Promise((resolve) => setTimeout(resolve, cfg.holdMs))
appendFileSync(cfg.log, cfg.name + ' END ' + Date.now() + '\\n')
releaseSuiteLock(lease)
`
  function runExcl(cfg: Record<string, unknown>) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', EXCL_SCRIPT, JSON.stringify(cfg)], { stdio: 'ignore' })
    return new Promise<number | null>((resolve) => child.once('exit', resolve))
  }
  const events = (log: string) => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => {
    const [name = '', kind = '', at = '0'] = line.split(' ')
    return { name, kind, at: Number(at) }
  }) : [])
  // Two runs overlap when one STARTs before the other ENDs.
  function overlaps(log: string) {
    const list = events(log)
    const span = (name: string) => ({ start: list.find((e) => e.name === name && e.kind === 'START')?.at, end: list.find((e) => e.name === name && e.kind === 'END')?.at })
    const names = [...new Set(list.filter((e) => e.kind === 'START').map((e) => e.name))]
    for (const a of names) for (const b of names) {
      if (a === b) continue
      const x = span(a); const y = span(b)
      if (x.start !== undefined && y.start !== undefined && x.start <= y.start && (x.end === undefined || y.start < x.end)) return `${b} started while ${a} ran`
    }
    return null
  }
  return { runExcl, events, overlaps }
}

function registerSandboxExclusion({ runExcl, events, overlaps }: ReturnType<typeof exclusionFixture>) {
  it('a sandboxed waiter with a short --wait-s never reclaims a live host holder (real processes)', async () => {
    const root = tempRoot('excl-sandbox')
    const log = join(root, 'events.log')
    const holder = runExcl({ root, log, name: 'HOST', waitS: 10, holdMs: 3000, view: {} })
    // HOST's own START event is written only after it has acquired the suite lock, so waiting for
    // it (rather than a fixed pause) already proves the holder is live before SANDBOX ever attempts.
    await waitFor(() => events(log).some((e) => e.name === 'HOST' && e.kind === 'START'), 12_000)
    const sandboxed = runExcl({ root, log, name: 'SANDBOX', waitS: 1, holdMs: 100, view: { insideSandbox: true, pidNamespace: 'pid:[4026532999]', staleS: 1 } })
    expect(await sandboxed).toBe(75)
    expect(await holder).toBe(0)
    expect(overlaps(log)).toBeNull()
  }, 20_000)

}

function registerBwrapExclusion({ events, overlaps }: ReturnType<typeof exclusionFixture>, BWRAP_WORKS: boolean) {
  it.skipIf(!BWRAP_WORKS)('same through the CLI from a real bwrap PID namespace (skips: bwrap unavailable)', async () => {
    const root = tempRoot('excl-bwrap')
    const log = join(root, 'events.log')
    const mark = (name: string, holdMs: number) => `const f=require('fs');f.appendFileSync(${JSON.stringify(log)},'${name} START '+Date.now()+'\\n');setTimeout(()=>f.appendFileSync(${JSON.stringify(log)},'${name} END '+Date.now()+'\\n'),${holdMs})`
    const env = { ...process.env, PATH: hermeticPath([]), WT_SUITE_LOCK_PRIORITY: undefined, WT_SUITE_LOCK_LONG_HOLD_S: undefined, WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: '' }
    const host = spawn(process.execPath, [CLI, 'run', '--', process.execPath, '-e', mark('HOST', 3000)], { env, stdio: 'ignore' })
    const hostDone = new Promise((resolve) => host.once('exit', resolve))
    // Same reasoning as the sibling non-bwrap test: HOST's own START event already proves the lock
    // is held, so there is nothing left to pad with a fixed pause.
    await waitFor(() => events(log).some((e) => e.name === 'HOST' && e.kind === 'START'), 12_000)
    const boxed = spawnSync('bwrap', ['--unshare-pid', '--unshare-user', '--dev-bind', '/', '/', '--proc', '/proc', process.execPath, CLI, 'run', '--wait-s', '1', '--stale-s', '1', '--', process.execPath, '-e', mark('SANDBOX', 100)], { env, encoding: 'utf8' })
    await hostDone
    expect(boxed.status, boxed.stderr).toBe(75)
    expect(overlaps(log)).toBeNull()
  }, CONTAINMENT_TEST_BUDGET_MS)

}

function registerForeignExclusion() {
  it('never reclaims a live POSIX holder on elapsed time when its PID namespace is foreign', async () => {
    const root = tempRoot('excl-bound')
    await acquireSuiteLock({ root })
    const hourAgo = new Date(Date.now() - 3_600_000)
    utimesSync(join(root, 'lock.d'), hourAgo, hourAgo)
    const sandboxView = { root, pidNamespace: 'pid:[4026532999]', insideSandbox: true, waitS: 0.2, staleS: 0.2, pollMs: 10 }
    await expect(acquireSuiteLock(sandboxView)).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    const windowsView = { root, platform: 'win32', pidNamespace: 'pid:[4026532999]', insideSandbox: true, waitS: 0.2, staleS: 0.2, pollMs: 10 }
    await expect(acquireSuiteLock(windowsView)).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    await expect(acquireSuiteLock({ ...sandboxView, staleS: 0.3 })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    expect(readSuiteLock({ root }).holder?.pid).toBe(process.pid)
  })

}

function registerWindowsExclusion() {
  // The Windows contract the CLI tests above fail fast around (see helpers/suite-lock-platform.ts): through the injected
  // platform, so it runs on every OS. A signalable PID proves nothing on win32: past --stale-s the injected process
  // table decides, and only a PID now naming a process created after the holder published makes it stale.
  it('on win32 reclaims an old holder only when its PID names a newer process, and keeps a younger or still-running one', async () => {
    const view = { platform: 'win32', insideSandbox: false, pidNamespace: null, staleS: 60, pollMs: 10 }
    const table = (pid: number, startTime: number) => ({ readProcessSnapshot: () => ({ supported: true, processes: [{ pid, startTime }] }) })
    const young = tempRoot('excl-win-young')
    const youngHolder = await acquireSuiteLock({ root: young, argv: ['young'] })
    const youngAt = Date.parse(youngHolder.holder.startedAt)
    await expect(acquireSuiteLock({ root: young, ...view, waitS: 0, hostAdapter: table(process.pid, youngAt + 60_000) })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    expect(readSuiteLock({ root: young }).holder?.leaseId).toBe(youngHolder.holder.leaseId)
    const old = tempRoot('excl-win-old')
    const oldHolder = await acquireSuiteLock({ root: old, argv: ['old'] })
    const oldAt = Date.parse(oldHolder.holder.startedAt)
    // The acquisition wait loop reads the real clock, so the lock is aged on disk rather than by an injected `now`.
    const twoMinutesAgo = new Date(Date.now() - 120_000)
    utimesSync(join(old, 'lock.d'), twoMinutesAgo, twoMinutesAgo)
    await expect(acquireSuiteLock({ root: old, ...view, waitS: 0, hostAdapter: table(process.pid, oldAt - 1000) })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    expect(readSuiteLock({ root: old }).holder?.leaseId).toBe(oldHolder.holder.leaseId)
    // The retained verdict is cached for a minute per holder: this waiter's clock runs a minute ahead to read the table again.
    const lease = await acquireSuiteLock({ root: old, ...view, waitS: 5, now: () => Date.now() + 60_000, hostAdapter: table(process.pid, oldAt + 60_000) })
    expect(lease.holder.pid).toBe(process.pid)
    expect(lease.holder.leaseId).not.toBe(oldHolder.holder.leaseId)
    releaseSuiteLock(lease)
  })

}

function registerIncompleteExclusion() {
  it('reclaims a half-created lock.d (no valid holder.json) after its bound, and not before', async () => {
    const young = tempRoot('excl-half-young')
    mkdirSync(join(young, 'lock.d'))
    await expect(acquireSuiteLock({ root: young, waitS: 0.2, staleS: 0.2, pollMs: 10 })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    const old = tempRoot('excl-half-old')
    mkdirSync(join(old, 'lock.d'))
    writeFileSync(join(old, 'lock.d', 'holder.json'), '{"truncat')
    const twoMinutesAgo = new Date(Date.now() - 120_000)
    utimesSync(join(old, 'lock.d'), twoMinutesAgo, twoMinutesAgo)
    const lease = await acquireSuiteLock({ root: old, waitS: 2, pollMs: 10 })
    expect(lease.holder.pid).toBe(process.pid)
    releaseSuiteLock(lease)
  })

}

function registerHeadExclusion() {
  it('only the head of the queue reclaims a dead holder', async () => {
    const root = tempRoot('excl-head-only')
    mkdirSync(join(root, 'lock.d'))
    const dead = { pid: 2_147_483_647, argv: ['dead'], cwd: '/', startedAt: new Date().toISOString(), platform: process.platform, pidNamespace: null, startTime: null }
    writeFileSync(join(root, 'lock.d', 'holder.json'), JSON.stringify(dead))
    mkdirSync(join(root, 'queue.d'))
    writeFileSync(join(root, 'queue.d', `${'1'.padStart(16, '0')}.ticket`), '')
    writeFileSync(join(root, 'queue.d', `${'1'.padStart(16, '0')}.json`), JSON.stringify({ ...dead, pid: process.pid, argv: ['head'] }))
    await expect(acquireSuiteLock({ root, waitS: 0.3, pollMs: 10, insideSandbox: false })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    expect(JSON.parse(readFileSync(join(root, 'lock.d', 'holder.json'), 'utf8')).argv).toEqual(['dead'])
  })

}

function registerReplacementExclusion({ events }: ReturnType<typeof exclusionFixture>) {
  // The judged instance is released and a NEW holder (here an older-release client, which takes no
  // ticket) creates lock.d between the reclaimer's check and its removal: that holder must survive.
  it('a reclaim that finds a newer lock instance puts it back instead of deleting it (real processes)', async () => {
    const root = tempRoot('excl-instance')
    const log = join(root, 'events.log')
    mkdirSync(join(root, 'lock.d'))
    writeFileSync(join(root, 'lock.d', 'holder.json'), JSON.stringify({ pid: 2_147_483_647, argv: ['dead'], cwd: '/', startedAt: new Date(0).toISOString(), platform: process.platform, pidNamespace: null, startTime: null }))
    const legacy = `const f=require('fs'),p=require('path');const d=p.join(${JSON.stringify(root)},'lock.d');f.mkdirSync(d);f.writeFileSync(p.join(d,'holder.json'),JSON.stringify({pid:process.pid,argv:['legacy'],cwd:'/',startedAt:new Date().toISOString(),platform:process.platform,pidNamespace:null,startTime:null}));f.appendFileSync(${JSON.stringify(log)},'LEGACY START '+Date.now()+'\\n');setTimeout(()=>{f.appendFileSync(${JSON.stringify(log)},'LEGACY END '+Date.now()+'\\n');f.rmSync(d,{recursive:true})},1500)`
    let legacyDone: Promise<unknown> = Promise.resolve()
    const beforeReclaimRemoval = () => {
      rmSync(join(root, 'lock.d'), { recursive: true })
      const child = spawn(process.execPath, ['-e', legacy], { stdio: 'ignore' })
      legacyDone = new Promise((resolve) => child.once('exit', resolve))
      // Bounded busy-poll on the real event (the legacy holder.json reappearing) — the cap is a
      // safety net for a stalled host, not itself the mechanism, so it sits above the census's
      // short-deadline threshold.
      const deadline = Date.now() + 12_000
      while (!existsSync(join(root, 'lock.d', 'holder.json')) && Date.now() < deadline) spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},20)'])
    }
    const lease = await acquireSuiteLock({ root, waitS: 15, pollMs: 20, insideSandbox: false, beforeReclaimRemoval })
    appendFileSync(log, `RECLAIMER START ${Date.now()}\n`)
    appendFileSync(log, `RECLAIMER END ${Date.now()}\n`)
    releaseSuiteLock(lease)
    await legacyDone
    expect(events(log).map((e) => `${e.name} ${e.kind}`)).toEqual(['LEGACY START', 'LEGACY END', 'RECLAIMER START', 'RECLAIMER END'])
  }, CONTAINMENT_TEST_BUDGET_MS)
}

// Windows run 36299753097: a FIFO waiter died with exit 75 in 3 s, far inside its 30 s wait, while the
// holder released and fast pollers raced it. Windows reports an entry another process is deleting as
// EPERM/EACCES/EBUSY; the lock's hot path treated any such code as fatal. The class reproduced on Linux
// with a permission error that clears (EACCES), and one that does not.
const CAN_REVOKE_WRITE = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0
describe('suite lock transient filesystem errors', () => {
  it.skipIf(!CAN_REVOKE_WRITE)('retries an EACCES that clears instead of failing the wait (skips: Windows or root)', async () => {
    const root = tempRoot('transient-clears')
    mkdirSync(join(root, 'queue.d'))
    chmodSync(join(root, 'queue.d'), 0o500)
    // acquireSuiteLock's first ticket attempt runs synchronously (through retryTransient's initial
    // try) before its first internal await, so restoring permissions on the very next line — no
    // timer needed — deterministically lands after that first EACCES and before the retry's own
    // sleep elapses, proving the retry-then-recover path without racing on a fixed duration.
    const acquiring = acquireSuiteLock({ root, waitS: 10, pollMs: 20 })
    chmodSync(join(root, 'queue.d'), 0o700)
    const lease = await acquiring
    expect(lease.holder.pid).toBe(process.pid)
    releaseSuiteLock(lease)
  }, 10_000)

  it.skipIf(!CAN_REVOKE_WRITE)('still throws a permission error that persists, within a bounded window (skips: Windows or root)', async () => {
    const root = tempRoot('transient-persists')
    mkdirSync(join(root, 'queue.d'))
    chmodSync(join(root, 'queue.d'), 0o500)
    vi.useFakeTimers()
    let settled = false
    const result = acquireSuiteLock({ root, waitS: 60, pollMs: 20 }).then(
      (lease: unknown) => { settled = true; return { lease } },
      (error: unknown) => { settled = true; return { error } },
    )
    try {
      await vi.advanceTimersByTimeAsync(4999)
      expect(settled, 'transient permissions must be retried throughout the five-second retry budget').toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(settled, 'persistent permissions must settle at the retry-budget boundary').toBe(true)
      expect(await result).toMatchObject({ error: { code: 'EACCES' } })
      expect(existsSync(join(root, 'lock.d')), 'persistent permission failure must not publish a lease').toBe(false)
    } finally { vi.useRealTimers(); chmodSync(join(root, 'queue.d'), 0o700) }
  }, HOOK_SPAWN_TIMEOUT_MS)
})
