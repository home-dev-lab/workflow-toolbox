// Integration purpose: exercise OS process, terminal, CLI and filesystem-permission boundaries.
import { HOOK_SPAWN_TIMEOUT_MS, spawn, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { competitorArgs, POSIX_STALENESS } from './helpers/suite-lock-platform.js'
import { hermeticPath } from './helpers/hermetic-path.js'
import { acquireTestSuiteLock as acquireSuiteLock, suiteLockEnv } from './helpers/suite-lock-env.js'
import { probePty, PTY_HELPER_SCRIPT, spawnDiagnostics } from './helpers/environment-guards.js'
// @ts-expect-error Plain ESM test-support script has no TypeScript declarations.
import { spawnHeld, stopHeld } from '../../../test-support/held-processes.mjs'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { acquireSuiteLock as acquireAmbientSuiteLock, readSuiteLock, releaseSuiteLock } from '../../../../plugin/bin/lib/suite-lock.mjs'

// The FIFO fixture has four sequential queue witnesses, followed by cleanup.
const CONTAINMENT_TEST_BUDGET_MS = HOOK_SPAWN_TIMEOUT_MS * 4 + 5000
const HEAD_READINESS_CEILING_MS = HOOK_SPAWN_TIMEOUT_MS
const HEAD_OBSERVATION_CEILING_MS = HOOK_SPAWN_TIMEOUT_MS
const HEAD_TEARDOWN_BUDGET_MS = 5000
// Holder readiness, ticket readiness, elapsed-budget witness, exit publication, then reaping.
const HEAD_TEST_BUDGET_MS = HEAD_READINESS_CEILING_MS * 2 + HEAD_OBSERVATION_CEILING_MS + HOOK_SPAWN_TIMEOUT_MS + HEAD_TEARDOWN_BUDGET_MS
// Five queue publications (holder, three peers, target), then child completion and reaping.
const ADVANCING_TEST_BUDGET_MS = HOOK_SPAWN_TIMEOUT_MS * 6 + HEAD_TEARDOWN_BUDGET_MS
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
  registerGateAdmission.call(this)
})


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

describe('suite lock FIFO queue', () => {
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

  it('runs the given argv verbatim under the lock', () => {
    const root = tempRoot('runner-verbatim')
    const result = runner([process.execPath, '-e', 'process.stdout.write("ran")'], root)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe('ran')
  })

  // An adopted `~/.claude/scripts/wt-lane.mjs` predating this runner still builds
  // `node <suiteLockCli> run --` itself. With WT_SUITE_LOCK_CMD now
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

describe('spawn shell decision (Windows shims only)', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  registerSpawnShell7.call(this)
})

function registerSpawnShell7() {
  it('runs a command whose arguments carry quotes, through the lock, exit 0', () => {
    const root = tempRoot('quoted')
    const result = cli(['run', '--', process.execPath, '-e', 'process.stdout.write("quoted ok")'], root)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('quoted ok')
  })
}

// The lock must never reclaim a LIVE holder, whatever the waiter's own
// --wait-s, and a reclaim must remove the lock instance it judged, not a newer one.
describe('suite lock exclusion', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  const fixture = exclusionFixture()
  registerSandboxExclusion.call(this, fixture)
  const BWRAP_WORKS = process.platform === 'linux' && spawnSync('bwrap', ['--unshare-pid', '--unshare-user', '--dev-bind', '/', '/', '--proc', '/proc', 'true'], { stdio: 'ignore' }).status === 0
  registerBwrapExclusion.call(this, fixture, BWRAP_WORKS)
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
