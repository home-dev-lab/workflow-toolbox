import assert from 'node:assert/strict'
import { test } from 'node:test'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { admissionRuntime } from './suite-lock-admission-fixtures.mjs'

const bin = process.env.WT_ADMISSION_BIN ?? path.resolve(import.meta.dirname, '../../plugin/bin')
const runtime = admissionRuntime(bin)
const { fs, clock } = runtime
const reservations = runtime.load('lib/host/suite-lock-reservations.mjs')
const sections = runtime.load('lib/host/suite-lock-section.mjs')
const owned = runtime.load('lib/host/suite-lock-owned-section.mjs')
const policy = runtime.load('lib/suite-lock-admission.mjs')
const machineApi = runtime.load('lib/host/suite-lock-machine.mjs')
const { readSuiteResourceRuns } = runtime.load('lib/suite-lock-journal.mjs')
const healthy = { cores: 8, memMiB: 7000, load: 0, loadLimit: 8, availableMiB: 8000, floorMiB: 1000 }
const identity = () => ({ pid: 123, startTime: null, pidNamespace: null })
const holder = (leaseId, extra = {}) => ({ ...identity(), leaseId, level: 1, priority: 'P1', argv: ['fixture'], overlaps: [],
  reservation: { mode: 'reservation', cores: 1, memMiB: 100 }, ...extra })
const save = (root, state) => fs.writeFileSync(path.join(root, 'reservations.json'), JSON.stringify(state))

function fixture(name, holders = []) {
  const root = `/fixture/${name}`
  fs.mkdirSync(`${root}/queue.d`, { recursive: true })
  fs.writeFileSync(`${root}/admission-reservation.enabled`, '')
  const state = { version: 1, generation: name, holders, bypasses: {}, createdAt: clock.now,
    watchdog: { ...identity(), heartbeat: clock.now } }
  save(root, state)
  return { root, state }
}

function waiting(root) {
  const record = { ...holder('candidate-1'), reservationProtocol: 1, levelOrderVersion: 4,
    project: 'fixture', journal: { cmd: 'other', jobClass: 'fixture' }, jobClass: 'fixture' }
  fs.writeFileSync(`${root}/queue.d/0000000000000001.json`, JSON.stringify(record))
  return { root, ticket: 1, record, lockDir: `${root}/lock.d` }
}

function seedHistory(root) {
  const rows = [1, 2, 3].map((n) => ({ event: 'release', leaseId: `history-${n}`, kind: 'exclusive',
    ts: new Date(100_000).toISOString(), cmd: 'other', jobClass: 'fixture', exit: 0, overlaps: [],
    resources: { peakCores: 1, peakMemMiB: 100, wallMs: 1000, unknownReasons: [] } }))
  fs.writeFileSync(`${root}/journal.jsonl`, rows.map(JSON.stringify).join('\n') + '\n')
}

test('legacy section publishes only an empty reclaim directory', () => {
  const { root } = fixture('legacy-empty')
  fs.rmSync(`${root}/queue.d`, { recursive: true }); fs.unlinkSync(`${root}/admission-reservation.enabled`); fs.unlinkSync(`${root}/reservations.json`)
  sections.claimSuiteSection(root, () => {
    assert.deepEqual([...fs.readdirSync(root)], ['reclaim.d'], 'legacy section must publish only reclaim.d')
    assert.deepEqual([...fs.readdirSync(`${root}/reclaim.d`)], [], 'legacy reclaim.d must stay empty')
  })
})

test('legacy section retains the sixty-second ownerless bound', () => {
  assert.equal(sections.RECLAIM_DIR_STALE_MS, 60000, 'legacy stale bound must remain sixty seconds')
  const { root } = fixture('legacy-age')
  const directory = `${root}/reclaim.d`
  fs.mkdirSync(directory)
  for (const age of [11000, 61000]) {
    fs.utimesSync(directory, (clock.now - age) / 1000, (clock.now - age) / 1000)
    assert.equal(sections.claimSuiteSection(root, () => assert.fail('claim must return busy after reclaim')), sections.RECLAIM_BUSY)
    assert.equal(fs.existsSync(directory), age === 11000, `legacy directory retention at ${age} ms`)
  }
})

