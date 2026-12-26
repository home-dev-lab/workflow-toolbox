// Integration: each case runs the lock CLI, a lane command, a real broker over a real socket, a git-archived older client, or a child that observes a real socket; those real processes, sockets and history are the purpose.
import { spawn, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
// @ts-expect-error runtime JavaScript under plugin/
import * as lock from '../../../../plugin/bin/lib/suite-lock.mjs'
// @ts-expect-error runtime JavaScript under plugin/
import { createSuiteLockBroker } from '../../../../plugin/bin/lib/host/lane-suite-lock-broker.mjs'
// @ts-expect-error runtime JavaScript under plugin/
import { ensureLightCounter, ensureP0Counter, readAdmissionCounter, readLightCounter, readP0Counter, recordAdmissionGrant, recordP0Grant } from '../../../../plugin/bin/lib/host/suite-lock-queue.mjs'
import { takeTicket } from './helpers/deep-status-ticket.js'
// @ts-expect-error runtime JavaScript under plugin/
import { orderSuiteLockTickets } from '../../../../plugin/bin/lib/suite-lock-order.mjs'
// @ts-expect-error runtime JavaScript under plugin/
import { currentPidNamespace } from '../../../../plugin/bin/lib/host/pid-namespace.mjs'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'
import { baseSuiteLock } from './helpers/base-version-client.js'
import { renewBrokerFixture, suiteBrokerAddress, suiteBrokerFixture } from './helpers/suite-broker-fixture.js'

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const CLI = join(ROOT, 'plugin/bin/wt-suite-lock.mjs')
// A --import argument is a URL on every OS (a bare path or specifier is not portable to Windows).
const TSX_IMPORT = pathToFileURL(createRequire(join(ROOT, 'toolkit/package.json')).resolve('tsx/esm')).href
const roots: string[] = []
const children: Array<ReturnType<typeof spawn>> = []
afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs()
  await Promise.all(children.splice(0).map(async (child) => {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = new Promise<void>((resolve) => child.once('exit', () => resolve()))
      child.kill('SIGKILL'); await exit
    }
    child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy()
  }))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
})
const temp = () => { const root = mkdtempSync(join(tmpdir(), 'wt-lock-levels-')); roots.push(root); return root }
const envFor = (root: string, extra: NodeJS.ProcessEnv = {}) => sealedPluginCliEnv(root, {
  WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: '', ...extra,
})
const records = (root: string) => existsSync(join(root, 'queue.d')) ? readdirSync(join(root, 'queue.d')).filter((name) => name.endsWith('.json')).sort() : []
// A variable specifier keeps the plugin's untyped runtime JavaScript out of the type check without an expect-error.
const loadPluginModule = (relative: string) => import(pathToFileURL(join(ROOT, relative)).href)
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(check: () => boolean) {
  const deadline = Date.now() + 15_000
  while (!check()) { if (Date.now() > deadline) throw new Error('fixture deadline'); await pause(10) }
}
function cli(root: string, args: string[], extra: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { env: envFor(root, extra), encoding: 'utf8', timeout: 15_000 })
}
async function service(root: string, specs: Array<{ name: string; priority?: string; light?: boolean; api?: typeof lock; now?: () => number }>) {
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
    lock.releaseSuiteLock(holder); await Promise.all(all)
    return { order, peak, levels }
  } finally { abort.abort(); lock.releaseSuiteLock(holder); await Promise.allSettled(all) }
}
function seed(root: string, fields: Record<string, unknown> = {}) {
  const counter = ensureLightCounter(root)
  return takeTicket(join(root, 'queue.d'), { pid: process.pid, pidNamespace: currentPidNamespace(), startTime: null,
    argv: ['queued'], startedAt: new Date().toISOString(), level: 1,
    lightGrantsAtQueue: counter.grants, lightGrantsGeneration: counter.generation, ...fields }) as number
}

describe('card levels and exact mixed-version ordering', () => {
  registerHistoricalClients()
})




function registerHistoricalClients() {
  it('C4 actual develop exclusive and new light P0 both acquire, with develop light ordering', async ({ skip }) => {
    const base = await baseSuiteLock(temp(), 'preLevels')
    if (!base.client) { skip(base.unavailable); return }
    const old = base.client; const root = temp()
    const result = await service(root, [{ name: 'old-E', api: old }, { name: 'new-L', priority: 'P0', light: true }])
    expect(result.order).toEqual(['new-L', 'old-E'])
    expect(result.peak).toBe(1)
  })
  it('C4b an old ticket preserves exact develop order in a mixed queue', async ({ skip }) => {
    const base = await baseSuiteLock(temp(), 'preLevels')
    if (!base.client) { skip(base.unavailable); return }
    const old = base.client
    const result = await service(temp(), [{ name: 'P0', priority: 'P0' }, { name: 'old', api: old }, { name: 'P2-L', priority: 'P2', light: true }, { name: 'R', priority: 'release' }])
    expect(result.order).toEqual(['R', 'P2-L', 'P0', 'old'])
  })
  it('C5 mixed levels, light, release and actual older clients all acquire singly', async ({ skip }) => {
    const base = await baseSuiteLock(temp(), 'preRelease')
    if (!base.client) { skip(base.unavailable); return }
    const old = base.client
    const result = await service(temp(), [{ name: 'P2', priority: 'P2' }, { name: 'P1-L', priority: 'P1', light: true }, { name: 'P0', priority: 'P0' }, { name: 'R', priority: 'release' }, { name: 'old', api: old }])
    expect(result.peak).toBe(1)
    expect(result.order.slice().sort()).toEqual(['P0', 'P1-L', 'P2', 'R', 'old'].sort())
  })
}

