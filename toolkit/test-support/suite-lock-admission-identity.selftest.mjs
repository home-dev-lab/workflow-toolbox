import assert from 'node:assert/strict'
import { test } from 'node:test'
import path from 'node:path'
import vm from 'node:vm'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { admissionRuntime, copyAdmissionSources } from './suite-lock-admission-fixtures.mjs'

const source = process.env.WT_ADMISSION_BIN ?? path.resolve(import.meta.dirname, '../../plugin/bin')
const scratch = '/fixture/plugin'
const machine = { cores: 20, load: 0, loadLimit: 20, memMiB: 30000, totalMiB: 40000, availableMiB: 31024, floorMiB: 1024 }
const runtime = admissionRuntime(source)
const { fs, clock } = runtime
copyAdmissionSources(fs, source, `${scratch}/bin`)
function instrument(file, before, replacement) {
  const target = `${scratch}/bin/${file}`
  const text = fs.readFileSync(target, 'utf8')
  assert.ok(text.includes(before), `instrumentation must match ${file}`)
  fs.writeFileSync(target, text.replace(before, replacement))
}
instrument('lib/host/suite-lock-reservations.mjs', 'child = spawn(process.execPath,',
  "process.stderr.write('identity-watchdog-spawn\\n'); child = spawn(process.execPath,")
instrument('lib/host/suite-lock-reservations.mjs', 'function reservationSection(root, critical) {',
  "function reservationSection(root, critical) { process.stderr.write('identity-reservation-writer\\n');")
instrument('lib/suite-lock.mjs', 'function tryTakeLock(lockDir, holder, options) {',
  "function tryTakeLock(lockDir, holder, options) { process.stderr.write('identity-legacy-acquire\\n');")
instrument('lib/suite-lock.mjs', '  outcome = suiteLockReleaseOutcome(lease, outcome)',
  "  process.stderr.write('identity-legacy-release\\n'); outcome = suiteLockReleaseOutcome(lease, outcome)")
fs.mkdirSync(`${scratch}/.claude-plugin`, { recursive: true })
fs.copyFileSync(path.resolve(source, '../.claude-plugin/plugin.json'), `${scratch}/.claude-plugin/plugin.json`)
fs.writeFileSync(`${scratch}/bin/lib/host/suite-lock-machine.mjs`, `
export const reservationHostSupported = () => true;
export const readSuiteMachine = () => (${JSON.stringify(machine)});
export const isWsl = () => false;
export const startWindowsMemoryReader = () => { throw new Error('unexpected Windows reader in fixture') };
`)
const api = runtime.load('lib/suite-lock-admission.mjs')
const host = runtime.load('lib/host/suite-lock-reservations.mjs')
const journal = runtime.load('lib/suite-lock-journal.mjs')
const lock = runtime.load('lib/suite-lock.mjs')
const cli = `${scratch}/bin/wt-suite-lock.mjs`
const rootFor = (name) => { const root = `/fixture/${name}`; fs.mkdirSync(root, { recursive: true }); return root }
const enable = (root) => fs.writeFileSync(`${root}/admission-reservation.enabled`, '')
const measured = (cores = 1, memMiB = 100, fields = {}) => ({ jobClass: 'repo:check', release: {
  exit: 0, overlaps: [], resources: { peakCores: cores, peakMemMiB: memMiB, wallMs: 1000, unknownReasons: [] }, ...fields,
} })
const history = (count = 3) => Array.from({ length: count }, () => measured())
const candidate = (number, reservation) => ({ number, reservation })

