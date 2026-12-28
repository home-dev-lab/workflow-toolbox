// integration: real process groups, namespace boundaries, watchdog replacement and signal escalation.
import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import tseslint from 'typescript-eslint'
import { childClosed, legacyHeadScript, requestMemoryStop } from './suite-lock-admission-fixtures.mjs'


const scratch = mkdtempSync(path.join(os.tmpdir(), 'suite-admission-process-'))
const source = process.env.WT_ADMISSION_BIN ?? path.resolve(import.meta.dirname, '../../plugin/bin')
cpSync(source, path.join(scratch, 'bin'), { recursive: true })
mkdirSync(path.join(scratch, '.claude-plugin'))
cpSync(path.join(source, '../.claude-plugin/plugin.json'), path.join(scratch, '.claude-plugin/plugin.json'))
if (process.env.WT_ADMISSION_RECOVERY_MUTATION === '1') {
  const file = path.join(scratch, 'bin/lib/suite-lock.mjs')
  const before = readFileSync(file, 'utf8')
  const reaper = `  for (const root of [state.root, staticLeaseRoot(state.root)]) {
    const current = readSuiteLock({ root })
    if (headReclaimed(place, current, root, current.lockDir, options)) return { again: true, place }
  }
`
  assert.ok(before.includes(reaper), 'recovery mutation must remove the actual managed reaper branch')
  writeFileSync(file, before.replace(reaper, ''))
}
const lib = pathToFileURL(path.join(scratch, 'bin/lib/suite-lock.mjs')).href
const { acquireSuiteLock: acquireRealSuiteLock, releaseSuiteLock, suiteLeaseMarker, readSuiteLock } = await import(lib)
// Policy fixtures train on controlled successful samples, not this test runner's
// incidental process tree (an incomplete success correctly revokes sharing).
const acquireSuiteLock = (options) => acquireRealSuiteLock({ ...options,
  now: options.now ?? (() => reservations.readReservationState(options.root)?.watchdog.heartbeat || 1000),
  launchWatchdog: () => ({ pid: process.pid }),
  resourceSampler: () => ({ stop: () => ({ peakCores: 1, peakMemMiB: 100, wallMs: 1000, unknownReasons: [] }) }) })
const { readQueueSnapshot } = await import(pathToFileURL(path.join(scratch, 'bin/lib/host/suite-lock-queue.mjs')))
const { currentPidNamespace } = await import(pathToFileURL(path.join(scratch, 'bin/lib/host/pid-namespace.mjs')))
const { readSuiteLockJournal } = await import(pathToFileURL(path.join(scratch, 'bin/lib/suite-lock-journal.mjs')))
const reservations = await import(pathToFileURL(path.join(scratch, 'bin/lib/host/suite-lock-reservations.mjs'))).catch(() => ({}))
// Only the disposable watchdog transaction reads this synthetic clock. Real
// launchers retain their normal clocks and observe the published stop signal.
const reservationFile = path.join(scratch, 'bin/lib/host/suite-lock-reservations.mjs')
const reservationSource = readFileSync(reservationFile, 'utf8')
// The synthetic clock must actually be installed: a silent no-op replace would let the
// stop transaction fall back to wall-clock time and reintroduce the timing dependence.
assert.equal(reservationSource.split('    const now = Date.now()').length, 2,
  'suite-lock-reservations.mjs must contain exactly one stop-clock anchor for the synthetic clock')
writeFileSync(reservationFile, reservationSource.replace('    const now = Date.now()',
  "    const now = (() => { try { return Number(readFileSync(path.join(root, 'stop-clock'), 'utf8')) } catch { return Date.now() } })()"))
const stopTransactions = await import(`${pathToFileURL(reservationFile).href}?synthetic-clock`)
const { claimSuiteSection } = await import(pathToFileURL(path.join(scratch, 'bin/lib/host/suite-lock-section.mjs')))
const machine = { cores: 4, memMiB: 4096, load: 0, loadLimit: 4, availableMiB: 8192, floorMiB: 1024 }
// Real children and groups, deterministic host readings in this OS-temp copy.
writeFileSync(path.join(scratch, 'bin/lib/host/suite-lock-machine.mjs'),
  `import fs from 'node:fs';
export function readSuiteMachine() {
  try { return JSON.parse(fs.readFileSync(process.env.WT_SUITE_LOCK_DIR + '/machine.json', 'utf8')) } catch { return ${JSON.stringify(machine)} }
}
export const reservationHostSupported = (platform = process.platform) => ['linux', 'darwin'].includes(platform)
export const isWsl = () => false
export const startWindowsMemoryReader = () => { throw new Error('unexpected Windows reader in fixture') }\n`)
const children = new Set()
after(() => { for (const child of children) child.kill('SIGKILL'); rmSync(scratch, { recursive: true, force: true }) })
const pause = () => new Promise((resolve) => setTimeout(resolve, 20))
const reservationTest = (name, fn) => test(name, { skip: process.platform === 'win32' }, fn)