test('legacy busy release retains the exact base diagnostic', () => {
  const { root } = fixture('legacy-busy')
  fs.mkdirSync(`${root}/reclaim.d`)
  const before = clock.stderr.length
  assert.equal(sections.retrySuiteSection(root, () => assert.fail('busy section entered')), false)
  assert.equal(clock.stderr.slice(before), 'wt-suite-lock: release section busy after 3 s; holder retained, retry release\n',
    'legacy busy release must retain the base diagnostic')
})

test('owned section refuses the shared reclaim directory', () => {
  const { root } = fixture('owned-refusal')
  assert.throws(() => owned.claimOwnedSuiteSection(root, 'reclaim.d', () => {}), /reclaim\.d/,
    'owned protocol must refuse reclaim.d')
})

test('R6 unknown supervision never becomes an automatic stop', () => {
  const { root, state } = fixture('unknown-supervision', [holder('live')])
  const lease = { root, holder: state.holders[0] }
  state.watchdog.heartbeat = clock.now - 8000
  save(root, state)
  assert.equal(reservations.reservationStopReason(lease), null, 'stale watchdog must not stop healthy work')
  state.watchdog.heartbeat = clock.now
  state.memory = { unknown: 'unreadable' }
  save(root, state)
  assert.equal(reservations.reservationStopReason(lease), null, 'unknown memory must not stop work')
  fs.writeFileSync(`${root}/reservations.json`, '{')
  assert.equal(reservations.reservationStopReason(lease), null, 'unreadable state must not stop work')
  save(root, state)
})

for (const sensor of ['unknown', 'heartbeat', 'windows']) test(`R5 ${sensor} falls through to exclusive without a holder`, () => {
  const { root, state } = fixture(`fallback-${sensor}`)
  seedHistory(root)
  if (sensor === 'heartbeat') state.watchdog.heartbeat = clock.now - 8000
  save(root, state)
  const request = waiting(root)
  const reading = sensor === 'unknown' ? { unknown: 'test-unavailable' } : { ...healthy, wsl: sensor === 'windows' }
  const lease = reservations.pollReservationLease(request, request.record, { readMachine: () => reading })
  assert.equal(lease?.holder.reservation.mode, 'exclusive', `${sensor} must admit one exclusive job instead of waiting for a sensor`)
})

test('R5 stale sensors never share with an existing holder', () => {
  const { root } = fixture('fallback-held', [holder('existing')])
  const request = waiting(root)
  assert.equal(reservations.pollReservationLease(request, request.record, { readMachine: () => ({ unknown: 'missing' }) }), null)
  assert.equal(reservations.readReservationState(root).holders[0].stop, undefined)
})

test('R5 an invalid Windows sample cannot authorize sharing', () => {
  const { root, state } = fixture('invalid-windows', [holder('peer')])
  seedHistory(root)
  state.windowsMemory = { availableMiB: null, sampledAt: clock.now }
  save(root, state)
  const request = waiting(root)
  assert.equal(reservations.pollReservationLease(request, request.record, { readMachine: () => ({ ...healthy, wsl: true }) }),
    null, 'a timestamp without a valid Windows memory value must not authorize sharing')
})

test('R8 ownerless writer older than ten seconds is reclaimed', () => {
  const { root } = fixture('ownerless')
  fs.mkdirSync(`${root}/reservation-write.d`)
  fs.utimesSync(`${root}/reservation-write.d`, 0, 0)
  const request = waiting(root)
  // First pass withdraws while the outer reclaim directory is removed.
  let lease
  for (let attempt = 0; attempt < 3 && !lease; attempt++) lease = reservations.pollReservationLease(request, request.record, { readMachine: () => healthy })
  assert.ok(lease, 'an old ownerless writer must recover')
})

test('R8 live writer is never reclaimed merely by age', () => {
  const { root } = fixture('live-section')
  const directory = `${root}/reservation-write.d`
  fs.mkdirSync(directory)
  fs.writeFileSync(`${directory}/owner.json`, JSON.stringify(identity()))
  fs.utimesSync(directory, 0, 0)
  assert.equal(owned.claimOwnedSuiteSection(root, 'reservation-write.d', () => assert.fail('live owner was bypassed')), sections.RECLAIM_BUSY)
  assert.equal(fs.existsSync(directory), true, 'age must not remove a live writer')
})