function seed(root, runs, jobClass = 'repo:check', cmd = 'other') {
  const rows = runs.map((run, index) => ({ leaseId: `seed-${index}`, event: 'release', kind: 'exclusive',
    ts: new Date(clock.now).toISOString(), cmd, jobClass, ...run.release }))
  fs.writeFileSync(`${root}/journal.jsonl`, rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
}

const queueRecord = (jobClass) => ({ reservationProtocol: 1, light: true, jobClass, journal: { cmd: 'other', jobClass },
  argv: ['setpriv', '--pdeathsig', 'TERM', 'bash', '-c', '<wrapper>', '<scratch>', '123', '<script>', '<deadline>', '<entry>', 'bash', 'workload.sh'] })
const statusReservation = (root, jobClass) => runtime.load('lib/host/suite-lock-reservations.mjs')
  .reservationQueueStatus(root, [{ number: 1, record: queueRecord(jobClass) }])[0].reservation
const plain = (value) => JSON.parse(JSON.stringify(value))

function childDouble(settings, inspect) {
  const child = Object.assign(new EventEmitter(), { pid: 321, stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, unref() {}, kill() { return true } })
  queueMicrotask(async () => {
    child.emit('spawn')
    try { await inspect?.(settings.env) } catch (error) { child.emit('error', error) }
    child.exitCode = 0
    clock.dead.add(-child.pid)
    child.emit('exit', 0, null)
    child.emit('close', 0, null)
  })
  return child
}

function cliRuntime(root, overrides = {}, inspect) {
  const run = admissionRuntime(source, { fs, clock, spawn: (_command, _args, settings) => childDouble(settings, inspect) })
  run.process.env = { ...run.process.env, WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK: '1', WT_SUITE_LEASE: '',
    WT_SUITE_LOCK_BROKER: '', ...overrides }
  return run
}

async function inspectRun(root, flags, env, inspect) {
  const before = clock.stderr.length
  const run = cliRuntime(root, env, (childEnv) => inspect?.(null, childEnv))
  clock.dead.delete(-321)
  let done = false, failure, code
  const pending = run.load(cli).runSuiteLockCli(['run', ...flags, '--', 'fixture-command'])
    .then((value) => { code = value; done = true }, (error) => { failure = error; done = true })
  for (let turn = 0; !done && turn < 100; turn++) await run.tick(1)
  assert.equal(done, true, 'scripted command must complete')
  await pending
  if (failure) throw failure
  assert.equal(code, 0, clock.stderr.slice(before))
  return { stderr: () => clock.stderr.slice(before) }
}

async function statusOutput(root, flags = []) {
  const before = clock.stdout.length
  const run = cliRuntime(root)
  assert.equal(await run.load(cli).runSuiteLockCli(['status', ...flags]), 0)
  return clock.stdout.slice(before)
}

function assertUnmanaged(root, env) {
  for (const name of ['reservations.json', 'reservation-write.d', 'watchdog.log']) {
    assert.equal(fs.existsSync(path.join(root, name)), false, `default-off must not create ${name}`)
  }
  const holder = JSON.parse(fs.readFileSync(`${root}/lock.d/holder.json`, 'utf8'))
  assert.equal(holder.reservationProtocol, undefined, 'default-off must use the legacy acquisition')
  for (const name of ['WT_SUITE_LEASE_MODE', 'WT_SUITE_LEASE_RESERVATION', 'WT_SUITE_LEASE_RESERVATION_CORES', 'WT_SUITE_LEASE_RESERVATION_MEM_MIB']) {
    assert.equal(env[name], undefined, 'unmanaged child has no managed lease variables')
  }
}

function warm(root) {
  fs.writeFileSync(`${root}/reservations.json`, JSON.stringify({ version: 1, generation: root,
    holders: [], bypasses: {}, createdAt: clock.now, watchdog: { pid: 123, heartbeat: clock.now } }))
}

test('switch defaults off and uses legacy acquisition and release without a watchdog', async () => {
  const root = rootFor('default')
  const run = await inspectRun(root, [], {}, (_run, env) => assertUnmanaged(root, env))
  assert.match(run.stderr(), /identity-legacy-acquire/)
  assert.match(run.stderr(), /identity-legacy-release/)
  assert.doesNotMatch(run.stderr(), /identity-(?:watchdog-spawn|reservation-writer)/, 'default path never enters a writer or spawns a watchdog')
  assert.equal(fs.existsSync(`${root}/lock.d`), false, 'legacy release removes its holder')
  const rows = journal.readSuiteLockJournal(root).tickets
  assert.equal(rows.length, 1)
  assert.ok(rows[0].release.resources, 'phase-one measurement still records a resource row')
})

test('off command preserves caller reservation variables and drops only the job class', async () => {
  const root = rootFor('caller-env')
  const sentinels = { WT_SUITE_LEASE_MODE: 'caller-mode', WT_SUITE_LEASE_RESERVATION: 'caller-reservation',
    WT_SUITE_LEASE_RESERVATION_CORES: 'caller-cores', WT_SUITE_LEASE_RESERVATION_MEM_MIB: 'caller-memory' }
  await inspectRun(root, [], { ...sentinels, WT_SUITE_LOCK_JOB_CLASS: 'repo:check' }, (_run, env) => {
    for (const [name, value] of Object.entries(sentinels)) assert.equal(env[name], value, `off command must preserve ${name}`)
    assert.equal(env.WT_SUITE_LOCK_JOB_CLASS, undefined)
  })
})

test('off refused release emits no reservation diagnostic', async () => {
  const root = rootFor('refused-release')
  const run = await inspectRun(root, [], {}, () => {
    const file = `${root}/lock.d/holder.json`
    const holder = JSON.parse(fs.readFileSync(file, 'utf8'))
    holder.leaseId = 'replacement'; fs.writeFileSync(file, JSON.stringify(holder))
  })
  assert.doesNotMatch(run.stderr(), /reservation/, 'ordinary refused release must not mention a reservation')
})

test('ordinary broker stop keeps the base call and silence when stop is unconfirmed', async () => {
  const text = fs.readFileSync(cli, 'utf8')
  const body = text.match(/function stopLeasedCommandTree\([^)]*\) \{[\s\S]*?\n\}/)?.[0]
  const failure = text.match(/function groupStopFailure\([^)]*\) \{[\s\S]*?\n\}/)?.[0]
  const lines = []
  const calls = []
  const stop = vm.runInNewContext(`${failure}\n${body};stopLeasedCommandTree`, {
    process: { stderr: { write: (line) => lines.push(line) } },
    stopCoveredCommandTree: (...args) => { calls.push(args); return Promise.resolve(false) },
  })
  const child = {}
  await stop(child, true, { reservation: false })
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], child)
  assert.equal(calls[0][1].group, true)
  assert.deepEqual(lines, [], 'ordinary broker stop must retain base silence')
})