async function until(check, message, timeout = 120000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) { if (check()) return; await pause() }
  assert.fail(message)
}

function history(root, cores = 1, memMiB = 100) {
  mkdirSync(root, { recursive: true })
  const rows = [0, 1, 2].map((number) => ({ leaseId: `history-${number}`, kind: 'exclusive', cmd: 'other', jobClass: 'fixture', event: 'release',
    ts: new Date().toISOString(), exit: 0, overlaps: [], resources: { peakCores: cores, peakMemMiB: memMiB,
      wallMs: 1000, unknownReasons: [] } }))
  writeFileSync(path.join(root, 'journal.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
  warmSupervisor(root)
}

// Sharing assertions need a fresh supervisor: round-five cold starts grant exclusively.
function warmSupervisor(root, now = 1000) {
  mkdirSync(root, { recursive: true })
  writeFileSync(path.join(root, 'admission-reservation.enabled'), '')
  const generation = `${path.basename(root)}-supervised`
  writeFileSync(path.join(root, 'reservations.json'), JSON.stringify({ version: 1, generation, holders: [], bypasses: {},
    createdAt: now, watchdog: { pid: process.pid, pidNamespace: currentPidNamespace(), heartbeat: now } }))
}

function realSupervisor(root) {
  const state = reservations.readReservationState(root)
  if (!state || state.watchdog.pid !== process.pid) return
  state.createdAt = Date.now()
  const child = spawn(process.execPath, [path.join(scratch, 'bin/lib/host/suite-lock-watchdog.mjs'), root, state.generation],
    { stdio: 'ignore', env: { ...process.env, WT_SUITE_LOCK_DIR: root } })
  children.add(child)
  state.watchdog = { pid: child.pid, pidNamespace: currentPidNamespace(), heartbeat: Date.now() }
  writeFileSync(path.join(root, 'reservations.json'), JSON.stringify(state))
}

function legacyHead(root, queued, acquired, release) {
  const script = legacyHeadScript({ lib, root, queued, acquired, release })
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'ignore', 'pipe'] })
  children.add(child)
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  return { child, stderr: () => stderr, ended: childClosed(child) }
}

function injectStopError(trigger) {
  const file = path.join(scratch, 'bin/lib/host/suite-lock-host.mjs')
  const before = readFileSync(file, 'utf8')
  const ast = tseslint.parser.parseForESLint(before, { sourceType: 'module', range: true }).ast
  const name = trigger === 'signal' ? 'signalCoveredCommand' : 'stopCoveredCommandTree'
  const declaration = ast.body.find((node) => node.declaration?.id?.name === name).declaration
  const finish = trigger === 'signal'
    ? "setTimeout(()=>child.kill('SIGKILL'),100);return false;"
    : "return new Promise(resolve=>setTimeout(()=>{child.kill('SIGKILL');resolve(false)},100));"
  const replacement = `function ${name}(child) {
child.emit('error', Object.assign(new Error('injected stop failure'), {code:'EPERM'}));
${finish}
}`
  writeFileSync(file, before.slice(0, declaration.range[0]) + replacement + before.slice(declaration.range[1]))
  return () => writeFileSync(file, before)
}