// Tickets a bounded-P0 client writes: the order-version marker, plus the P0 counter at queue time for P1/P2.
function seedBounded(root: string, fields: Record<string, unknown> = {}) {
  const p0 = ensureP0Counter(root)
  const queueFields = fields.level === 0 ? {} : { p0GrantsAtQueue: p0.grants, p0GrantsGeneration: p0.generation }
  return seed(root, { levelOrderVersion: 2, ...queueFields, ...fields })
}
const minutesAgo = (now: number, minutes: number) => new Date(now - minutes * 60_000).toISOString()
// Three P1/P2 tickets queued 61, 120 and 180 minutes ago: past one hour every one of them ages to P0 by time alone.
function agedQueue(root: string, now: number) {
  return [seedBounded(root, { level: 1, startedAt: minutesAgo(now, 61) }), seedBounded(root, { level: 2, startedAt: minutesAgo(now, 120) }),
    seedBounded(root, { level: 1, startedAt: minutesAgo(now, 180) })]
}
function grantP0(root: string, count: number) { for (let index = 0; index < count; index += 1) recordP0Grant(root) }


describe('declared P0 order in a queue older than one hour (bounded P0 bypass): with a pre-bounded client in the queue', () => {
  it('B3 one live ticket without the order marker puts the whole queue on the pre-bounded client order', async ({ skip }) => {
    const archive = temp(); const base = await baseSuiteLock(archive, 'preBoundedP0')
    if (!base.client) { skip(base.unavailable); return }
    const baseOrder = await import(pathToFileURL(join(archive, 'plugin/bin/lib/suite-lock-order.mjs')).href)
    const root = temp(); const now = Date.parse('2026-01-01T12:00:00Z')
    agedQueue(root, now); seed(root, { level: 1, startedAt: minutesAgo(now, 90) }); seedBounded(root, { level: 0, startedAt: minutesAgo(now, 0) })
    const tickets = lock.readSuiteLockStatus({ root, env: envFor(root), now: () => now }).queue.map((item: { number: number }) => item.number)
    const records = readdirSync(join(root, 'queue.d')).filter((name) => name.endsWith('.json')).sort()
      .map((name) => ({ number: Number(name.slice(0, 16)), record: JSON.parse(readFileSync(join(root, 'queue.d', name), 'utf8')) }))
    const counter = readLightCounter(root); const p0Counter = readP0Counter(root)
    const mixed = orderSuiteLockTickets(records, counter, now, p0Counter)
    const legacy = baseOrder.orderSuiteLockTickets(records, counter, now)
    expect(mixed.levelOrder, 'a ticket from a pre-bounded client selects the legacy order').toBe('legacy')
    expect(mixed.tickets.map((ticket: { number: number; key: number[] }) => [ticket.number, ...ticket.key]))
      .toEqual(legacy.tickets.map((ticket: { number: number; key: number[] }) => [ticket.number, ...ticket.key]))
    expect(tickets).toEqual(legacy.tickets.map((ticket: { number: number }) => ticket.number))
  })
  it('B4 actual pre-bounded client beside aged new-client tickets: every waiter acquires singly, in the legacy order', async ({ skip }) => {
    const base = await baseSuiteLock(temp(), 'preBoundedP0')
    if (!base.client) { skip(base.unavailable); return }
    const old = base.client
    // The first clock read is the ticket's queue time (waiterRecord); later reads are the real clock, so the ticket is 2 h old.
    const queuedTwoHoursAgo = () => { let first = true; return () => { const shift = first ? 120 * 60_000 : 0; first = false; return Date.now() - shift } }
    const result = await service(temp(), [{ name: 'A1', priority: 'P1', now: queuedTwoHoursAgo() }, { name: 'A2', priority: 'P2', now: queuedTwoHoursAgo() },
      { name: 'old', api: old }, { name: 'P0', priority: 'P0' }])
    expect(result.peak).toBe(1)
    expect(result.order, 'legacy key (bounded order would put P0 first): aged tickets by number, then the fresh P0, then the fresh older client').toEqual(['A1', 'A2', 'P0', 'old'])
  })
})



describe('declared P0 order in a queue older than one hour (bounded P0 bypass): unreadable start time and status', () => {
  it('B8 status shows the level each ticket is ordered by and names the order', () => {
    const root = temp(); const now = Date.now()
    seedBounded(root, { level: 1, startedAt: minutesAgo(now, 90) })
    const budgeted = cli(root, ['status'])
    expect(budgeted.status).toBe(0); expect(budgeted.stdout).toContain('1. P1 exclusive'); expect(budgeted.stdout).toContain('declared P1, size L bonus inactive in legacy order')
    expect(budgeted.stdout).not.toContain('legacy level order')
    expect(JSON.parse(cli(root, ['status', '--json']).stdout)).toMatchObject({ order: 'levels', levelOrder: 'bounded-p0', queue: [{ level: 1, effectiveLevel: 1 }] })
    grantP0(root, 16); const counter = readFileSync(join(root, 'p0-grants'), 'utf8')
    expect(cli(root, ['status']).stdout, 'budget spent: the ticket ages to P0 as before').toContain('1. P0 (declared P1) exclusive')
    seed(root, { level: 2, startedAt: minutesAgo(now, 1) })
    const legacy = cli(root, ['status'])
    expect(legacy.stdout).toContain('legacy level order'); expect(legacy.stdout).toContain('predates bounded P0 order')
    expect(JSON.parse(cli(root, ['status', '--json']).stdout)).toMatchObject({ order: 'levels', levelOrder: 'legacy' })
    seed(root, { level: undefined })
    const compatible = cli(root, ['status'])
    expect(compatible.stdout).toContain('compatibility order'); expect(compatible.stdout, 'compatible mode names only its own order').not.toContain('legacy level order')
    expect(readFileSync(join(root, 'p0-grants'), 'utf8'), 'status never writes the P0 counter').toBe(counter)
  })
})