test('library reservation request requires the root marker with a positive control', async () => {
  for (const managed of [false, true]) {
    const root = rootFor(`library-marker-${managed}`)
    if (managed) { enable(root); warm(root) }
    const lease = await lock.acquireSuiteLock({ root, reservation: true, waitS: 5, pollMs: 10,
      argv: ['fixture'], env: {}, readMachine: () => machine })
    try {
      const holder = JSON.parse(fs.readFileSync(`${root}/lock.d/holder.json`, 'utf8'))
      assert.equal(holder.reservationProtocol, managed ? 1 : undefined, 'library must require the marker before publishing protocol fields')
      assert.equal(fs.existsSync(`${root}/reservations.json`), managed, 'library must not publish reservation state without the marker')
      assert.equal(lease.reservationLease === true, managed)
    } finally { lock.releaseSuiteLock(lease, { exit: 0 }) }
  }
})

test('marker enables reservations and exclusive overrides the marker', async () => {
  for (const value of [undefined, 'exclusive']) {
    const root = rootFor(`marker-${value}`)
    enable(root)
    if (!value) warm(root)
    await inspectRun(root, [], value ? { WT_SUITE_LOCK_ADMISSION: value } : {}, (_run, childEnv) => {
      if (value) assertUnmanaged(root, childEnv)
      else assert.equal(host.readReservationState(root)?.holders.length, 1, 'marker alone must enable reservations')
    })
  }
})

