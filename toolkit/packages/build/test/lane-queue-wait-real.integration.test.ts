// Integration: verifies real Linux process ancestry, broker tickets and polling-shell queue discounts.
//
// The shape is the one measured on a live host: a `wt-lane.mjs --worker` process with two children,
// a suite-lock broker that holds the queue ticket itself, and a sandbox wrapper chain ending in an
// `opencode` process (many threads, a listening socket) whose only child polls with `sleep`.
// Here the worker, the broker and the lane are real processes under a temp host state and a temp
// suite lock; `opencode` is a symlink to node running a local script, never a model CLI.
//
// This file imports only the counter (which exists on every revision), so on a tree without the
// queue-wait route it fails by ASSERTION, not by a missing module.

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const LIB = join(REPO_ROOT, 'plugin/bin/lib')
const libUrl = (name: string) => pathToFileURL(join(LIB, name)).href
const { countLaneProcessesReal } = await import(libUrl('wt-lane-saturation-core.mjs'))
const { laneHostDir } = await import(libUrl('host/lane-host-dir.mjs'))
const { currentPidNamespace, processStartTime } = await import(libUrl('host/pid-namespace.mjs'))
const { createBrokerQueueState } = await import(libUrl('host/lane-suite-queue.mjs'))
const { insideChildUserNamespace } = await import(libUrl('host/lane-sandbox.mjs'))

function skipReason(): string | null {
  if (process.platform !== 'linux') return 'needs Linux /proc'
  if (insideChildUserNamespace() !== false) return 'inside a user namespace or lane sandbox, where the host-state override is ignored'
  return null
}
const SKIP = skipReason()

const WORKER_SOURCE = `
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const root = process.env.LQW_ROOT
const broker = spawn(process.execPath, [root + '/bin/lane-suite-lock-broker.mjs', '--root', process.env.LQW_WORK], { stdio: 'ignore' })
const one = '"$1" "$2"; ec=$?; exit $ec'
const two = '"$1" "$2" & "$1" "$2"; wait'
const sh = spawn('sh', ['-c', process.env.LQW_TWO === '1' ? two : one, 'sh', root + '/bin/opencode', root + '/bin/opencode-script.mjs'], { stdio: 'ignore' })
writeFileSync(root + '/pids.json', JSON.stringify({ broker: broker.pid, sh: sh.pid }))
setInterval(() => {}, 1000)
`

const BROKER_SOURCE = `
import { writeFileSync } from 'node:fs'
const { acquireSuiteLock } = await import(process.env.LQW_SUITE_LOCK_URL)
acquireSuiteLock({ env: process.env, argv: ['lane-broker-standin'], waitS: 600, noticeMs: 600000 })
  .catch((error) => { writeFileSync(process.env.LQW_ROOT + '/broker-error', String(error.stack ?? error)); process.exit(1) })
setInterval(() => {}, 1000)
`

const OPENCODE_SOURCE = `
import net from 'node:net'
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
process.title = 'opencode'
const root = process.env.LQW_ROOT
const server = net.createServer().listen(root + '/s' + process.pid + '.sock')
spawn('sh', ['-c', 'while :; do sleep 30; done'], { stdio: 'ignore' })
if (process.env.LQW_BUSY === '1') spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
server.on('listening', () => writeFileSync(root + '/ready-' + process.pid, ''))
`

interface Options { two?: boolean, busy?: boolean }
interface Fixture {
  root: string, work: string, lockRoot: string, runId: string, worker: ChildProcess
  pids: { worker: number, broker: number, sh: number }, lanes: number[], recordFile: string
}

const started: Fixture[] = []
const restores: Array<() => void> = []

function setEnv(name: string, value: string) {
  const previous = process.env[name]
  process.env[name] = value
  restores.push(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous })
}

function writeScripts(root: string) {
  mkdirSync(join(root, 'bin'))
  writeFileSync(join(root, 'bin/wt-lane.mjs'), WORKER_SOURCE)
  writeFileSync(join(root, 'bin/lane-suite-lock-broker.mjs'), BROKER_SOURCE)
  writeFileSync(join(root, 'bin/opencode-script.mjs'), OPENCODE_SOURCE)
  symlinkSync(process.execPath, join(root, 'bin/opencode'))
}