describe('lane operator release boundary', () => {
  // Each case wraps its argument list in a one-element tuple: a bare array row would be spread into separate callback parameters.
  const releaseArgs: Array<[string[]]> = [[[]], [['--force']], [['--stale-s', '0']]]
  it.each(releaseArgs)('lane release %j refuses before reading or modifying a lock', async (args) => {
    const root = temp(); const held = await lock.acquireSuiteLock({ root, env: envFor(root) })
    const before = readFileSync(join(root, 'lock.d', 'holder.json'), 'utf8')
    try {
      const result = cli(root, ['release', ...args], { WT_SUITE_LOCK_BROKER: join(root, 'missing.sock') })
      expect(result.status, result.stderr).toBe(2)
      expect(result.stderr).toContain('release is not available inside a lane sandbox; the host operator releases the lock')
      expect(readFileSync(join(root, 'lock.d', 'holder.json'), 'utf8')).toBe(before)
    } finally { lock.releaseSuiteLock(held) }
  })
  it('lane release refuses even when its masked lock directory cannot be read', () => {
    const root = temp(); const obstacle = join(root, 'not-directory'); writeFileSync(obstacle, 'untouched')
    const result = cli(root, ['release', '--force'], { WT_SUITE_LOCK_BROKER: join(root, 'missing.sock'), WT_SUITE_LOCK_DIR: obstacle })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('release is not available inside a lane sandbox; the host operator releases the lock')
    expect(result.stderr).not.toContain('ENOTDIR'); expect(readFileSync(obstacle, 'utf8')).toBe('untouched')
  })
})



describe('declaration and isolated environments', () => {
  it.each(['P0', 'P1', 'P2'])('non-sandbox --priority %s overrides an ambient level', (priority) => {
    const root = temp()
    const script = `process.stdout.write(require('fs').readFileSync(${JSON.stringify(join(root, 'lock.d', 'holder.json'))},'utf8'))`
    const result = cli(root, ['run', '--priority', priority, '--', process.execPath, '-e', script], { WT_SUITE_LOCK_PRIORITY: priority === 'P0' ? 'P2' : 'P0' })
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout).level).toBe(Number(priority.slice(1)))
  })
  it('C8 accepts lowercase flags and exports the normalized child level', () => {
    const result = cli(temp(), ['run', '--priority', 'p0', '--', process.execPath, '-e', 'process.stdout.write(process.env.WT_SUITE_LOCK_PRIORITY)'])
    expect(result.status, result.stderr).toBe(0); expect(result.stdout).toBe('P0')
  })
  it('C8b explicit option wins over env; invalid flags exit 2; release is not exported', async () => {
    const root = temp(); const lease = await lock.acquireSuiteLock({ root, env: envFor(root, { WT_SUITE_LOCK_PRIORITY: 'P0' }), priority: 'P2' })
    expect(lease.holder.level).toBe(2); lock.releaseSuiteLock(lease)
    expect(cli(root, ['run', '--priority', 'bad', '--', process.execPath, '-e', '']).status).toBe(2)
    const result = cli(root, ['run', '--priority', 'release', '--', process.execPath, '-e', 'process.stdout.write(process.env.WT_SUITE_LOCK_PRIORITY || "unset")'])
    expect(result.status).toBe(0); expect(result.stdout).toBe('unset')
  })
})

describe('light class holder warning timer', () => {
  registerDirectLightRunTests()
  registerLightRunLifecycleTests()
  registerLightRunOlderBrokerTests()
  registerLightRunStaticLaneTests()
  registerLightRunStaticBrokerTests()
})

// The seam of the light-class watcher and the static lane: only a light grant on the EXCLUSIVE mutex is a
// light lease past its class; a static-lane grant blocks no full suite, so it is never flagged.
const LIGHT_WARNING = 'wt-suite-lock: light lease past its class:'
const lightWarnings = (stderr: string) => stderr.split('\n').filter((line) => line.startsWith(LIGHT_WARNING)).length
const pollingScript = (started: string, finished: string) =>
  `const fs=require('fs');fs.writeFileSync(${JSON.stringify(started)},'x');const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(finished)}))clearInterval(t)},10)`

function watchedRun(root: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [CLI, 'run', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] }); children.push(child)
  let stderr = ''; child.stderr!.on('data', (chunk) => { stderr += String(chunk) })
  const exit = new Promise<number | null>((resolve) => child.once('exit', resolve))
  return { exit, stderr: () => stderr, finish: () => writeFileSync(join(root, 'finish'), 'done') }
}

async function expectWatchedRun(root: string, run: ReturnType<typeof watchedRun>, grant: { held: string; free: string; warns: boolean }) {
  try {
    await waitFor(() => existsSync(join(root, 'started')))
    // The 1 ms warning timer is armed before the command is spawned, so it has fired once the command runs;
    // the no-warning case needs no wait: its count is asserted after the run exits.
    if (grant.warns) await waitFor(() => lightWarnings(run.stderr()) === 1)
    expect(existsSync(join(root, grant.held, 'holder.json')), `${grant.held} holds the run`).toBe(true)
    expect(existsSync(join(root, grant.free, 'holder.json')), `${grant.free} stays free`).toBe(false)
  } finally { run.finish() }
  expect(await run.exit, run.stderr()).toBe(0)
  expect(lightWarnings(run.stderr()), `light warnings with ${grant.held} granted`).toBe(grant.warns ? 1 : 0)
}

const STATIC_LOCK = join('static-lane', 'lock.d')
function registerLightRunStaticLaneTests() {
  it.each([
    { lane: '1', flags: ['--static', '--light'], held: STATIC_LOCK, free: 'lock.d', warns: false },
    { lane: '0', flags: ['--static'], held: 'lock.d', free: STATIC_LOCK, warns: true },
  ])('light class run on the direct route with static lane $lane and $flags warns only on the exclusive mutex', async ({ lane, flags, held, free, warns }) => {
    const root = temp(); const script = pollingScript(join(root, 'started'), join(root, 'finish'))
    const run = watchedRun(root, [...flags, '--', process.execPath, '-e', script],
      envFor(root, { WT_SUITE_LOCK_STATIC_LANE: lane, WT_SUITE_LOCK_LIGHT_HOLD_S: '0' }))
    await expectWatchedRun(root, run, { held, free, warns })
  })
}