test('invalid switch warns once and is treated as unset including marker fallback', async () => {
  for (const marker of [false, true]) {
    const root = rootFor(`invalid-switch-${marker}`)
    if (marker) { enable(root); warm(root) }
    const run = await inspectRun(root, [], { WT_SUITE_LOCK_ADMISSION: 'invalid' }, (_run, env) => {
      if (marker) assert.equal(host.readReservationState(root)?.holders.length, 1)
      else assertUnmanaged(root, env)
    })
    assert.equal(run.stderr().split('\n').filter((line) => /invalid.*WT_SUITE_LOCK_ADMISSION/.test(line)).length, 1,
      'invalid admission switch must warn exactly once')
  }
})

test('flag job class wins and request and release journal the explicit identity', async () => {
  const root = rootFor('flag')
  await inspectRun(root, ['--job-class', 'repo:check'], { WT_SUITE_LOCK_JOB_CLASS: 'wrong' }, (_run, env) => {
    assert.equal(env.WT_SUITE_LOCK_JOB_CLASS, undefined, 'flag class must also be absent from the child environment')
  })
  const [row] = journal.readSuiteLockJournal(root).tickets
  assert.equal(row.request.jobClass, 'repo:check', 'request must record the flag class')
  assert.equal(row.release.jobClass, 'repo:check', 'release must retain the flag class')
})

test('environment supplies job class and nested CLI cannot inherit it', async () => {
  const root = rootFor('nested')
  await inspectRun(root, [], { WT_SUITE_LOCK_JOB_CLASS: 'repo:check' }, async (_run, env) => {
    const nested = cliRuntime(root, env, (nestedEnv) => {
      assert.equal(nestedEnv.WT_SUITE_LOCK_JOB_CLASS, undefined, 'nested run must not inherit the outer job class')
    })
    assert.equal(await nested.load(cli).runSuiteLockCli(['run', '--', 'fixture-command']), 0)
  })
  const [row] = journal.readSuiteLockJournal(root).tickets
  assert.equal(row.release.jobClass, 'repo:check', 'environment class must be journalled')
})

test('job class format accepts boundaries and rejects invalid input with one warning', async () => {
  const values = ['a', `A${'b'.repeat(63)}`, 'repo.check:unit-test_1', '', '-bad', 'has space', 'a'.repeat(65)]
  for (const [index, value] of values.entries()) {
    const root = rootFor(`format-${index}`)
    const run = await inspectRun(root, ['--job-class', value], { WT_SUITE_LOCK_JOB_CLASS: 'fallback' })
    const valid = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(value)
    assert.equal(journal.readSuiteLockJournal(root).tickets[0].release.jobClass, valid ? value : undefined)
    assert.equal(run.stderr().split('\n').filter((line) => /invalid.*job.class/i.test(line)).length, valid ? 0 : 1)
  }
})

test('history is keyed only by job class even for identical wrapper argv categories', () => {
  const root = rootFor('class-key')
  assert.equal(journal.journalCommand(queueRecord().argv), 'other')
  seed(root, history())
  assert.equal(statusReservation(root, 'repo:check').basis, 'measured', 'matching class must train admission')
  assert.equal(statusReservation(root, 'different:check').mode, 'exclusive', 'different class must not borrow other history')
  assert.equal(statusReservation(root, undefined).mode, 'exclusive', 'classless wrapper must not borrow other history')
})

test('timing sensitivity is confined to the explicit workload class', () => {
  const root = rootFor('timing-class')
  seed(root, history())
  journal.suiteJournalEvent({ base: { root, leaseId: 'foreign-red', kind: 'exclusive', cmd: 'other', jobClass: 'different:check' } },
    'release', { ...measured().release, exit: 1, overlaps: [{ leaseId: 'peer', durationMs: 1 }] })
  assert.equal(statusReservation(root, 'repo:check').basis, 'measured', 'another class red must not poison this class timing history')
})