function holdLockAsTestProcess(lockRoot: string) {
  mkdirSync(join(lockRoot, 'lock.d'), { recursive: true })
  writeFileSync(join(lockRoot, 'lock.d/holder.json'), JSON.stringify({ pid: process.pid, startTime: processStartTime(process.pid),
    pidNamespace: currentPidNamespace(), startedAt: new Date().toISOString() }))
}

async function waitFor(what: string, ready: () => boolean, patienceMs = 20_000) {
  const deadline = Date.now() + patienceMs
  while (Date.now() < deadline) {
    if (ready()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`fixture did not reach: ${what}`)
}

function childrenOf(pid: number): number[] {
  try {
    return readdirSync(`/proc/${pid}/task`).flatMap((tid) => readFileSync(`/proc/${pid}/task/${tid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number))
  } catch { return [] }
}

function commOf(pid: number): string {
  try { return readFileSync(`/proc/${pid}/comm`, 'utf8').trim() } catch { return '' }
}

function hasSleepBelow(pid: number): boolean {
  return childrenOf(pid).some((child) => commOf(child) === 'sleep' || hasSleepBelow(child))
}

function laneProcesses(root: string): number[] {
  return readdirSync(root).filter((name) => name.startsWith('ready-')).map((name) => Number(name.slice('ready-'.length)))
}

function queueTickets(lockRoot: string): string[] {
  try { return readdirSync(join(lockRoot, 'queue.d')).filter((name) => name.endsWith('.json')) } catch { return [] }
}

function spawnWorker(root: string, work: string, runId: string, lockRoot: string, options: Options) {
  const env = { ...process.env, LQW_ROOT: root, LQW_WORK: work, LQW_SUITE_LOCK_URL: libUrl('suite-lock.mjs'),
    LQW_TWO: options.two ? '1' : '0', LQW_BUSY: options.busy ? '1' : '0',
    WT_SUITE_LOCK_DIR: lockRoot, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: '', WT_SUITE_LOCK: '1', WT_SUITE_LOCK_STATIC_LANE: '0' }
  return spawn(process.execPath, [join(root, 'bin/wt-lane.mjs'), '--worker', '--dir', work, '--run-id', runId],
    { env, stdio: 'ignore', detached: true })
}

async function startFixture(options: Options = {}): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'lqw-'))
  const work = join(root, 'work'), lockRoot = join(root, 'lock'), runId = `${Date.now()}-${process.pid}`
  mkdirSync(work)
  writeScripts(root)
  setEnv('WT_LANE_HOST_STATE', join(root, 'state'))
  setEnv('WT_SUITE_LOCK_DIR', lockRoot)
  holdLockAsTestProcess(lockRoot)
  const worker = spawnWorker(root, work, runId, lockRoot, options)
  const fixture = { root, work, lockRoot, runId, worker, pids: { worker: worker.pid!, broker: 0, sh: 0 }, lanes: [] as number[],
    recordFile: join(laneHostDir(work), 'supervision', `${runId}.json`) }
  started.push(fixture)
  await waitFor('worker pids', () => existsSync(join(root, 'pids.json')))
  Object.assign(fixture.pids, JSON.parse(readFileSync(join(root, 'pids.json'), 'utf8')))
  await waitFor('lane processes ready', () => laneProcesses(root).length === (options.two ? 2 : 1))
  fixture.lanes = laneProcesses(root)
  await waitFor('polling sleeps', () => fixture.lanes.every(hasSleepBelow))
  await waitFor('broker ticket', () => queueTickets(lockRoot).length > 0)
  return fixture
}

function stopFixture(fixture: Fixture) {
  try { process.kill(-fixture.pids.worker, 'SIGKILL') } catch { /* already gone */ }
  rmSync(fixture.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

function queueWait(runId: string, status: 'queued' | 'running') {
  const queue = createBrokerQueueState(runId)
  const request = queue.track()
  if (status === 'queued') request.waiting()
  else request.holding()
  return queue.snapshot(runId)
}

function writeRecord(fixture: Fixture, overrides: Record<string, unknown> = {}) {
  const record = { runId: fixture.runId, state: 'running', workerPid: fixture.pids.worker, workerStartTime: processStartTime(fixture.pids.worker),
    childPid: fixture.pids.sh, childStartTime: processStartTime(fixture.pids.sh), queueWait: queueWait(fixture.runId, 'queued'), ...overrides }
  mkdirSync(dirname(fixture.recordFile), { recursive: true })
  writeFileSync(fixture.recordFile, JSON.stringify(record))
}

const countOwned = (fixture: Fixture) => countLaneProcessesReal(['opencode'], fixture.lanes)

function expectExcluded(fixture: Fixture) {
  expect(countOwned(fixture)).toMatchObject({ state: 'ok', count: 0, liveCount: 1, excludedCount: 1 })
}

function expectCounted(fixture: Fixture) {
  expect(countOwned(fixture)).toMatchObject({ state: 'ok', count: 1, liveCount: 1, excludedCount: 0 })
}

async function withFixture(options: Options, body: (fixture: Fixture) => void | Promise<void>) {
  const fixture = await startFixture(options)
  writeRecord(fixture)
  await body(fixture)
}

afterEach(() => {
  for (const fixture of started.splice(0)) stopFixture(fixture)
  for (const restore of restores.splice(0).reverse()) restore()
})

// Each case first proves the unmodified fixture IS discounted (so a counted result cannot be a
// vacuous pass), then removes exactly one proof and expects the lane to count again.
function registerSupervisionTests() {
  it('discounts a lane whose broker is queued behind another holder', () => withFixture({}, expectExcluded), 60_000)

  it('counts a lane whose supervision record says running', () => withFixture({}, (fixture) => {
    expectExcluded(fixture)
    writeRecord(fixture, { queueWait: queueWait(fixture.runId, 'running') })
    expectCounted(fixture)
  }), 60_000)

  it('counts a lane with no supervision record', () => withFixture({}, (fixture) => {
    expectExcluded(fixture)
    rmSync(fixture.recordFile)
    expectCounted(fixture)
  }), 60_000)

  it('counts a lane whose record names a worker start time off by one', () => withFixture({}, (fixture) => {
    expectExcluded(fixture)
    writeRecord(fixture, { workerStartTime: processStartTime(fixture.pids.worker) + 1 })
    expectCounted(fixture)
  }), 60_000)

  it('counts a lane whose record child is not an ancestor of it', () => withFixture({}, (fixture) => {
    expectExcluded(fixture)
    writeRecord(fixture, { childPid: fixture.pids.broker, childStartTime: processStartTime(fixture.pids.broker) })
    expectCounted(fixture)
  }), 60_000)

}

function registerBrokerTests() {
  it('counts a lane whose record stays queued after its broker ticket is gone', () => withFixture({}, (fixture) => {
    expectExcluded(fixture)
    // A stopped broker cannot re-create its ticket, so the stale record is what remains.
    process.kill(fixture.pids.broker, 'SIGSTOP')
    for (const name of queueTickets(fixture.lockRoot)) rmSync(join(fixture.lockRoot, 'queue.d', name))
    expectCounted(fixture)
  }), 60_000)

  it('counts a lane whose broker ticket stopped being refreshed', () => withFixture({}, (fixture) => {
    expectExcluded(fixture)
    process.kill(fixture.pids.broker, 'SIGSTOP')
    const old = new Date(Date.now() - 120_000)
    for (const name of queueTickets(fixture.lockRoot)) utimesSync(join(fixture.lockRoot, 'queue.d', name), old, old)
    expectCounted(fixture)
  }), 60_000)

  it('counts a lane once the lock holder is the broker itself', () => withFixture({}, (fixture) => {
    expectExcluded(fixture)
    writeFileSync(join(fixture.lockRoot, 'lock.d/holder.json'), JSON.stringify({ pid: fixture.pids.broker,
      startTime: processStartTime(fixture.pids.broker), pidNamespace: currentPidNamespace(), startedAt: new Date().toISOString() }))
    expectCounted(fixture)
  }), 60_000)

}

function registerWorkingTests() {
  it('counts a lane that runs a tool other than a polling shell', () => withFixture({ busy: true }, (fixture) => {
    writeRecord(fixture)
    expectCounted(fixture)
  }), 60_000)

  it('discounts only one of two lanes that share a run', () => withFixture({ two: true }, (fixture) => {
    expect(countOwned(fixture)).toMatchObject({ state: 'ok', count: 1, liveCount: 2, excludedCount: 1 })
  }), 60_000)
}

describe.skipIf(SKIP !== null)(`lane queue-wait discount with real processes (${SKIP ?? 'runs on this host'})`, () => {
  registerSupervisionTests()
  registerBrokerTests()
  registerWorkingTests()
})