function registerLightRunStaticBrokerTests() {
  it.skipIf(process.platform === 'win32').each([
    { name: 'a static request the host keeps in the main queue', flags: ['--static'], wrapper: false, held: 'lock.d', free: STATIC_LOCK, warns: true },
    { name: 'a light request the host grants on the static lane', flags: ['--light'], wrapper: true, held: STATIC_LOCK, free: 'lock.d', warns: false },
  ])('light class run through a broker: $name', async ({ flags, wrapper, held, free, warns }) => {
    const root = temp(); const address = join(root, 'broker.sock'); const script = pollingScript(join(root, 'started'), join(root, 'finish'))
    // `node <dir>/scripts/lint-gate.mjs` is wrapper argv the host classifies as static (staticWrapperCommand: the tool must
    // be the bare word `node`); `node -e` it does not.
    const lintGate = join(root, 'scripts', 'lint-gate.mjs')
    mkdirSync(join(root, 'scripts')); writeFileSync(lintGate, script.replace("const fs=require('fs');", "import fs from 'node:fs';"))
    const broker = createSuiteLockBroker({ env: envFor(root, { WT_SUITE_LOCK_STATIC_LANE: '1' }) }) as net.Server & { releaseAll: () => void }
    await new Promise<void>((resolve) => broker.listen(address, resolve))
    try {
      const run = watchedRun(root, [...flags, '--', ...(wrapper ? ['node', lintGate] : [process.execPath, '-e', script])],
        envFor(root, { WT_SUITE_LOCK_DIR: join(root, 'masked'), WT_SUITE_LOCK_BROKER: address, WT_SUITE_LOCK_STATIC_LANE: '1', WT_SUITE_LOCK_LIGHT_HOLD_S: '0' }))
      await expectWatchedRun(root, run, { held, free, warns })
    } finally { broker.releaseAll(); await new Promise<void>((resolve) => broker.close(() => resolve())) }
  })
}




function registerDirectLightRunTests() {
  it.each([true, false])('light class run process warns exactly once while its command still holds the direct lease (light=%s)', async (light) => {
    const root = temp(); const finished = join(root, 'finish')
    const script = `const fs=require('fs');const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(finished)})){clearInterval(timer)}},10)`
    const child = spawn(process.execPath, [CLI, 'run', ...(light ? ['--light'] : []), '--', process.execPath, '-e', script],
      { env: envFor(root, { WT_SUITE_LOCK_LIGHT_HOLD_S: '0' }), stdio: ['ignore', 'pipe', 'pipe'] }); children.push(child)
    let stderr = ''; child.stderr!.on('data', (chunk) => { stderr += String(chunk) })
    const exit = new Promise<number | null>((resolve) => child.once('exit', resolve))
    try {
      await waitFor(() => light ? stderr.includes('light lease past its class:') : existsSync(join(root, 'lock.d', 'holder.json')))
      expect(lock.readSuiteLock({ root }).held).toBe(true)
    } finally { writeFileSync(finished, 'done'); await exit }
    expect(await exit).toBe(0)
    expect(stderr.split('\n').filter((line) => line.startsWith('wt-suite-lock: light lease past its class:'))).toHaveLength(light ? 1 : 0)
    expect(lock.readSuiteLock({ root }).held).toBe(false)
  })
}

function registerLightRunLifecycleTests() {
  it('light class run arms the watcher from the lease start and clears it when the command ends', async () => {
    const root = temp()
    for (const [key, value] of Object.entries({ WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: '', WT_SUITE_LOCK_LIGHT_HOLD_S: '600' })) vi.stubEnv(key, value)
    const { runSuiteLockCli } = await loadPluginModule('plugin/bin/wt-suite-lock.mjs')
    const armed = vi.spyOn(globalThis, 'setTimeout'); const cleared = vi.spyOn(globalThis, 'clearTimeout')
    const code = await runSuiteLockCli(['run', '--light', '--', process.execPath, '-e', ''])
    expect(code).toBe(0)
    const watchers = armed.mock.calls.flatMap((call, index) => Number(call[1]) > 598_000 && Number(call[1]) <= 600_001 ? [armed.mock.results[index]!.value] : [])
    expect(watchers, `watcher armed near the 600 s bound, saw delays ${JSON.stringify(armed.mock.calls.map((call) => call[1]))}`).toHaveLength(1)
    expect(cleared.mock.calls.map((call) => call[0]), 'the watcher timer is cleared when the command ends').toContain(watchers[0])
    expect(lock.readSuiteLock({ root }).held).toBe(false)
  })
  it('light class run survives a closed stderr and releases the lease only after the command ends', async () => {
    const root = temp(); const done = join(root, 'done')
    const [started, go] = [join(root, 'started'), join(root, 'go')]
    const script = `const fs=require('fs');fs.writeFileSync(${JSON.stringify(started)},'x');const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(go)})){clearInterval(t);fs.writeFileSync(${JSON.stringify(done)},'x')}},10)`
    const child = spawn(process.execPath, [CLI, 'run', '--light', '--', process.execPath, '-e', script],
      { env: envFor(root, { WT_SUITE_LOCK_LIGHT_HOLD_S: '0' }), stdio: ['ignore', 'ignore', 'pipe'] }); children.push(child)
    child.stderr!.destroy()
    const exit = new Promise<number | null>((resolve) => child.once('exit', resolve))
    // The 1 ms warning timer fires, and its write meets the closed stderr, while the command is still being spawned.
    try {
      await waitFor(() => existsSync(started))
      expect(existsSync(done), 'the command is still running').toBe(false)
      expect(lock.readSuiteLock({ root }).held, 'the lease is held while the command runs').toBe(true)
    } finally { writeFileSync(go, 'x'); await exit }
    expect(await exit).toBe(0)
    expect(existsSync(done), 'the run waited for the command').toBe(true)
    expect(lock.readSuiteLock({ root }).held).toBe(false)
  })
}