test('classless wrapper remains exclusive despite other history for heavy and light', async () => {
  for (const flags of [[], ['--light']]) {
    const root = rootFor(`wrapper-${flags.length}`)
    enable(root); warm(root); seed(root, history(), null)
    await inspectRun(root, flags, {}, (_run, env) => {
      assert.equal(env.WT_SUITE_LEASE_MODE, 'exclusive', 'classless wrapper may never become shareable from argv')
    })
  }
})

test('unmeasured heavy and light both reserve exclusive declared slots', () => {
  for (const declared of ['heavy', 'light']) {
    assert.equal(api.reservationForJob([], declared, machine).mode, 'exclusive', 'unmeasured light is exclusive too')
  }
})

test('failed and memory-stopped runs cannot train reservations', () => {
  for (const exit of [75, 1, 137, null, 'unknown', undefined]) {
    const runs = history().map((run) => ({ ...run, release: { ...run.release, exit, cause: 'memory-pressure' } }))
    assert.equal(api.reservationForJob(runs, 'heavy', machine).basis, 'declared', 'only exit-zero runs train reservations')
  }
})

test('newer successful incomplete resources revoke old measurements until three complete successes', () => {
  const partial = measured(1, 100)
  partial.release.resources.unknownReasons = ['sample-unavailable']
  const runs = [...history(), partial]
  assert.equal(api.reservationForJob(runs, 'heavy', machine).basis, 'declared', 'new successful incomplete sample must revoke measured status')
  assert.equal(api.reservationForJob([...runs, ...history(2)], 'heavy', machine).basis, 'declared')
  assert.equal(api.reservationForJob([...runs, ...history()], 'heavy', machine).basis, 'measured')
})

test('failed rows between three greens are ignored but still occupy the ten-release window', () => {
  const red = measured(1000, 1000000, { exit: 1, cause: 'signal' })
  assert.equal(api.reservationForJob([measured(), red, measured(), red, measured()], 'heavy', machine).cores, 1.25)
  assert.equal(api.reservationForJob([...history(), ...Array(8).fill(red)], 'heavy', machine).basis, 'declared',
    'latest ten resource releases must contain three qualifying successes')
})

test('resource window includes disqualifying rows and excludes rows with no resources record', () => {
  const incomplete = measured()
  incomplete.release.resources.peakCores = null
  const runs = [measured(10), ...history(9), incomplete]
  assert.equal(api.reservationForJob(runs, 'heavy', machine).basis, 'declared')
  assert.equal(api.reservationForJob([...history(), ...Array(20).fill({ release: { exit: 0 } })], 'heavy', machine).basis, 'measured')
})

test('complete peaks with a null wall time qualify without inventing a duration requirement', () => {
  const runs = history()
  for (const run of runs) run.release.resources.wallMs = null
  assert.equal(api.reservationForJob(runs, 'heavy', machine).basis, 'measured', 'finite peaks and no unknown reasons qualify even without wall time')
})

test('measured peaks use all trainable rows in the window at full precision', () => {
  const runs = [measured(2.00000001, 999.00000001), ...history(9)]
  const value = api.reservationForJob(runs, 'heavy', machine)
  assert.equal(value.cores, 2.00000001 * 1.25)
  assert.equal(value.memMiB, 999.00000001 * 1.25)
  assert.equal(api.reservationForJob([...runs, measured()], 'heavy', machine).cores, 1.25)
})

test('oversize measurements become exclusive and remain runnable alone under any load', () => {
  for (const runs of [history().map(() => measured(20, 100)), history().map(() => measured(1, 40000))]) {
    const value = api.reservationForJob(runs, 'heavy', machine)
    assert.equal(value.basis, 'measured-oversize', 'oversize measurement must become exclusive')
    const plan = api.admissionPlan([candidate(1, value), candidate(2, { mode: 'reservation', cores: 1, memMiB: 100 })], [],
      { ...machine, load: 999 }, { 1: api.ADMISSION_BYPASS_LIMIT })
    assert.deepEqual(plain(plan), { admit: [1], blocked: [2] }, 'oversize head runs alone without accumulating fit bypasses')
  }
})