reservationTest('a lower-ranked warming client cannot fence a higher-ranked legacy head', async () => {
  const root = path.join(scratch, 'legacy-head')
  history(root)
  const queued = path.join(scratch, 'head-queued')
  const acquired = path.join(scratch, 'head-acquired')
  const release = path.join(scratch, 'head-release')
  const blocker = await acquireSuiteLock({ root, argv: ['fixture'], env: {} })
  const head = legacyHead(root, queued, acquired, release)
  let managed
  let pending
  let polls = 0
  try {
    await until(() => { try { return readFileSync(queued, 'utf8') === 'queued' } catch { return false } }, 'legacy head must queue')
    pending = acquireSuiteLock({ root, reservation: true, jobClass: 'fixture', priority: 'P2', readMachine: () => machine,
      pollMs: 10, argv: ['fixture'], env: {}, onQueuePlace: () => { polls++ } }).then((lease) => { managed = lease })
    releaseSuiteLock(blocker, { exit: 0 })
    await until(() => polls >= 3, 'warming client must poll the ranked queue')
    assert.equal(readSuiteLock({ root }).held, false, 'a warming client must not fence an eligible legacy head')
    assert.equal(readSuiteLock({ root: path.join(root, 'static-lane') }).held, false)
    writeFileSync(queued + '.resume', '')
    await until(() => { try { return readFileSync(acquired, 'utf8') === 'acquired' } catch { return false } }, 'legacy head must start first')
    writeFileSync(release, 'release')
    assert.equal(await head.ended, 0, head.stderr())
  } finally {
    releaseSuiteLock(blocker)
    writeFileSync(queued + '.resume', ''); head.child.kill('SIGTERM')
    await head.ended; children.delete(head.child)
    await pending
    if (managed) releaseSuiteLock(managed)
  }
})

reservationTest('a static ancestor can still run its legacy main-queue child', async () => {
  const root = path.join(scratch, 'static-nested')
  history(root)
  const parent = await acquireSuiteLock({ root, static: true, argv: ['fixture'], env: {} })
  const marker = path.join(scratch, 'static-child')
  const script = `require('fs').writeFileSync(${JSON.stringify(marker)}, 'done')`
  const child = spawn(process.execPath, [path.join(scratch, 'bin/wt-suite-lock.mjs'), 'run', '--', process.execPath, '-e', script], {
    env: { ...process.env, WT_SUITE_LOCK_DIR: root, WT_SUITE_LEASE: suiteLeaseMarker(parent), WT_SUITE_LOCK_BROKER: '', WT_SUITE_LOCK: '1' }, stdio: 'ignore',
  })
  children.add(child)
  const ended = new Promise((resolve) => child.once('exit', resolve))
  try {
    await until(() => child.exitCode !== null, 'a legacy static ancestor must not deadlock its main-queue child')
    assert.equal(await ended, 0)
    assert.equal(readFileSync(marker, 'utf8'), 'done')
  } finally {
    releaseSuiteLock(parent)
    if (children.has(child)) { child.kill('SIGTERM'); await ended; children.delete(child) }
  }
})

