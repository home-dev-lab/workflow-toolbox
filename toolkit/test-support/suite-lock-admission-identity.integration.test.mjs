// integration: queued launchers and watchdog publication require simultaneous kernel processes.
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { childClosed } from './suite-lock-admission-fixtures.mjs'
import { startedWriter, waitForStarted } from './suite-lock-admission-events.mjs'

const scratch = mkdtempSync(path.join(os.tmpdir(), 'suite-identity-'))
const source = process.env.WT_ADMISSION_BIN ?? path.resolve(import.meta.dirname, '../../plugin/bin')
cpSync(source, path.join(scratch, 'bin'), { recursive: true })
mkdirSync(path.join(scratch, '.claude-plugin'))
cpSync(new URL('../../plugin/.claude-plugin/plugin.json', import.meta.url), path.join(scratch, '.claude-plugin/plugin.json'))
function instrument(file, before, replacement) {
  const target = path.join(scratch, 'bin', file)
  const text = readFileSync(target, 'utf8')
  assert.ok(text.includes(before), `instrumentation must match ${file}`)
  writeFileSync(target, text.replace(before, replacement))
}
instrument('lib/host/suite-lock-reservations.mjs', 'child = spawn(process.execPath,',
  "process.stderr.write('identity-watchdog-spawn\\n'); child = spawn(process.execPath,")
instrument('lib/host/suite-lock-reservations.mjs', 'function reservationSection(root, critical) {',
  "function reservationSection(root, critical) { process.stderr.write('identity-reservation-writer\\n');")
instrument('lib/suite-lock.mjs', 'function tryTakeLock(lockDir, holder, options) {',
  "function tryTakeLock(lockDir, holder, options) { process.stderr.write('identity-legacy-acquire\\n');")
instrument('lib/suite-lock.mjs', '  outcome = suiteLockReleaseOutcome(lease, outcome)',
  "  process.stderr.write('identity-legacy-release\\n'); outcome = suiteLockReleaseOutcome(lease, outcome)")
const machine = { cores: 20, load: 0, loadLimit: 20, memMiB: 30000, totalMiB: 40000, availableMiB: 31024, floorMiB: 1024 }
writeFileSync(path.join(scratch, 'bin/lib/host/suite-lock-machine.mjs'), `
export const reservationHostSupported = (platform = process.platform) => ['linux', 'darwin'].includes(platform)
export const readSuiteMachine = () => (${JSON.stringify(machine)})
export const isWsl = () => false
export const startWindowsMemoryReader = () => { throw new Error('unexpected Windows reader in fixture') }
`)
const children = new Set()
after(() => { for (const child of children) child.kill('SIGKILL'); rmSync(scratch, { recursive: true, force: true }) })
const imported = (file) => import(pathToFileURL(path.join(scratch, 'bin/lib', file)))
const host = await imported('host/suite-lock-reservations.mjs')
const lock = await imported('suite-lock.mjs')
const { currentPidNamespace, processStartTime } = await imported('host/pid-namespace.mjs')
const cli = path.join(scratch, 'bin/wt-suite-lock.mjs')
const pause = () => new Promise((resolve) => setTimeout(resolve, 20))
const rootFor = (name) => mkdtempSync(path.join(scratch, `${name}-`))
const enable = (root) => writeFileSync(path.join(root, 'admission-reservation.enabled'), '')
const measured = (cores = 1, memMiB = 100, fields = {}) => ({ jobClass: 'repo:check', release: {
  exit: 0, overlaps: [], resources: { peakCores: cores, peakMemMiB: memMiB, wallMs: 1000, unknownReasons: [] }, ...fields,
} })
const history = (count = 3) => Array.from({ length: count }, () => measured())
const processTest = (name, fn) => test(name, { skip: process.platform === 'win32' }, fn)

async function until(check, message) {
  const end = Date.now() + 8000
  while (Date.now() < end) { if (check()) return; await pause() }
  assert.fail(message)
}

async function warmSupervisor(root) {
  const generation = `${path.basename(root)}-supervised`
  const child = spawn(process.execPath, [path.join(scratch, 'bin/lib/host/suite-lock-watchdog.mjs'), root, generation], { stdio: 'ignore' })
  children.add(child)
  writeFileSync(path.join(root, 'reservations.json'), JSON.stringify({ version: 1, generation, holders: [], bypasses: {},
    createdAt: Date.now(), watchdog: { pid: child.pid, startTime: processStartTime(child.pid), pidNamespace: currentPidNamespace(), heartbeat: 0 } }))
  await until(() => host.readReservationState(root)?.watchdog.heartbeat > 0, 'private watchdog must publish its first heartbeat')
}