test('nominal total memory distinguishes temporarily unavailable from oversize', () => {
  const value = api.reservationForJob(history().map(() => measured(1, 1000)), 'heavy', { ...machine, memMiB: 100 })
  assert.equal(value.basis, 'measured', 'low current availability must not relabel a nominally fitting measurement oversize')
  assert.deepEqual([...api.admissionPlan([candidate(1, value)], [], { ...machine, memMiB: 100 }, {}).admit], [])
})

test('load plus candidate and sum of holders each stay within online CPUs', () => {
  const queue = Array.from({ length: 24 }, (_, index) => candidate(index + 1, { mode: 'reservation', cores: 1, memMiB: 100 }))
  assert.equal(api.admissionPlan(queue, [], { ...machine, load: 8 }, {}).admit.length, 20, 'twenty-four one-core jobs cannot all fit twenty CPUs')
  assert.deepEqual([...api.admissionPlan([candidate(1, { mode: 'reservation', cores: 13, memMiB: 100 })], [], { ...machine, load: 8 }, {}).admit], [],
    'one-minute load plus candidate must fit online CPUs')
})

test('CPU overload blocks shared admissions without a job count cap or memory stop', () => {
  const value = { mode: 'reservation', cores: 0.01, memMiB: 1 }
  const queue = Array.from({ length: 1024 }, (_, index) => candidate(index + 1, value))
  assert.equal(api.admissionPlan(queue, [], machine, {}).admit.length, 1024, 'all 1024 fitting jobs must be admitted')
  assert.deepEqual([...api.admissionPlan(queue, [], { ...machine, load: 20.01 }, {}).admit], [])
  assert.equal(api.watchdogDecision([{ leaseId: 'alive', reservation: value }], { ...machine, load: 20.01 }), null,
    'overloaded CPU information must not become a memory stop')
})

test('exclusive candidate needs no machine-reading or load precondition', () => {
  const exclusive = { mode: 'exclusive', cores: 20, memMiB: 30000, basis: 'declared' }
  assert.deepEqual([...api.admissionPlan([candidate(1, exclusive)], [], { unknown: 'machine-source-unavailable' }, {}).admit], [1],
    'exclusive work must stay runnable with unknown sensors')
})

test('reservation environment emits positive ceilings only for managed shared leases', () => {
  const lease = { reservationLease: true, holder: { reservation: { mode: 'reservation', cores: 0.00001, memMiB: 512.01, basis: 'measured' } } }
  const env = host.reservationEnvironment(lease)
  assert.equal(env.WT_SUITE_LEASE_RESERVATION_CORES, '1', 'core environment value is a positive integer ceiling')
  assert.equal(env.WT_SUITE_LEASE_RESERVATION_MEM_MIB, '513')
  assert.deepEqual(JSON.parse(env.WT_SUITE_LEASE_RESERVATION), lease.holder.reservation)
  const exclusive = host.reservationEnvironment({ reservationLease: true, holder: { reservation: { mode: 'exclusive' } } })
  assert.equal(exclusive.WT_SUITE_LEASE_MODE, 'exclusive')
  assert.equal(exclusive.WT_SUITE_LEASE_RESERVATION_CORES, undefined)
  assert.equal(exclusive.WT_SUITE_LEASE_RESERVATION_MEM_MIB, undefined)
  assert.deepEqual(plain(host.reservationEnvironment({ holder: {} })), {}, 'unmanaged leases emit no reservation variables')
})