test('R8 reconciliation removes a dead launcher and journals unknown release', () => {
  const { root, state } = fixture('dead-launcher')
  clock.dead.add(456)
  state.used = true
  state.holders = [holder('dead-grant', { pid: 456, startTime: null, stop: { cause: 'memory-pressure' } })]
  save(root, state)
  fs.mkdirSync(`${root}/lock.d`)
  fs.writeFileSync(`${root}/lock.d/holder.json`, JSON.stringify({ reservationProtocol: 1, leaseId: state.generation, pid: 1 }))
  reservations.watchReservationMemory(root, healthy)
  assert.equal(reservations.readReservationState(root).holders.length, 0, 'dead launchers must release capacity at writer entry')
  assert.equal(fs.existsSync(`${root}/lock.d`), false, 'last dead holder must remove its fence')
  const rows = fs.readFileSync(`${root}/journal.jsonl`, 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(rows[0].cause, 'launcher-dead')
  assert.equal(rows[0].exit, null)
})

test('R6 victim order is total for absent sequence and timestamps', () => {
  const holders = [holder('a'), holder('z'), holder('timed', { startedAtMs: 20 })]
  assert.equal(policy.watchdogDecision(holders, { availableMiB: 0, floorMiB: 1 })?.leaseId, 'timed', 'missing age counts as oldest')
  const tied = holders.slice(0, 2)
  assert.equal(policy.watchdogDecision(tied, { availableMiB: 0, floorMiB: 1 })?.leaseId,
    policy.watchdogDecision([...tied].reverse(), { availableMiB: 0, floorMiB: 1 })?.leaseId, 'lease id must break every remaining tie')
  assert.equal(policy.watchdogDecision([holder('newer-sequenced', { admittedSequence: 2, startedAtMs: 20 }),
    holder('older-legacy', { startedAtMs: 10 })], { availableMiB: 0, floorMiB: 1 })?.leaseId,
  'newer-sequenced', 'mixed sequence records must compare admission times rather than incompatible numeric units')
})

test('R6 expired stops are abandoned and the next victim can be chosen', () => {
  const { root } = fixture('expired-stop', [holder('old-stop', { admittedSequence: 2,
    stop: { cause: 'memory-pressure', at: clock.now - 21_000, deadline: clock.now - 1000 } }), holder('next', { admittedSequence: 1 })])
  reservations.watchReservationMemory(root, { ...healthy, availableMiB: 0 })
  const updated = reservations.readReservationState(root)
  assert.equal(updated.holders.length, 2, 'watchdog must retain both holders in persisted state')
  assert.equal(updated.holders[0].stop.abandoned, true, 'expired stop must no longer block the safety net')
  assert.equal(updated.holders[1].stop?.cause, 'memory-pressure')
  assert.equal(updated.holders[1].stop.deadline - updated.holders[1].stop.at, 20_000)
  reservations.releaseReservationLease({ root, holder: updated.holders[0] }, { exit: 0 })
  assert.equal(reservations.readReservationState(root).lastStopConfirmedAt, undefined, 'an abandoned request is not a confirmed memory stop')
})

test('R6 a killed victim launcher cannot block the next victim past its deadline', () => {
  const { root } = fixture('victim-launcher-crash', [holder('older', { admittedSequence: 1 }),
    holder('doomed', { pid: 789, startTime: null, admittedSequence: 2 })])
  reservations.watchReservationMemory(root, { ...healthy, availableMiB: 0 })
  const stop = reservations.readReservationState(root).holders[1].stop
  assert.equal(stop?.cause, 'memory-pressure')
  assert.equal(stop.deadline - stop.at, 20_000, 'stop request must have a twenty-second deadline')
  clock.dead.add(789)
  clock.now = stop.deadline + 20
  reservations.watchReservationMemory(root, { ...healthy, availableMiB: 0 })
  assert.equal(reservations.readReservationState(root).holders[0].stop?.cause, 'memory-pressure',
    'dead victim launcher must not strand the next memory stop')
})

test('R6 confirmed release settles five seconds before a new fresh low reading', () => {
  const victim = holder('victim', { stop: { cause: 'memory-pressure', at: clock.now, deadline: clock.now + 20_000 } })
  const { root } = fixture('settle', [victim, holder('remaining')])
  reservations.releaseReservationLease({ root, holder: victim }, { exit: 75 })
  reservations.watchReservationMemory(root, { ...healthy, availableMiB: 0 })
  assert.equal(reservations.readReservationState(root).holders[0].stop, undefined, 'confirmed stop needs a five-second settle window')
  const state = reservations.readReservationState(root)
  state.lastStopConfirmedAt = clock.now - 6000
  save(root, state)
  reservations.watchReservationMemory(root, { ...healthy, availableMiB: 0, sampledAt: clock.now - 7000 })
  assert.equal(reservations.readReservationState(root).holders[0].stop, undefined, 'pre-confirmation samples cannot select another victim')
  reservations.watchReservationMemory(root, { ...healthy, availableMiB: 0, sampledAt: clock.now })
  assert.equal(reservations.readReservationState(root).holders[0].stop?.cause, 'memory-pressure')
})

test('R5 publication rechecks the sensors after beforePublish', () => {
  const { root } = fixture('publish-reread', [holder('peer')])
  seedHistory(root)
  const request = waiting(root)
  let reading = healthy
  const lease = reservations.pollReservationLease(request, request.record, { readMachine: () => reading,
    beforePublish: () => { reading = { unknown: 'sensor-disappeared' } } })
  assert.equal(lease, null, 'a sensor lost between planning and publication must prevent sharing')
  assert.equal(reservations.readReservationState(root).holders.length, 1)
})

for (const sensor of ['heartbeat', 'windows']) test(`R5 publication rechecks ${sensor} freshness inside the writer`, () => {
  const { root, state } = fixture(`publish-${sensor}`, [holder('peer')])
  state.windowsMemory = { availableMiB: 8000, sampledAt: clock.now }
  save(root, state)
  seedHistory(root)
  const request = waiting(root)
  const lease = reservations.pollReservationLease(request, request.record, { readMachine: () => ({ ...healthy, wsl: true }),
    beforePublish: () => {
      const current = reservations.readReservationState(root)
      if (sensor === 'heartbeat') current.watchdog.heartbeat = clock.now - 6000
      else current.windowsMemory.sampledAt = clock.now - 11_000
      save(root, current)
    } })
  assert.equal(lease, null, `${sensor} going stale before publication must prevent a shared grant`)
})

test('watchdog main owns and closes its WSL reader', async () => {
  const source = readFileSync(path.join(bin, 'lib/host/suite-lock-watchdog.mjs'), 'utf8')
  const names = ['main', 'supervise', 'watchdogOwns', 'watchdogIdle']
  const bodies = names.map((name) => source.match(new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n\\}`))?.[0])
  assert.ok(bodies.every(Boolean), 'execute the actual watchdog declarations')
  const calls = []
  const state = { generation: 'fixture', watchdog: { pid: 123 }, holders: [holder('live')] }
  const main = vm.runInNewContext(`${bodies.join('\n')}; main`, {
    process: { pid: 123, stderr: { write: () => {} } }, RECLAIM_BUSY: sections.RECLAIM_BUSY,
    readReservationState: () => state, isWsl: () => true,
    readSuiteMachine: ({ windowsMemory }) => { calls.push(['machine', windowsMemory]); return healthy },
    watchReservationMemory: () => false,
    startWindowsMemoryReader: () => {
      calls.push('start')
      return { sample: () => { calls.push('sample'); return 123 }, close: () => calls.push('close') }
    },
  })
  await main('root', 'fixture')
  assert.deepEqual(calls, ['start', 'sample', ['machine', 123], 'close'], 'WSL watchdog must sample and close its owned reader')
})

for (const name of ['reservation-write.d', 'reclaim.d']) test(`R8 dead writer in ${name} is reclaimed`, () => {
  const { root } = fixture(`dead-${name}`)
  fs.mkdirSync(`${root}/${name}`)
  clock.dead.add(999)
  if (name !== 'reclaim.d') fs.writeFileSync(`${root}/${name}/owner.json`, JSON.stringify({ pid: 999 }))
  else fs.utimesSync(`${root}/${name}`, 0, 0)
  const request = waiting(root)
  let lease
  for (let attempt = 0; attempt < 3 && !lease; attempt++) lease = reservations.pollReservationLease(request, request.record, { readMachine: () => healthy })
  assert.ok(lease, 'a proven-dead writer must not strand admission')
})

function retryFixture(name, prepare) {
  let restore
  const local = admissionRuntime(bin, { onPause: (_ms, files, time) => restore?.(files, time) })
  const api = local.load('lib/host/suite-lock-reservations.mjs')
  const root = `/fixture/${name}`
  local.fs.mkdirSync(root)
  const state = { version: 1, generation: name, holders: [holder('release')], bypasses: {},
    createdAt: local.clock.now, watchdog: { ...identity(), heartbeat: local.clock.now } }
  const file = `${root}/reservations.json`
  local.fs.writeFileSync(file, JSON.stringify(state))
  restore = prepare(local, root, state)
  return { local, api, root, state }
}

test('R8 release retries a live writer beyond the old three-second cutoff', () => {
  const { local, api, root, state } = retryFixture('release-retry', (local, root) => {
    const directory = `${root}/reservation-write.d`
    local.fs.mkdirSync(directory)
    local.fs.writeFileSync(`${directory}/owner.json`, JSON.stringify({ pid: 123 }))
    const deadline = local.clock.now + 3300
    return (files, time) => { if (time.now >= deadline) files.rmSync(directory, { recursive: true, force: true }) }
  })
  assert.equal(api.releaseReservationLease({ root, holder: state.holders[0] }, { exit: 0 }), true,
    'release must retry a busy inner writer, not abandon its holder')
  assert.equal(api.readReservationState(root).holders.length, 0)
  assert.ok(local.clock.now >= 103300, 'logical release crossed the old cutoff')
})

test('R8 release retries a temporarily unreadable reservation state', () => {
  const { api, root, state } = retryFixture('release-unreadable', (local, root, state) => {
    const file = `${root}/reservations.json`
    local.fs.writeFileSync(file, '{')
    const deadline = local.clock.now + 100
    return (files, time) => { if (time.now >= deadline) files.writeFileSync(file, JSON.stringify(state)) }
  })
  assert.equal(api.releaseReservationLease({ root, holder: state.holders[0] }, { exit: 0 }), true,
    'temporary state failure must retry release instead of replacing the command result with an exception')
})

test('R5 Windows reader parses integer lines, ages samples and respawns one child', () => {
  assert.equal(typeof machineApi.startWindowsMemoryReader, 'function', 'watchdog needs an injectable streaming Windows reader')
  const spawned = []
  let now = 1000
  const reader = machineApi.startWindowsMemoryReader({ now: () => now, spawnReader: (...args) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill: () => { child.killed = true } })
    spawned.push({ child, args })
    return child
  } })
  assert.equal(spawned.length, 1)
  spawned[0].child.stdout.write('bad\n1048')
  assert.equal(reader.sample(), null)
  spawned[0].child.stdout.write('576\n')
  assert.deepEqual(JSON.parse(JSON.stringify(reader.sample())), { availableMiB: 1024, sampledAt: 1000 })
  now += 10_001
  assert.equal(reader.sample(), null, 'Windows samples older than ten seconds are unknown')
  spawned[0].child.emit('exit', 0)
  assert.equal(reader.sample(), null)
  assert.equal(spawned.length, 2, 'bounded reader must respawn after exit')
  reader.close()
  assert.equal(spawned[1].child.killed, true)
  assert.match(spawned[0].args[1].join(' '), /FreePhysicalMemory/)
})

test('R4 CPU booking capacity is exactly the online logical CPU count', () => {
  const value = machineApi.readSuiteMachine({ platform: 'linux', read: (file) => file === '/proc/meminfo' ? 'MemAvailable: 8388608 kB\n' : '',
    release: () => 'linux', total: () => 16 * 1024 ** 3, cpus: () => 8, load: () => [2] })
  assert.equal(value.cores, 8, 'CPU capacity must not include the old 1.5 overbooking factor')
})

test('R3 real machine capacity carries nominal budgets into measured oversize planning', () => {
  const capacity = machineApi.readSuiteMachine({ platform: 'linux', read: (file) => file === '/proc/meminfo' ? 'MemAvailable: 2097152 kB\n' : '',
    release: () => 'linux', exists: () => false, total: () => 16 * 1024 ** 3, cpus: () => 8, load: () => [2] })
  assert.equal(capacity.cores, 8)
  assert.equal(capacity.load, 2)
  assert.equal(capacity.totalMiB, 16384)
  assert.equal(capacity.floorMiB, 1638.4)
  assert.equal(capacity.memMiB, 2048 - 1638.4)
  const runs = (peakCores, peakMemMiB) => Array.from({ length: 3 }, () => ({ release: { exit: 0, overlaps: [],
    resources: { peakCores, peakMemMiB, wallMs: 1, unknownReasons: [] } } }))
  for (const history of [runs(7, 100), runs(1, 12000)]) {
    const reservation = policy.reservationForJob(history, 'heavy', capacity)
    assert.equal(reservation.basis, 'measured-oversize', 'real nominal capacity must turn oversized measurements into exclusive work')
    assert.deepEqual([...policy.admissionPlan([{ number: 1, reservation }], [], { ...capacity, load: 999 }, {}).admit], [1])
  }
  assert.equal(policy.reservationForJob(runs(1, 1000), 'heavy', capacity).basis, 'measured',
    'temporary low availability is not nominal oversize')
})

test('R5 classed measured jobs fall back on initially stale heartbeat or Windows samples', () => {
  for (const sensor of ['heartbeat', 'windows']) for (const occupied of [false, true]) {
    const { root, state } = fixture(`classed-stale-${sensor}-${occupied}`, occupied ? [holder('peer')] : [])
    seedHistory(root)
    state.windowsMemory = { availableMiB: 8000, sampledAt: clock.now }
    if (sensor === 'heartbeat') state.watchdog.heartbeat = clock.now - 6000
    else state.windowsMemory.sampledAt -= 11_000
    save(root, state)
    const request = waiting(root)
    const reading = { ...healthy, wsl: true }
    const runs = readSuiteResourceRuns(root).filter((run) => run.jobClass === request.record.jobClass)
    assert.equal(policy.reservationForJob(runs, 'heavy', reading).basis, 'measured', 'the stale-sensor candidate has qualifying explicit-class history')
    const lease = reservations.pollReservationLease(request, request.record, { readMachine: () => reading })
    if (occupied) assert.equal(lease, null, 'stale sensors cannot let even a measured class share')
    else assert.equal(lease?.holder.reservation.basis, 'sensor-unavailable', 'stale sensors still allow an exclusive cold-start grant')
    assert.ok(reservations.readReservationState(root).holders.every((entry) => !entry.stop))
  }
})

test('R2 a real memory-stop release neither trains nor disqualifies a measured class', () => {
  const stopped = holder('memory-attempt', { jobClass: 'fixture', stop: { cause: 'memory-pressure', at: clock.now, deadline: clock.now + 20_000 } })
  const { root } = fixture('memory-history', [stopped])
  seedHistory(root)
  reservations.releaseReservationLease({ root, holder: stopped, journal: { base: { root, leaseId: stopped.leaseId,
    jobClass: 'fixture', kind: 'exclusive', cmd: 'other' } } }, { exit: 75,
    resources: { peakCores: null, peakMemMiB: null, wallMs: 1, unknownReasons: ['interrupted'] } })
  const rows = fs.readFileSync(`${root}/journal.jsonl`, 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(rows.at(-1).cause, 'memory-pressure')
  assert.equal(rows.at(-1).exit, 75)
  const history = rows.filter((row) => row.jobClass === 'fixture').map((release) => ({ release }))
  assert.equal(policy.reservationForJob(history, 'heavy', healthy).basis, 'measured', 'interrupted unknown resources must not revoke three successful measurements')
  assert.equal(policy.reservationForJob(history.slice(-1), 'heavy', healthy).basis, 'declared', 'the memory stop cannot train a class on its own')
})

test('R5 machine reader preserves legacy source getter ordering', () => {
  const reads = []
  const fields = new Set(['platform', 'read', 'free', 'total', 'cpus', 'load'])
  const input = { platform: 'linux', read: () => 'MemAvailable: 8388608 kB\n', free: () => 0,
    total: () => 16 * 1024 ** 3, cpus: () => 8, load: () => [0], release: () => 'linux', exists: () => false }
  machineApi.readSuiteMachine(new Proxy(input, { get(target, key, receiver) {
    if (fields.has(key)) reads.push(key)
    return Reflect.get(target, key, receiver)
  } }))
  assert.deepEqual(reads, [...fields], 'legacy source properties must be read once, in their original order')
  assert.throws(() => machineApi.readSuiteMachine({ platform: 'win32', get read() { throw new Error('getter failed') } }),
    /getter failed/, 'legacy source getter errors must remain outside the measurement catch')
})

test('R5 WSL uses the minimum of Linux and fresh Windows memory', () => {
  const input = { platform: 'linux', read: (file) => file === '/proc/meminfo' ? 'MemAvailable: 8388608 kB\n' : '',
    release: () => 'microsoft-standard', total: () => 16 * 1024 ** 3, cpus: () => 8, load: () => [0], now: () => 1000,
    windowsMemory: { availableMiB: 2000, sampledAt: 1000 } }
  const value = machineApi.readSuiteMachine(input)
  assert.equal(value.availableMiB, 2000, 'WSL effective memory must include fresh Windows physical memory')
  assert.equal(value.wsl, true)
  assert.equal(machineApi.readSuiteMachine({ ...input, windowsMemory: null }).availableMiB, 8192, 'missing Windows memory leaves Linux safety net usable')
})

test('R5 WSL interop marker detects WSL without a Microsoft kernel string', () => {
  assert.equal(typeof machineApi.isWsl, 'function')
  assert.equal(machineApi.isWsl({ platform: 'linux', release: () => 'generic', exists: () => true }), true)
  assert.equal(machineApi.isWsl({ platform: 'darwin', release: () => 'microsoft', exists: () => true }), false)
})

test('R6 test floor can only rise and its memory stops retain the override', () => {
  const warnings = []
  const input = { platform: 'linux', read: (file) => file === '/proc/meminfo' ? 'MemAvailable: 8388608 kB\n' : '',
    release: () => 'linux', total: () => 8 * 1024 ** 3, cpus: () => 8, load: () => [0], warn: (text) => warnings.push(text) }
  try {
    runtime.process.env.WT_SUITE_LOCK_TEST_FLOOR_MIB = '9000'
    const raised = machineApi.readSuiteMachine(input)
    assert.equal(raised.floorMiB, 9000, 'test seam must raise the computed floor')
    const { root } = fixture('override-stop', [holder('victim')])
    reservations.watchReservationMemory(root, raised)
    assert.equal(reservations.readReservationState(root).holders[0].stop.floorOverrideMiB, 9000)
    reservations.releaseReservationLease({ root, holder: holder('victim'),
      journal: { base: { root, leaseId: 'victim', kind: 'exclusive' } } }, { exit: 75 })
    const rows = fs.readFileSync(`${root}/journal.jsonl`, 'utf8').trim().split('\n').map(JSON.parse)
    assert.equal(rows[0].floorOverrideMiB, 9000, 'memory-stop journal must retain the raised floor')
    runtime.process.env.WT_SUITE_LOCK_TEST_FLOOR_MIB = '1'
    assert.equal(machineApi.readSuiteMachine(input).floorMiB, 1024, 'test seam must never lower the floor')
    assert.match(warnings.join('\n'), /ignored/)
  } finally { delete runtime.process.env.WT_SUITE_LOCK_TEST_FLOOR_MIB }
})