function environment(root, overrides = {}) {
  const env = { ...process.env, WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK: '1', WT_SUITE_LEASE: '', WT_SUITE_LOCK_BROKER: '' }
  for (const key of ['WT_SUITE_LOCK_ADMISSION', 'WT_SUITE_LOCK_JOB_CLASS', 'WT_SUITE_LEASE_MODE',
    'WT_SUITE_LEASE_RESERVATION', 'WT_SUITE_LEASE_RESERVATION_CORES', 'WT_SUITE_LEASE_RESERVATION_MEM_MIB']) delete env[key]
  return { ...env, ...overrides }
}

function launch(root, flags = [], overrides = {}, script) {
  const body = script ?? `const fs=require('fs'),p=${JSON.stringify(root)};
${startedWriter};publishStarted(p+'/started',JSON.stringify(process.env));
const t=setInterval(()=>{if(fs.existsSync(p+'/done')){clearInterval(t)}},20)`
  const child = spawn(process.execPath, [cli, 'run', ...flags, '--', process.execPath, '-e', body], {
    env: environment(root, overrides), stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.add(child)
  let stderr = ''
  let stdout = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  child.stdout.on('data', (chunk) => { stdout += chunk })
  return { child, stderr: () => stderr, stdout: () => stdout, ended: childClosed(child) }
}

async function finish(run, root) {
  writeFileSync(path.join(root, 'done'), '')
  const code = await run.ended
  children.delete(run.child)
  return code
}

async function inspectRun(root, flags, env, inspect) {
  const run = launch(root, flags, env)
  try {
    await waitForStarted(root, path.join(root, 'started'), run.child)
    assert.equal(run.child.exitCode, null, run.stderr())
    await inspect(run, JSON.parse(readFileSync(path.join(root, 'started'), 'utf8')))
  } finally { assert.equal(await finish(run, root), 0, run.stderr()) }
  return run
}

async function statusOutput(root, flags = []) {
  const child = spawn(process.execPath, [cli, 'status', ...flags], { env: environment(root), stdio: ['ignore', 'pipe', 'pipe'] })
  let text = ''
  child.stdout.on('data', (chunk) => { text += chunk })
  assert.equal(await new Promise((resolve) => child.once('exit', resolve)), 0)
  return text
}

function assertUnmanaged(root, env) {
  for (const name of ['reservations.json', 'reservation-write.d', 'watchdog.log']) {
    assert.equal(existsSync(path.join(root, name)), false, `default-off must not create ${name}`)
  }
  const holder = JSON.parse(readFileSync(path.join(root, 'lock.d/holder.json'), 'utf8'))
  assert.equal(holder.reservationProtocol, undefined, 'default-off must use the legacy acquisition')
  for (const name of ['WT_SUITE_LEASE_MODE', 'WT_SUITE_LEASE_RESERVATION', 'WT_SUITE_LEASE_RESERVATION_CORES', 'WT_SUITE_LEASE_RESERVATION_MEM_MIB']) {
    assert.equal(env[name], undefined, 'unmanaged child has no managed lease variables')
  }
}

processTest('off queued run never publishes reservation or owned-section files with a watched positive control', async () => {
  for (const managed of [false, true]) {
    const root = rootFor('watched')
    if (managed) enable(root)
    const seen = new Set()
    const sample = () => {
      for (const name of readdirSync(root)) seen.add(name)
      try { for (const name of readdirSync(path.join(root, 'reclaim.d'))) seen.add(`reclaim.d/${name}`) } catch { /* between sections */ }
    }
    sample()
    const watcher = setInterval(sample, 5)
    try { await queuedPair(root, {}, managed) } finally { sample(); clearInterval(watcher) }
    const additions = [...seen].filter((name) => /intent|owner\.json|reservation|watchdog/.test(name))
    if (managed) assert.ok(additions.includes('reservations.json'), 'watcher positive control must see reservation state')
    else assert.deepEqual(additions, [], 'off-path watcher must never see owned or reservation files')
  }
})

processTest('marker creates managed state and a live watchdog', async () => {
  const root = rootFor('enabled')
  enable(root)
  const run = await inspectRun(root, [], {}, (_run, env) => {
    const state = host.readReservationState(root)
    assert.equal(state.holders.length, 1, 'enabled control must create reservation state')
    assert.ok(state.watchdog.pid > 0, 'enabled control must spawn a watchdog')
    assert.doesNotThrow(() => process.kill(state.watchdog.pid, 0))
    assert.equal(JSON.parse(readFileSync(path.join(root, 'lock.d/holder.json'))).reservationProtocol, 1)
    assert.equal(env.WT_SUITE_LEASE_MODE, 'exclusive')
  })
  assert.match(run.stderr(), /identity-watchdog-spawn/, 'enabled control must exercise the actual watchdog spawn')
  assert.match(run.stderr(), /identity-reservation-writer/)
})

async function queuedPair(root, overrides, managed) {
  let waiter
  const run = await inspectRun(root, [], overrides, async (_run, env) => {
    if (!managed) assertUnmanaged(root, env)
    else assert.equal(host.readReservationState(root)?.holders.length, 1, 'marker control creates managed state')
    waiter = launch(root, [], overrides, `require('fs').writeFileSync(${JSON.stringify(path.join(root, 'waiter-started'))},JSON.stringify(process.env))`)
    await until(() => lock.readSuiteLockStatus({ root }).queue.length === 1, 'second run must wait behind the holder')
    assert.equal(existsSync(path.join(root, 'waiter-started')), false, 'queued command must not start early')
    if (!managed) assertUnmanaged(root, env)
  })
  assert.equal(await waiter.ended, 0, waiter.stderr())
  children.delete(waiter.child)
  const env = JSON.parse(readFileSync(path.join(root, 'waiter-started'), 'utf8'))
  if (!managed) {
    assert.equal(env.WT_SUITE_LEASE_MODE, undefined)
    for (const name of ['reservations.json', 'reservation-write.d', 'watchdog.log']) assert.equal(existsSync(path.join(root, name)), false)
    for (const entry of [run, waiter]) assert.doesNotMatch(entry.stderr(), /identity-(?:watchdog-spawn|reservation-writer)/)
  } else assert.match(run.stderr(), /identity-watchdog-spawn/)
  return [run, waiter]
}

processTest('reservation environment cannot enable admission without a marker through a complete queued run', async () => {
  for (const marker of [false, true]) {
    const root = rootFor('marker-only')
    if (marker) enable(root)
    const runs = await queuedPair(root, { WT_SUITE_LOCK_ADMISSION: 'reservation' }, marker)
    for (const run of runs) assert.equal(run.stderr().split('\n').filter((line) => /only the marker file.*ignored/.test(line)).length, 1)
  }
})

processTest('exclusive override keeps a complete queued run unmanaged with a marker', async () => {
  const root = rootFor('exclusive-marker')
  enable(root)
  await queuedPair(root, { WT_SUITE_LOCK_ADMISSION: 'exclusive' }, false)
})

function seed(root, runs, jobClass = 'repo:check', cmd = 'other') {
  const rows = runs.map((run, index) => ({ leaseId: `seed-${index}`, event: 'release', kind: 'exclusive',
    ts: new Date().toISOString(), cmd, jobClass, ...run.release }))
  writeFileSync(path.join(root, 'journal.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
}

processTest('status shows switch and waiting and running identity mode reservation and basis', async () => {
  const root = rootFor('status')
  enable(root)
  seed(root, history())
  await warmSupervisor(root)
  await inspectRun(root, ['--job-class', 'repo:check'], {}, async () => {
    const waiting = launch(root, ['--job-class', 'unmeasured:check'], {}, 'process.exit(0)')
    try {
      await until(() => lock.readSuiteLockStatus({ root }).queue.length === 1, 'exclusive waiter must queue behind reservation')
      for (const json of [false, true]) {
        const args = [cli, 'status', ...(json ? ['--json'] : [])]
        const child = spawn(process.execPath, args, { env: environment(root), stdio: ['ignore', 'pipe', 'pipe'] })
        let text = ''
        child.stdout.on('data', (chunk) => { text += chunk })
        assert.equal(await new Promise((resolve) => child.once('exit', resolve)), 0)
        assert.match(text, /repo:check/, 'running class must be visible')
        assert.match(text, /unmeasured:check/, 'waiting class must be visible')
        if (json) {
          const state = JSON.parse(text)
          assert.equal(state.admission.enabled, true, 'status must expose the effective switch')
          assert.equal(state.queue[0].jobClass, 'unmeasured:check')
          assert.equal(state.queue[0].reservation.basis, 'declared')
        } else {
          assert.match(text, /admission.*on/)
          assert.match(text, /reservation.*measured/)
          assert.match(text, /exclusive.*declared/)
        }
      }
    } finally { waiting.child.kill('SIGTERM'); await waiting.ended; children.delete(waiting.child) }
  })
})

processTest('off status keeps legacy queue entries without admission enrichment', async () => {
  const root = rootFor('off-queue')
  let waiter
  await inspectRun(root, [], {}, async () => {
    waiter = launch(root, ['--job-class', 'repo:queued'], {}, 'process.exit(0)')
    await until(() => lock.readSuiteLockStatus({ root }).queue.length === 1, 'off-path waiter must queue')
    const state = JSON.parse(await statusOutput(root, ['--json']))
    assert.equal(state.admission, undefined)
    assert.equal(state.queue.length, 1)
    assert.equal(state.queue[0].jobClass, undefined, 'legacy queue JSON is not enriched with workload identity')
    assert.equal(state.queue[0].reservation, undefined, 'legacy queue JSON is not enriched with a budget')
    assert.doesNotMatch(await statusOutput(root), /^reservation admission:/m)
  })
  assert.equal(await waiter.ended, 0, waiter.stderr())
  children.delete(waiter.child)
})