test('child environment removes managed keys using native platform case rules', () => {
  const input = { WT_SUITE_LOCK_JOB_CLASS: 'outer', wt_suite_lock_job_class: 'outer-lower',
    WT_SUITE_LEASE_MODE: 'reservation', wt_suite_lease_reservation_cores: '99',
    WT_SUITE_LEASE_RESERVATION_MEM_MIB: '99', WT_SUITE_LEASE_RESERVATION: '{}', KEEP: 'value' }
  for (const platform of ['linux', 'darwin', 'win32']) {
    const value = host.commandEnvironment(true, input, platform)
    assert.equal(value.WT_SUITE_LOCK_JOB_CLASS, undefined)
    assert.equal(value.WT_SUITE_LEASE_MODE, undefined)
    assert.equal(value.WT_SUITE_LEASE_RESERVATION_MEM_MIB, undefined)
    assert.equal(value.WT_SUITE_LEASE_RESERVATION, undefined)
    assert.equal(value.wt_suite_lock_job_class, platform === 'win32' ? undefined : 'outer-lower')
    assert.equal(value.wt_suite_lease_reservation_cores, platform === 'win32' ? undefined : '99')
    assert.equal(value.KEEP, 'value')
  }
  assert.equal(input.WT_SUITE_LOCK_JOB_CLASS, 'outer', 'sanitizing must not mutate the launcher environment')
})

test('off status omits admission additions after a reservation epoch has emptied', async () => {
  const root = rootFor('legacy-status')
  fs.writeFileSync(`${root}/reservations.json`, JSON.stringify({ version: 1, generation: 'previous', holders: [], bypasses: {} }))
  await inspectRun(root, ['--job-class', 'repo:legacy'], {}, async () => {
    for (const flags of [[], ['--json'], ['--resources']]) {
      const text = await statusOutput(root, flags)
      assert.doesNotMatch(text, /^reservation admission:/m)
      if (flags.includes('--json')) {
        const state = JSON.parse(text)
        assert.equal(state.admission, undefined, 'off JSON has no admission key')
        assert.equal(state.holder.jobClass, 'repo:legacy')
        assert.equal(state.reservations, undefined, 'empty previous state is hidden on the off path')
      }
    }
  })
})

test('off status never invokes reservation readers on a root with no reservation state', async () => {
  const root = rootFor('status-no-reads')
  const file = `${scratch}/bin/lib/host/suite-lock-reservations.mjs`
  const before = fs.readFileSync(file, 'utf8')
  const expected = JSON.parse(await statusOutput(root, ['--json']))
  const poisoned = before.replace('export function readReservationState(root) {',
    "export function readReservationState(root) { throw new Error('unexpected reservation state read');")
    .replace('export function reservationQueueStatus(root, tickets) {',
      "export function reservationQueueStatus(root, tickets) { throw new Error('unexpected reservation queue read');")
  assert.notEqual(poisoned, before, 'reader doubles must target the real module')
  try {
    fs.writeFileSync(file, poisoned)
    assert.deepEqual(JSON.parse(await statusOutput(root, ['--json'])), expected,
      'off status must preserve the legacy JSON shape without reservation readers')
  } finally { fs.writeFileSync(file, before) }
})

test('exit-zero stopped or signalled rows never train reservation history', () => {
  for (const fields of [{ cause: 'signal', served: false }, { served: false }, { cause: 'signal', served: true }, { cause: null }, { cause: '' }]) {
    const runs = history().map(() => measured(1, 100, fields))
    assert.equal(api.reservationForJob(runs, 'heavy', machine).basis, 'declared', 'exit-zero interrupted rows must not train reservations')
  }
  assert.equal(api.reservationForJob(history().map(() => measured(1, 100, { served: true })), 'heavy', machine).basis, 'measured')
})

test('status keeps admission visible when the marker is removed during a managed run', async () => {
  const root = rootFor('removed-marker')
  enable(root); warm(root)
  await inspectRun(root, ['--job-class', 'repo:active'], {}, async () => {
    fs.unlinkSync(`${root}/admission-reservation.enabled`)
    const state = JSON.parse(await statusOutput(root, ['--json']))
    assert.equal(state.admission.enabled, false)
    assert.equal(state.admission.source, 'default')
    assert.equal(state.admission.running[0].jobClass, 'repo:active')
    assert.match(await statusOutput(root), /^reservation admission: off \(default\)$/m)
  })
})