function managedChild(root, script) {
  realSupervisor(root)
  mkdirSync(root, { recursive: true })
  writeFileSync(path.join(root, 'admission-reservation.enabled'), '')
  const child = spawn(process.execPath, [path.join(scratch, 'bin/wt-suite-lock.mjs'), 'run', '--job-class', 'fixture', '--', process.execPath, '-e', script], {
    env: { ...process.env, WT_SUITE_LOCK_DIR: root, WT_SUITE_LEASE: '', WT_SUITE_LOCK_BROKER: '', WT_SUITE_LOCK: '1' },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  children.add(child)
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  return { child, stderr: () => stderr, ended: new Promise((resolve) => child.once('exit', resolve)) }
}

async function finishManaged(run) {
  if (run.child.exitCode === null) run.child.kill('SIGTERM')
  await run.ended
  children.delete(run.child)
}

reservationTest('a job that repeatedly exceeds memory alone ends after three requeues', async () => {
  const root = path.join(scratch, 'bounded-retry')
  history(root)
  const marker = path.join(root, 'attempts')
  const script = `const fs=require('fs'),p=${JSON.stringify(marker)};fs.writeFileSync(p,String(Number(fs.existsSync(p)?fs.readFileSync(p,'utf8'):0)+1));setInterval(()=>{},1000)`
  const run = managedChild(root, script)
  try {
    for (let attempt = 1; attempt <= 4; attempt++) {
      await until(() => { try { return readFileSync(marker, 'utf8') === String(attempt) } catch { return false } }, 'bounded attempt must start')
      assert.equal(reservations.readReservationState(root).holders.length, 1)
      let busy = true
      const stop = () => stopTransactions.watchReservationMemory(root, { ...machine, availableMiB: 0 })
      await requestMemoryStop({ read: () => reservations.readReservationState(root),
        advance: (now) => writeFileSync(path.join(root, 'stop-clock'), String(now)),
        watch: () => {
          if (!busy) return stop()
          busy = false
          return claimSuiteSection(root, stop)
        }, wait: until })
    }
    await until(() => run.child.exitCode !== null, 'memory retries must stop after three requeues (four attempts)')
    assert.equal(await run.ended, 75)
    assert.equal(readFileSync(marker, 'utf8'), '4')
    assert.match(run.stderr(), /memory retry limit reached \(3 requeues\)/)
    const grants = readSuiteLockJournal(root).tickets.filter((entry) => entry.grant)
    assert.equal(grants.length, 4)
    assert.equal(new Set(grants.map((entry) => entry.ticket)).size, 1)
    assert.equal(reservations.readReservationState(root).holders.length, 0)
    assert.equal(readQueueSnapshot(path.join(root, 'queue.d')).length, 0)
  } finally { await finishManaged(run) }
})

reservationTest('CPU overload leaves real running jobs unsignalled and only pauses new admission', async () => {
  const root = path.join(scratch, 'cpu-no-signals')
  history(root)
  const started = path.join(root, 'started')
  const signalled = path.join(root, 'signalled')
  const script = `const fs=require('fs');fs.writeFileSync(${JSON.stringify(started)},'started');for(const s of ['SIGTERM','SIGINT'])process.on(s,()=>{fs.writeFileSync(${JSON.stringify(signalled)},s);process.exit(0)});setInterval(()=>{},1000)`
  const run = managedChild(root, script)
  let waiter
  try {
    await until(() => { try { return readFileSync(started, 'utf8') === 'started' } catch { return false } }, 'real child must start')
    writeFileSync(path.join(root, 'machine.json'), JSON.stringify({ ...machine, load: 99 }))
    const since = Date.now()
    const next = path.join(root, 'next')
    waiter = managedChild(root, `require('fs').writeFileSync(${JSON.stringify(next)},'admitted')`)
    await until(() => readQueueSnapshot(path.join(root, 'queue.d')).length === 1, 'CPU waiter must queue')
    await until(() => reservations.readReservationState(root).watchdog.heartbeat > since + 1000, 'watchdog must sample CPU overload twice')
    assert.equal(run.child.exitCode, null, 'CPU overload must not kill the running job')
    assert.throws(() => readFileSync(signalled), { code: 'ENOENT' }, 'CPU overload must signal no running job')
    assert.throws(() => readFileSync(next), { code: 'ENOENT' }, 'CPU overload must stop new admissions')
    writeFileSync(path.join(root, 'machine.json'), JSON.stringify(machine))
    assert.equal(await waiter.ended, 0)
    assert.equal(readFileSync(next, 'utf8'), 'admitted')
  } finally { await finishManaged(run); if (waiter) await finishManaged(waiter) }
})

const nestedSandboxAvailable = process.platform === 'linux' && spawnSync('bwrap',
  ['--unshare-pid', '--unshare-user', '--dev-bind', '/', '/', '--proc', '/proc', 'true'], { stdio: 'ignore' }).status === 0
test('a foreign PID namespace cannot replace a live watchdog (Linux bwrap required)', { skip: !nestedSandboxAvailable }, async () => {
  const root = path.join(scratch, 'watchdog-namespace')
  mkdirSync(root)
  const watchdog = path.join(scratch, 'bin/lib/host/suite-lock-watchdog.mjs')
  const before = readFileSync(watchdog, 'utf8')
  // Make the erroneous zero-heartbeat replacement deterministic, rather than
  // depending on a new watchdog's import latency crossing the owner's poll.
  writeFileSync(watchdog, 'await new Promise(resolve => setTimeout(resolve, 300));\n' + before)
  const marker = path.join(root, 'started')
  const run = managedChild(root, `require('fs').writeFileSync(${JSON.stringify(marker)},'started');setInterval(()=>{},1000)`)
  try {
    await until(() => { try { return readFileSync(marker, 'utf8') === 'started' } catch { return false } }, 'outer holder must start')
    const identity = reservations.readReservationState(root).watchdog
    const result = spawnSync('bwrap', ['--unshare-pid', '--unshare-user', '--dev-bind', '/', '/', '--proc', '/proc',
      process.execPath, path.join(scratch, 'bin/wt-suite-lock.mjs'), 'run', '--wait-s', '0.7', '--stale-s', '0.7', '--',
      process.execPath, '-e', 'process.exit(0)'], {
      env: { ...process.env, WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: '', WT_SUITE_LOCK: '1' },
      encoding: 'utf8', timeout: 10_000,
    })
    assert.equal(result.status, 75, 'a foreign waiter must not replace the live supervisor and stop its holder')
    assert.equal(run.child.exitCode, null, 'the outer command must remain running')
    const after = reservations.readReservationState(root).watchdog
    assert.equal(after.pid, identity.pid, 'watchdog ownership must remain with the original namespace')
    assert.equal(after.pidNamespace, identity.pidNamespace)
  } finally { writeFileSync(watchdog, before); await finishManaged(run) }
})

test('real CLI children overlap and see their reservation environment', { skip: process.platform === 'win32' }, async () => {
  const root = path.join(scratch, 'real')
  history(root)
  realSupervisor(root)
  const launch = (name) => {
    const marker = path.join(scratch, name)
    const script = `require('fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify({mode:process.env.WT_SUITE_LEASE_MODE,reservation:process.env.WT_SUITE_LEASE_RESERVATION}));setInterval(()=>{},1000)`
    const child = spawn(process.execPath, [path.join(scratch, 'bin/wt-suite-lock.mjs'), 'run', '--job-class', 'fixture', '--', process.execPath, '-e', script], {
      env: { ...process.env, WT_SUITE_LOCK_DIR: root, WT_SUITE_LEASE: '', WT_SUITE_LOCK_BROKER: '', WT_SUITE_LOCK: '1' }, stdio: 'ignore',
    })
    children.add(child)
    return { child, marker, ended: new Promise((resolve) => child.once('exit', resolve)) }
  }
  const first = launch('first')
  const second = launch('second')
  try {
    await until(() => { try { return readFileSync(first.marker) && readFileSync(second.marker) } catch { return false } }, 'two real fitting jobs must overlap')
    const frame = JSON.parse(readFileSync(first.marker, 'utf8'))
    assert.equal(frame.mode, 'reservation')
    assert.ok(JSON.parse(frame.reservation).cores > 0)
  } finally {
    first.child.kill('SIGTERM'); second.child.kill('SIGTERM')
    await Promise.all([first.ended, second.ended])
    children.delete(first.child); children.delete(second.child)
  }
  const releases = readSuiteLockJournal(root).tickets.filter((ticket) => ticket.grant).map((ticket) => ticket.release)
  assert.equal(releases.length, 2)
  for (const release of releases) assert.equal(release.cause, 'signal', 'operator signals must not train a timing-sensitive failure')
})

test('real memory stop escalates TERM to KILL then requeues the same ranked ticket', { skip: process.platform === 'win32' }, async () => {
  assert.equal(typeof reservations.watchReservationMemory, 'function', 'memory watchdog must support real-process exercise')
  const root = path.join(scratch, 'real-requeue')
  history(root)
  realSupervisor(root)
  const marker = path.join(scratch, 'restarts')
  const script = `const fs=require('fs');const p=${JSON.stringify(marker)};const n=Number(fs.existsSync(p)?fs.readFileSync(p,'utf8'):0)+1;fs.writeFileSync(p,String(n));if(n===1){process.on('SIGTERM',()=>{});setInterval(()=>{},1000)}`
  const child = spawn(process.execPath, [path.join(scratch, 'bin/wt-suite-lock.mjs'), 'run', '--job-class', 'fixture', '--priority', 'P2', '--', process.execPath, '-e', script], {
    env: { ...process.env, WT_SUITE_LOCK_DIR: root, WT_SUITE_LEASE: '', WT_SUITE_LOCK_BROKER: '', WT_SUITE_LOCK: '1' }, stdio: 'ignore',
  })
  children.add(child)
  const ended = new Promise((resolve) => child.once('exit', resolve))
  try {
    await until(() => { try { return readFileSync(marker, 'utf8') === '1' } catch { return false } }, 'first attempt must start')
    reservations.watchReservationMemory(root, { ...machine, availableMiB: 0 })
    reservations.watchReservationMemory(root, { ...machine, availableMiB: 0 })
    await until(() => readFileSync(marker, 'utf8') === '2', 'stopped job must automatically start its second attempt', 15000)
    assert.equal(await ended, 0)
    children.delete(child)
    const rows = readFileSync(path.join(root, 'journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    const grants = rows.filter((row) => row.event === 'grant')
    const stops = rows.filter((row) => row.cause === 'memory-pressure')
    assert.equal(grants.length, 2)
    assert.equal(grants[0].ticket, grants[1].ticket, 'automatic retry preserves ticket')
    assert.equal(grants[0].priority, grants[1].priority, 'automatic retry preserves rank')
    assert.equal(stops.length, 1, 'exactly one memory stop terminal')
    for (const grant of grants) assert.equal(rows.filter((row) => row.leaseId === grant.leaseId && row.event === 'release').length, 1)
  } finally { if (children.has(child)) { child.kill('SIGTERM'); await ended; children.delete(child) } }
})

test('watchdog death keeps its managed child running and elects a replacement', { skip: process.platform === 'win32' }, async () => {
  const root = path.join(scratch, 'watchdog-death')
  history(root)
  realSupervisor(root)
  const marker = path.join(scratch, 'watchdog-death-started')
  const script = `require('fs').writeFileSync(${JSON.stringify(marker)},'started');setInterval(()=>{},1000)`
  const child = spawn(process.execPath, [path.join(scratch, 'bin/wt-suite-lock.mjs'), 'run', '--job-class', 'fixture', '--', process.execPath, '-e', script], {
    env: { ...process.env, WT_SUITE_LOCK_DIR: root, WT_SUITE_LEASE: '', WT_SUITE_LOCK_BROKER: '', WT_SUITE_LOCK: '1' }, stdio: 'ignore',
  })
  children.add(child)
  const ended = new Promise((resolve) => child.once('exit', resolve))
  try {
    await until(() => { try { return readFileSync(marker, 'utf8') === 'started' } catch { return false } }, 'managed child must start')
    const state = reservations.readReservationState(root)
    process.kill(state.watchdog.pid, 'SIGKILL') // This watchdog was started by this fixture's CLI.
    await until(() => reservations.readReservationState(root).watchdog.pid !== state.watchdog.pid,
      'holder launcher must replace a dead watchdog without stopping work', 15000)
    assert.equal(child.exitCode, null, 'watchdog loss must keep the owned group running')
    const rows = readFileSync(path.join(root, 'journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    const release = rows.find((row) => row.leaseId === state.holders[0].leaseId && row.event === 'release')
    assert.equal(release, undefined, 'watchdog loss must publish no stop terminal')
  } finally { if (children.has(child)) { child.kill('SIGTERM'); await ended; children.delete(child) } }
})

for (const trigger of ['memory', 'signal']) reservationTest(`${trigger} process-group stop error retains capacity until completion is confirmed`, async () => {
  const root = path.join(scratch, `stop-error-${trigger}`)
  history(root)
  realSupervisor(root)
  const restore = injectStopError(trigger)
  const marker = path.join(scratch, `stop-error-started-${trigger}`)
  const script = `require('fs').writeFileSync(${JSON.stringify(marker)},'started');setInterval(()=>{},1000)`
  const child = spawn(process.execPath, [path.join(scratch, 'bin/wt-suite-lock.mjs'), 'run', '--job-class', 'fixture', '--', process.execPath, '-e', script], {
    env: { ...process.env, WT_SUITE_LOCK_DIR: root, WT_SUITE_LEASE: '', WT_SUITE_LOCK_BROKER: '', WT_SUITE_LOCK: '1' }, stdio: 'ignore',
  })
  children.add(child)
  const ended = new Promise((resolve) => child.once('exit', resolve))
  try {
    await until(() => { try { return readFileSync(marker, 'utf8') === 'started' } catch { return false } }, 'owned command must start')
    if (trigger === 'memory') reservations.watchReservationMemory(root, { ...machine, availableMiB: 0 })
    else child.kill('SIGTERM')
    assert.notEqual(await ended, 0)
    const state = reservations.readReservationState(root)
    assert.equal(state.holders.length, 1, 'a stop error must not release possibly live command capacity')
    const ticket = readSuiteLockJournal(root).tickets.find((entry) => entry.leaseId === state.holders[0].leaseId)
    assert.equal(ticket.release, undefined, 'unconfirmed ownership must not publish a release terminal')
  } finally {
    restore()
    if (child.exitCode === null) { child.kill('SIGTERM'); await ended }
    children.delete(child)
  }
})