function registerLightRunOlderBrokerTests() {
  it('light class run behind an older broker is granted exclusive and arms no watcher', async () => {
    const root = temp(); const socket = suiteBrokerAddress(root, 'old-broker.sock'); const requests: Array<Record<string, unknown>> = []
    const server = net.createServer((conn) => {
      conn.on('data', (chunk) => {
        const request = JSON.parse(String(chunk).split('\n')[0]!); requests.push(request)
        if ('light' in request) conn.end('error argv must be an array of strings (only argv and waitS accepted); requested command "unavailable"\n')
        else conn.write('granted old-lease\n')
      })
    })
    const fixture = suiteBrokerFixture(server)
    try {
      await fixture.listen(socket)
      const script = `setTimeout(()=>{},800)`
      const child = spawn(process.execPath, [CLI, 'run', '--light', '--', process.execPath, '-e', script],
        { env: envFor(root, { WT_SUITE_LOCK_BROKER: socket, WT_SUITE_LOCK_LIGHT_HOLD_S: '0' }), stdio: ['ignore', 'pipe', 'pipe'] }); children.push(child)
      let stderr = ''; child.stderr!.on('data', (chunk) => { stderr += String(chunk) })
      expect(await new Promise<number | null>((resolve) => child.once('exit', resolve))).toBe(0)
      // The older broker sees the light request, the exclusive retry, then the run's exit line written at release
      // (the ticket journal's outcome, sent after the grant, never an admission request).
      await waitFor(() => requests.length >= 3)
      expect(requests.map((request) => 'exit' in request ? 'exit' : 'light' in request)).toEqual([true, false, 'exit'])
      expect(stderr).toContain('broker is older')
      expect(stderr, 'an exclusive grant is never reported as an overdue light lease').not.toContain('light lease past its class:')
    } finally { await fixture.close() }
  })
}




describe('read-only status snapshot', () => {
  it('F4 malformed holder and ticket argv objects do not invoke JSON-supplied coercion', async () => {
    const root = temp(); const held = await lock.acquireSuiteLock({ root, env: envFor(root) })
    const record = { ...held.holder, argv: [{ toString: 0 }] }
    writeFileSync(join(root, 'lock.d', 'holder.json'), JSON.stringify(record)); takeTicket(join(root, 'queue.d'), record)
    try { expect(cli(root, ['status']).status).toBe(0); expect(cli(root, ['status', '--json']).status).toBe(0) }
    finally { lock.releaseSuiteLock(held) }
  })
  it('F4 text and JSON status bound a 2000-deep holder and ticket record', async () => {
    const root = temp(); const held = await lock.acquireSuiteLock({ root, env: envFor(root) })
    const nested = '{"nested":'.repeat(2000) + '"leaf"' + '}'.repeat(2000)
    const raw = JSON.stringify(held.holder).slice(0, -1) + ',"metadata":' + nested + '}'
    writeFileSync(join(root, 'lock.d', 'holder.json'), raw); takeTicket(join(root, 'queue.d'), JSON.parse(raw))
    try {
      expect(cli(root, ['status']).status, 'text status must complete for a 2000-deep holder').toBe(0)
      const result = cli(root, ['status', '--json'])
      expect(result.status, 'JSON status must complete for a 2000-deep holder').toBe(0)
      const json = JSON.parse(result.stdout)
      expect(json.holder.metadata.nested.nested.nested.nested).toBe('[truncated]')
      expect(result.stdout.length).toBeLessThan(4000); expect(records(root)).toHaveLength(1)
    } finally { lock.releaseSuiteLock(held) }
  })
  it.each([1, true, 'partial'])('F5 primitive %j remains an unknown ticket in text and JSON status', (primitive) => {
    const root = temp(); const number = takeTicket(join(root, 'queue.d'), primitive)
    const file = join(root, 'queue.d', `${String(number).padStart(16, '0')}.json`)
    expect(cli(root, ['status']).stdout).toContain('unknown')
    const result = cli(root, ['status', '--json']); expect(result.status, `status must treat ${JSON.stringify(primitive)} as unknown without throwing`).toBe(0)
    expect(JSON.parse(result.stdout).queue[0]).toMatchObject({ number, pid: null, level: null, waitedMs: null, stale: false })
    expect(readFileSync(file, 'utf8').trim()).toBe(JSON.stringify(primitive))
    expect(orderSuiteLockTickets([{ number, record: primitive }], { generation: null, grants: 0 }, Date.now()).tickets[0].record).toBeNull()
  })
})

describe('read-only status snapshot: aged holders and service order', () => {
  it('C9 reports holder age and level, aged service order, stale last, safe argv and queue-time waits', async () => {
    const root = temp(); const now = Date.now()
    const held = await lock.acquireSuiteLock({ root, env: envFor(root), startedAt: new Date(now - 3_840_000).toISOString() })
    const aged = seed(root, { level: 2, startedAt: new Date(now - 3_660_000).toISOString(), argv: ['unsafe\n\u001b\u202e'] })
    seed(root, { level: 0 }); const stale = seed(root, { level: undefined, pid: 2147483647 })
    const before = readFileSync(join(root, 'light-grants'), 'utf8')
    try {
      const snapshot = lock.readSuiteLockStatus({ root, env: envFor(root), now: () => now })
      expect(snapshot).toMatchObject({ ageMs: 3_840_000, level: 1, longHold: true, longHoldBoundS: 3600, order: 'levels' })
      expect(snapshot.queue[0]).toMatchObject({ position: 1, number: aged, level: 2, effectiveLevel: 0, waitedMs: 3_660_000, light: false, release: false, stale: false })
      expect(snapshot.queue[0].argv).not.toMatch(/[\x00-\x1f\u202e]/u)
      expect(snapshot.queue[2]).toMatchObject({ number: stale, stale: true })
      const text = cli(root, ['status']).stdout
      expect(text).toContain('held 1 h 04 min'); expect(text).toContain('P1'); expect(text).toContain('long hold:')
      expect(text).toContain('never pre-empts a holder'); expect(text).toContain(`pid ${process.pid}`)
      expect(text).toContain('declared P2'); expect(text).toContain('stale')
      const json = JSON.parse(cli(root, ['status', '--json']).stdout)
      expect(json.queue).toHaveLength(3); expect(json.order).toBe('levels'); expect(json.ageMs).toBeGreaterThanOrEqual(3_840_000)
      expect(records(root)).toHaveLength(3); expect(readFileSync(join(root, 'light-grants'), 'utf8')).toBe(before)
    } finally { lock.releaseSuiteLock(held) }
  })
})

describe('read-only status snapshot: unknowns and sanitising', () => {
  it('C9b names compatible order, unspecified levels, free waiters and invalid bound safely', () => {
    const root = temp(); seed(root, { level: undefined, argv: ['old'] }); seed(root, { level: 0, light: true })
    const text = cli(root, ['status'], { WT_SUITE_LOCK_LONG_HOLD_S: 'bad\n\u001b' })
    expect(text.status).toBe(0); expect(text.stdout).toContain('suite lock free; 2 wait')
    expect(text.stdout).toContain('compatibility order'); expect(text.stdout).toContain('level unspecified')
    expect(text.stderr.trim()).not.toMatch(/[\x00-\x1f]/u)
    const json = JSON.parse(cli(root, ['status', '--json']).stdout)
    expect(json.order).toBe('compatible'); expect(json.queue.map((item: { number: number }) => item.number)).toEqual([2, 1])
    expect(json.queue[1].level).toBeNull(); expect(json.longHoldBoundS).toBe(3600)
  })
  it('C9c unknown numbers stay unknown, heartbeat mtime does not replace startedAt', () => {
    const root = temp(); const number = seed(root, { level: Number.NaN, pid: 'bad\npid', startedAt: 'bad', argv: ['cmd\nforged'] })
    const file = join(root, 'queue.d', `${String(number).padStart(16, '0')}.json`)
    const now = new Date(); utimesSync(file, now, now)
    const snapshot = lock.readSuiteLockStatus({ root, env: envFor(root) })
    expect(snapshot.queue[0]).toMatchObject({ level: null, pid: null, waitedMs: null })
    expect(cli(root, ['status']).stdout).toContain('unknown')
    expect(existsSync(file)).toBe(true)
  })
  it('C9f sanitises nested holder fields in JSON and preserves nullable namespace metadata', async () => {
    const root = temp(); const held = await lock.acquireSuiteLock({ root, env: envFor(root) })
    writeFileSync(join(root, 'lock.d', 'holder.json'), JSON.stringify({ ...held.holder, pidNamespace: null,
      metadata: { 'key\u202e': ['unsafe\n\u001b\u202e'] } }))
    try {
      const json = JSON.parse(cli(root, ['status', '--json']).stdout)
      expect(json.holder.metadata['key?']).toEqual(['unsafe???'])
      expect(json.holder.pidNamespace).toBeNull()
    } finally { lock.releaseSuiteLock(held) }
  })
})

describe('broker host level and protocol compatibility', () => {
  registerBrokerMetadataTests()
  registerBrokerLegacyOrderingTests()
  registerBrokerPriorityTests()
  registerBrokerRequestTests()
  registerBrokerRenewalCompatibilityTests()
  registerBrokerLegacyStatusTests()
  registerBrokerHiddenAdmissionsTests()
})

async function localBroker(extra: Record<string, unknown> = {}) {
  const root = temp(); const address = suiteBrokerAddress(root)
  vi.stubEnv('WT_SUITE_LOCK_DIR', root); vi.stubEnv('WT_SUITE_LOCK_BROKER', ''); vi.stubEnv('WT_SUITE_LEASE', '')
  vi.stubEnv('WT_SUITE_LOCK_PRIORITY', 'P2')
  const server = createSuiteLockBroker({ env: envFor(root, { WT_SUITE_LOCK_PRIORITY: 'P2' }), ...extra }) as net.Server & { releaseAll: () => void }
  const fixture = suiteBrokerFixture(server)
  await fixture.listen(address)
  return { root, address, server, fixture }
}

async function childResult(root: string, args: string[], broker: string) {
  const child = spawn(process.execPath, [CLI, ...args], { env: envFor(root, { WT_SUITE_LOCK_BROKER: broker }), stdio: ['ignore', 'pipe', 'pipe'] }); children.push(child)
  let stdout = ''; let stderr = ''
  child.stdout!.on('data', (chunk) => { stdout += String(chunk) }); child.stderr!.on('data', (chunk) => { stderr += String(chunk) })
  const status = await new Promise<number | null>((resolve) => child.once('exit', resolve))
  return { status, stdout, stderr }
}

function registerBrokerMetadataTests() {
  it('F4 broker status completes with bounded 2000-deep holder metadata', async () => {
    const { root, address, server, fixture } = await localBroker()
    let held: { holder: Record<string, unknown> } | undefined
    try {
      held = await lock.acquireSuiteLock({ root, env: envFor(root) })
      const raw = JSON.stringify(held!.holder).slice(0, -1) + ',"metadata":' + '{"nested":'.repeat(2000) + '"leaf"' + '}'.repeat(2000) + '}'
      writeFileSync(join(root, 'lock.d', 'holder.json'), raw)
      const snapshot = await lock.readBrokerSuiteLock(address)
      expect(snapshot.held).toBe(true); expect(snapshot.holder.metadata.nested.nested.nested.nested).toBe('[truncated]')
      expect(JSON.stringify(snapshot).length).toBeLessThan(4000)
    } finally { server.releaseAll(); await fixture.close(); if (held) lock.releaseSuiteLock(held) }
  })
}

function registerBrokerLegacyOrderingTests() {
  it.for(['preLevels', 'preRelease'] as const)('C4c actual %s broker agrees with a new light waiter', { timeout: 15_000 }, async (role, { skip }) => {
    const archiveRoot = temp(); const base = await baseSuiteLock(archiveRoot, role)
    if (!base.client) { skip(base.unavailable); return }
    const oldBroker = await import(pathToFileURL(join(archiveRoot, 'plugin/bin/lib/host/lane-suite-lock-broker.mjs')).href)
    const root = temp(); const address = suiteBrokerAddress(root, 'old.sock')
    vi.stubEnv('WT_SUITE_LOCK_DIR', root); vi.stubEnv('WT_SUITE_LOCK_BROKER', ''); vi.stubEnv('WT_SUITE_LEASE', '')
    const holder = await lock.acquireSuiteLock({ root, env: envFor(root) })
    const server = oldBroker.createSuiteLockBroker() as net.Server & { releaseAll: () => void }
    const fixture = suiteBrokerFixture(server)
    let socket: net.Socket | undefined; let text = ''
    try {
      await fixture.listen(address)
      socket = net.connect(address)
      socket.on('error', () => socket?.destroy())
      socket.on('data', (chunk) => { text += String(chunk) }); socket.write('{"argv":["old-exclusive"],"waitS":5}\n')
      await waitFor(() => records(root).length === 1)
      const pending = lock.acquireSuiteLock({ root, env: envFor(root), priority: 'P0', light: true, waitS: 5, pollMs: 10 })
      void pending.catch(() => {})
      await waitFor(() => records(root).length === 2); lock.releaseSuiteLock(holder)
      const lease = await pending
      expect(text, 'old broker must still wait while the new light holder is inside').not.toContain('granted ')
      lock.releaseSuiteLock(lease); await waitFor(() => text.includes('granted '))
    } finally { socket?.destroy(); server.releaseAll(); await fixture.close(); lock.releaseSuiteLock(holder) }
  })
}

function registerBrokerPriorityTests() {
  it.each([undefined, 'P0'])('C7 host env/option level %s applies and sandbox flag is ignored', async (priority) => {
    const { root, address, server, fixture } = await localBroker({ priority })
    try {
      const result = await childResult(root, ['run', '--priority', 'P0', '--', process.execPath, '-e', `process.stdout.write(require('fs').readFileSync(${JSON.stringify(join(root, 'lock.d', 'holder.json'))},'utf8'))`], address)
      expect(result.status, result.stderr).toBe(0); expect(result.stderr).toContain("host sets a lane's priority")
      expect(JSON.parse(result.stdout).level).toBe(priority ? 0 : 2)
      expect((await childResult(root, ['run', '--priority', 'release', '--', process.execPath, '-e', ''], address)).status).toBe(2)
      expect(JSON.parse((await childResult(root, ['status', '--json'], address)).stdout)).toMatchObject({ queue: [], order: 'levels', longHoldBoundS: 3600 })
    } finally { server.releaseAll(); await fixture.close() }
  }, 15_000)
}

function registerBrokerRequestTests() {
  it('C7b never sends a level-related field and refuses injected broker request levels', async () => {
    const root = temp(); const address = suiteBrokerAddress(root, 'mock.sock'); let request: Record<string, unknown> = {}
    const server = net.createServer((socket) => socket.once('data', (chunk) => { request = JSON.parse(String(chunk)); socket.write('granted fixed\n') }))
    const fixture = suiteBrokerFixture(server)
    try {
      await fixture.listen(address)
      const lease = await lock.acquireSuiteLock({ priority: 'P0', env: envFor(root, { WT_SUITE_LOCK_BROKER: address, WT_SUITE_LOCK_PRIORITY: 'P0' }) })
      lock.releaseSuiteLock(lease); expect(Object.keys(request).sort()).toEqual(['argv', 'waitS'])
    } finally { await fixture.close() }
    const broker = await localBroker()
    try {
      const reply = await rejectedLevelReply(broker.address)
      expect(reply).toContain('error argv must be an array')
    } finally { broker.server.releaseAll(); await broker.fixture.close() }
  })
}

function registerBrokerRenewalCompatibilityTests() {
  it('C7c renewal line renews a new watchdog and actual develop ignores the added line', async ({ skip }) => {
    const base = await baseSuiteLock(temp(), 'preLevels')
    if (!base.client) { skip(base.unavailable); return }
    const old = base.client; const root = temp(); const address = suiteBrokerAddress(root, 'renew.sock')
    const server = net.createServer((socket) => socket.once('data', () => renewBrokerFixture(socket)))
    const fixture = suiteBrokerFixture(server)
    try {
      await fixture.listen(address)
      const lease = await lock.acquireSuiteLock({ waitS: 0.1, env: envFor(root, { WT_SUITE_LOCK_BROKER: address }) })
      expect(lease.holder.leaseId).toBe('renewed'); lock.releaseSuiteLock(lease)
      const older = await old.acquireSuiteLock({ waitS: 3, env: envFor(root, { WT_SUITE_LOCK_BROKER: address }) })
      expect(older.holder.leaseId).toBe('renewed'); old.releaseSuiteLock(older)
      await expect(old.acquireSuiteLock({ waitS: 0.1, env: envFor(root, { WT_SUITE_LOCK_BROKER: address }) })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    } finally { await fixture.close() }
  }, 15_000)
}

function registerBrokerLegacyStatusTests() {
  it.each(['text', 'json'])('C9d an older broker status reply explicitly says the queue is unavailable (%s)', async (mode) => {
    const root = temp(); const address = suiteBrokerAddress(root, 'old-status.sock')
    const server = net.createServer((socket) => socket.once('data', () => socket.end('status {"held":false,"holder":null}\n')))
    const fixture = suiteBrokerFixture(server)
    try {
      await fixture.listen(address)
      const result = await childResult(root, mode === 'json' ? ['status', '--json'] : ['status'], address)
      expect(result.stdout).toContain('queue unavailable from an older broker')
      if (mode === 'json') expect(JSON.parse(result.stdout).queue).toBeNull()
    }
    finally { await fixture.close() }
  })
}

function registerBrokerHiddenAdmissionsTests() {
  it('C7d host broker publishes renewal for admissions it never observes as holders', async () => {
    const { root, address, server, fixture } = await localBroker({ priority: 'P1' })
    let text = ''; let socket: net.Socket | undefined
    try {
      recordAdmissionGrant(root); seed(root)
      socket = net.connect(address)
      socket.on('error', () => socket?.destroy())
      socket.on('data', (chunk) => { text += String(chunk) }); socket.write('{"argv":["waiting"],"waitS":0.4}\n')
      await waitFor(() => text.includes('progress '))
      for (let index = 0; index < 4; index += 1) {
        const previous = text.length; recordAdmissionGrant(root)
        await waitFor(() => text.slice(previous).includes('renew '))
      }
      expect(readAdmissionCounter(root).grants).toBe(5)
      expect(readLightCounter(root).grants).toBe(0)
    } finally { socket?.destroy(); server.releaseAll(); await fixture.close() }
  })
}

async function rejectedLevelReply(address: string) {
  const socket = net.connect(address)
  try {
    return await new Promise<string>((resolve, reject) => {
      let text = ''
      socket.once('error', reject)
      socket.on('data', (chunk) => { text += String(chunk) })
      socket.once('end', () => resolve(text))
      socket.write(JSON.stringify({ argv: ['x'], waitS: 1, level: 0 }) + '\n')
    })
  } finally { socket.destroy() }
}

describe('broker fixture platform and lifecycle locks', () => {
  registerBrokerFixtureTeardownTests()
  registerBrokerFixtureEpipeTest()
  registerBrokerFixturePeerCloseTest()
})


function registerBrokerFixtureTeardownTests() {
  it('rejects a listen failure instead of leaving a pending listen promise', async () => {
    const fixture = suiteBrokerFixture(net.createServer())
    try { await expect(fixture.listen(temp())).rejects.toHaveProperty('code') }
    finally { await fixture.close() }
  })
  it('closes accepted sockets before server teardown completes', async () => {
    const fixture = suiteBrokerFixture(net.createServer()); let socket: net.Socket | undefined
    try {
      const address = suiteBrokerAddress(temp()); await fixture.listen(address)
      socket = net.connect(address); socket.on('error', () => socket?.destroy())
      await waitFor(() => fixture.sockets.size === 1)
      const closing = fixture.close()
      expect([...fixture.sockets].every((peer) => peer.destroyed), 'teardown destroys every accepted socket immediately').toBe(true)
      await closing
      expect(fixture.sockets.size).toBe(0)
    } finally { socket?.destroy(); await fixture.close() }
  })
}


function registerBrokerFixtureEpipeTest() {
  it.each(['EPIPE', 'ECONNRESET'])('handles a transport %s on the next renewal tick without an uncaught error', (code) => {
    const helper = new URL('./helpers/suite-broker-fixture.ts', import.meta.url).href
    // The transport accepts the initial progress, then deterministically reports its peer gone.
    // Running in a child makes a missing error listener observable as an uncaught EPIPE exit.
    const script = `import net from 'node:net';import {renewBrokerFixture} from ${JSON.stringify(helper)};
      const socket=new net.Socket();let peerClosed=false;
      socket._write=(_chunk,_encoding,callback)=>callback(peerClosed?Object.assign(new Error('write '+${JSON.stringify(code)}),{code:${JSON.stringify(code)}}):null);
      const stop=renewBrokerFixture(socket,1000,10);peerClosed=true;
      socket.once('close',()=>{stop();process.stdout.write('renewal stopped\\n')});`
    const result = spawnSync(process.execPath, ['--import', TSX_IMPORT, '--input-type=module', '-e', script], {
      cwd: join(ROOT, 'toolkit'), env: envFor(temp()), encoding: 'utf8', timeout: 30_000,
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe('renewal stopped\n')
  })
}

function registerBrokerFixturePeerCloseTest() {
  it('stops renewal when a real peer closes before the next timer tick', () => {
    const helper = new URL('./helpers/suite-broker-fixture.ts', import.meta.url).href
    const address = suiteBrokerAddress(temp(), 'peer-close.sock')
    const script = `import net from 'node:net';import {renewBrokerFixture} from ${JSON.stringify(helper)};
      let peer,client,stop=()=>{},finishTimer;let ended;
      const end=new Promise(resolve=>{ended=resolve});
      const server=net.createServer({allowHalfOpen:true},socket=>{
        peer=socket;socket.once('data',()=>{stop=renewBrokerFixture(socket,1000,10)});
        const finish=()=>{finishTimer??=setTimeout(ended,100)};
        socket.once('end',finish);socket.once('close',finish);
      });
      try {
        await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(${JSON.stringify(address)},resolve)});
        client=net.connect(${JSON.stringify(address)});client.on('error',error=>{throw error});
        client.once('data',()=>client.destroy());client.write('request\\n');
        await end;process.stdout.write('peer closed cleanly\\n');
      } finally {clearTimeout(finishTimer);stop();client?.destroy();peer?.destroy();await new Promise(resolve=>server.close(resolve))}`
    const result = spawnSync(process.execPath, ['--import', TSX_IMPORT, '--input-type=module', '-e', script], {
      cwd: join(ROOT, 'toolkit'), env: envFor(temp()), encoding: 'utf8', timeout: 30_000,
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe('peer closed cleanly\n')
  })
}
