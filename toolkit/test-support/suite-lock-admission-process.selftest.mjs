import assert from 'node:assert/strict'
import { test } from 'node:test'
import path from 'node:path'
import { admissionRuntime } from './suite-lock-admission-fixtures.mjs'

const source = process.env.WT_ADMISSION_BIN ?? path.resolve(import.meta.dirname, '../../plugin/bin')
const runtime = admissionRuntime(source)
const { fs, clock } = runtime
const scratch = '/fixture'
const { acquireSuiteLock: acquireRealSuiteLock, releaseSuiteLock, readSuiteLockStatus } = runtime.load('lib/suite-lock.mjs')
const reservations = runtime.load('lib/host/suite-lock-reservations.mjs')
const { formatSuiteLockStatus, suiteLockStatusJson } = runtime.load('lib/suite-lock-status.mjs')
const { replaceQueuedCommand } = runtime.load('lib/host/suite-lock-replace.mjs')
const { readQueueSnapshot } = runtime.load('lib/host/suite-lock-queue.mjs')
const { setSuiteLockPrecedence } = runtime.load('lib/host/suite-lock-rank-state.mjs')
const { suiteJournalEvent, readSuiteLockJournal } = runtime.load('lib/suite-lock-journal.mjs')
const machine = { cores: 4, memMiB: 4096, load: 0, loadLimit: 4, availableMiB: 8192, floorMiB: 1024 }
const { mkdirSync, writeFileSync, readFileSync } = fs
const reservationTest = test
const acquireSuiteLock = (options) => acquireRealSuiteLock({ ...options, now: options.now ?? (() => clock.now),
  launchWatchdog: () => ({ pid: 123 }), resourceSampler: () => ({ stop: () => ({ peakCores: 1, peakMemMiB: 100,
    wallMs: 1000, unknownReasons: [] }) }) })
const plain = (value) => JSON.parse(JSON.stringify(value))
const pause = () => runtime.tick()

async function until(check, message) {
  for (let turn = 0; turn < 100; turn++) {
    if (check()) return
    await runtime.tick()
  }
  assert.fail(message)
}

function warmSupervisor(root, now = clock.now) {
  mkdirSync(root, { recursive: true })
  writeFileSync(path.join(root, 'admission-reservation.enabled'), '')
  const generation = `${path.basename(root)}-supervised`
  writeFileSync(path.join(root, 'reservations.json'), JSON.stringify({ version: 1, generation, holders: [], bypasses: {},
    createdAt: now, watchdog: { pid: 123, pidNamespace: null, heartbeat: now } }))
}

function history(root, cores = 1, memMiB = 100) {
  mkdirSync(root, { recursive: true })
  const rows = [0, 1, 2].map((number) => ({ leaseId: `history-${number}`, kind: 'exclusive', cmd: 'other', jobClass: 'fixture', event: 'release',
    ts: new Date(100_000).toISOString(), exit: 0, overlaps: [], resources: { peakCores: cores, peakMemMiB: memMiB,
      wallMs: 1000, unknownReasons: [] } }))
  writeFileSync(path.join(root, 'journal.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
  warmSupervisor(root)
}

test('a large overlap family still publishes one terminal without a job-count cap', () => {
  const root = path.join(scratch, 'many-overlaps')
  mkdirSync(root)
  const overlaps = Array.from({ length: 200 }, (_, i) => ({ leaseId: `overlapping-lease-${i}`, durationMs: i + 0.12345 }))
  suiteJournalEvent({ base: { root, leaseId: 'many', kind: 'exclusive', cmd: 'other' } }, 'release', {
    exit: 0, reservation: { cores: 1, memMiB: 1, mode: 'reservation' }, overlaps,
  })
  const [row] = readSuiteLockJournal(root).tickets
  assert.equal(row?.release?.overlaps.length, 200, 'every overlapped lease must survive terminal publication')
})

reservationTest('unavailable advisory journal keeps declared admission and release working', () => {
  const root = path.join(scratch, 'journal-unavailable')
  mkdirSync(path.join(root, 'lock.d'), { recursive: true })
  mkdirSync(path.join(root, 'queue.d'))
  const record = { pid: 123, leaseId: 'no-journal', level: 1, levelOrderVersion: 4, project: 'p', argv: ['fixture'], reservationProtocol: 1 }
  writeFileSync(path.join(root, 'queue.d/0000000000000001.json'), JSON.stringify(record))
  writeFileSync(path.join(root, 'lock.d/holder.json'), JSON.stringify({ reservationProtocol: 1, leaseId: 'g', pid: 1 }))
  writeFileSync(path.join(root, 'reservations.json'), JSON.stringify({ version: 1, generation: 'g', holders: [], bypasses: {},
    createdAt: clock.now, watchdog: { pid: 123, startTime: null, heartbeat: clock.now } }))
  const waiting = { root, lockDir: path.join(root, 'lock.d'), queueDir: path.join(root, 'queue.d'), ticket: 1, record }
  const lease = reservations.pollReservationLease(waiting, record, { readMachine: () => machine })
  assert.equal(lease?.holder.reservation.mode, 'exclusive', 'journal unavailability must fall back to declared exclusive admission')
  assert.equal(releaseSuiteLock(lease, { exit: 0 }), true)
  assert.equal(reservations.readReservationState(root).holders.length, 0)
})

reservationTest('resource history follows completion append order rather than request or wall-clock order', async () => {
  const root = path.join(scratch, 'completion-order')
  mkdirSync(root)
  const row = (leaseId, event, cores = 1) => ({ leaseId, kind: 'exclusive', cmd: 'other', jobClass: 'fixture', event,
    ts: new Date(event === 'release' && leaseId === 'long' ? 500 : 1000).toISOString(), exit: 0, overlaps: [],
    resources: { peakCores: cores, peakMemMiB: 100, wallMs: 1000, unknownReasons: [] } })
  const rows = [row('long', 'request'), ...Array.from({ length: 10 }, (_, i) => row(`short-${i}`, 'request')),
    ...Array.from({ length: 10 }, (_, i) => row(`short-${i}`, 'release')), row('long', 'release', 2)]
  writeFileSync(path.join(root, 'journal.jsonl'), rows.map((entry) => JSON.stringify(entry)).join('\n') + '\n')
  warmSupervisor(root)
  const lease = await acquireSuiteLock({ root, reservation: true, jobClass: 'fixture', readMachine: () => machine,
    waitS: 2, pollMs: 10, argv: ['fixture'], env: {} })
  try {
    assert.equal(lease.holder.reservation.cores, 2.5, 'the newest completed peak must survive the ten-run window')
  } finally { releaseSuiteLock(lease, { exit: 0 }) }
})

reservationTest('third non-fitting lease waits; load overload requests no stop', async () => {
  const root = path.join(scratch, 'fit')
  history(root)
  const controller = new AbortController()
  const budget = { ...machine, cores: 2.6 }
  const options = { root, reservation: true, jobClass: 'fixture', readMachine: () => budget, waitS: 2, pollMs: 10, argv: ['fixture'], env: {} }
  const one = await acquireSuiteLock(options)
  const two = await acquireSuiteLock(options)
  let third
  let observed = false
  const pending = acquireSuiteLock({ ...options, signal: controller.signal, onWait: () => { observed = true } })
    .then((lease) => { third = lease }, (error) => { assert.equal(error.code, 'ABORT_ERR') })
  try {
    await until(() => observed, 'non-fitting ticket must queue')
    assert.equal(third, undefined)
    budget.load = 10
    releaseSuiteLock(two, { exit: 0 })
    await pause()
    assert.equal(third, undefined, 'CPU overload must keep the now-fitting third ticket waiting')
    assert.equal(reservations.reservationStopReason(one), null, 'CPU overload never stops a holder')
  } finally { controller.abort(); await pending; releaseSuiteLock(one); releaseSuiteLock(two); if (third) releaseSuiteLock(third) }
})

reservationTest('legacy API holder never overlaps reservation holders', async () => {
  const root = path.join(scratch, 'legacy')
  history(root)
  const options = { root, reservation: true, jobClass: 'fixture', readMachine: () => machine, waitS: 2, pollMs: 10, argv: ['fixture'], env: {} }
  const one = await acquireSuiteLock(options)
  assert.equal(one.reservationLease, true, 'fixture must exercise a reservation fence')
  let old
  let observed = false
  const waiting = acquireSuiteLock({ ...options, reservation: false, onWait: () => { observed = true } }).then((lease) => { old = lease })
  try {
    await until(() => observed, 'exclusive client must wait behind reservation fence')
    assert.equal(old, undefined)
    releaseSuiteLock(one, { exit: 0 })
    await until(() => old, 'legacy holder must acquire after release')
    await waiting
    assert.equal(old.reservationLease, undefined)
  } finally { releaseSuiteLock(one); await waiting; if (old) releaseSuiteLock(old) }
})

reservationTest('a legacy static holder drains before reservation admission', async () => {
  const root = path.join(scratch, 'static-first')
  history(root)
  const options = { root, jobClass: 'fixture', readMachine: () => machine, waitS: 2, pollMs: 10, argv: ['fixture'], env: {} }
  const legacy = await acquireSuiteLock({ ...options, static: true })
  let managed
  let polls = 0
  const pending = acquireSuiteLock({ ...options, reservation: true, onQueuePlace: () => { polls++ } })
    .then((lease) => { managed = lease })
  try {
    await until(() => managed || polls >= 3, 'reservation candidate must inspect the static compatibility holder')
    assert.equal(managed, undefined, 'legacy static work must never overlap reservation holders')
    releaseSuiteLock(legacy, { exit: 0 })
    await until(() => managed, 'managed holder must acquire after release')
    await pending
    assert.equal(managed.reservationLease, true)
  } finally { releaseSuiteLock(legacy); await pending; if (managed) releaseSuiteLock(managed) }
})

reservationTest('reservation rank uses the same injected precedence clock as the existing queue', async () => {
  const root = path.join(scratch, 'precedence-clock')
  history(root)
  setSuiteLockPrecedence(root, { project: 'favored', until: new Date(2000).toISOString(), source: 'fixture' })
  const seen = new Set()
  const order = []
  const held = []
  const budget = { ...machine, load: 99 }
  const launch = (project, priority) => acquireSuiteLock({ root, reservation: true, jobClass: 'fixture', readMachine: () => budget,
    now: () => 1000, project, priority, size: 'L', pollMs: 10, argv: ['fixture'], env: {},
    onQueuePlace: () => seen.add(project) }).then((lease) => { order.push(project); held.push(lease) })
  const state = reservations.readReservationState(root)
  state.watchdog.heartbeat = 1000
  writeFileSync(`${root}/reservations.json`, JSON.stringify(state))
  const pending = [launch('favored', 'P2'), launch('ordinary', 'P0')]
  try {
    await until(() => seen.size === 2, 'both ranked candidates must queue under overload')
    budget.load = 0
    await until(() => held.length === 2, 'both candidates fit')
    await Promise.all(pending)
    assert.deepEqual(order, ['favored', 'ordinary'], 'reservation admission must preserve precedence under the injected clock')
  } finally { for (const lease of held) releaseSuiteLock(lease, { exit: 0 }) }
})

reservationTest('reservation holders fence newly arriving legacy static work', async () => {
  const root = path.join(scratch, 'static-last')
  history(root)
  const options = { root, jobClass: 'fixture', readMachine: () => machine, waitS: 2, pollMs: 10, argv: ['fixture'], env: {} }
  const managed = await acquireSuiteLock({ ...options, reservation: true })
  let legacy
  let polls = 0
  const pending = acquireSuiteLock({ ...options, static: true, onQueuePlace: () => { polls++ } })
    .then((lease) => { legacy = lease })
  try {
    await until(() => legacy || polls >= 3, 'static candidate must inspect the compatibility fence')
    assert.equal(legacy, undefined, 'static admission must be excluded in the reverse direction too')
    releaseSuiteLock(managed, { exit: 0 })
    await until(() => legacy, 'static holder must acquire after release')
    await pending
  } finally { releaseSuiteLock(managed); await pending; if (legacy) releaseSuiteLock(legacy) }
})

for (const domain of ['main', 'static']) reservationTest(`a dead legacy ${domain} holder is reclaimed before reservations`, async () => {
  const root = path.join(scratch, `dead-${domain}`)
  history(root)
  clock.dead.add(456)
  const lockDir = path.join(root, domain === 'static' ? 'static-lane/lock.d' : 'lock.d')
  mkdirSync(lockDir, { recursive: true })
  writeFileSync(path.join(lockDir, 'holder.json'), JSON.stringify({ pid: 456, startTime: null,
    pidNamespace: null, startedAt: new Date(clock.now).toISOString(), leaseId: `dead-${domain}`, argv: ['fixture'] }))
  const lease = await acquireSuiteLock({ root, reservation: true, jobClass: 'fixture', readMachine: () => machine, waitS: 5, staleS: 5,
    pollMs: 10, argv: ['fixture'], env: {} })
  try {
    assert.equal(lease.reservationLease, true, 'a proven dead legacy holder must not strand the new queue')
    assert.notEqual(JSON.parse(readFileSync(path.join(lockDir, 'holder.json'), 'utf8')).leaseId, `dead-${domain}`,
      'the stale compatibility holder must actually be reclaimed')
  } finally { releaseSuiteLock(lease, { exit: 0 }) }
})

reservationTest('replacing a queued command retains its explicit class footprint whatever the argv', async () => {
  const root = path.join(scratch, 'replace')
  history(root)
  const options = { root, reservation: true, jobClass: 'fixture', readMachine: () => machine, waitS: 2, pollMs: 10, argv: ['fixture'], env: {} }
  const one = await acquireSuiteLock(options)
  let load = 99
  let polls = 0
  let two
  const pending = acquireSuiteLock({ ...options, replaceable: true, readMachine: () => { polls++; return { ...machine, load } } })
    .then((lease) => { two = lease })
  try {
    await until(() => polls > 0, 'replacement candidate must queue')
    const [queued] = readQueueSnapshot(path.join(root, 'queue.d'))
    assert.equal(queued.holder.journal?.cmd, 'other', 'replacement fixture starts in the other argv category')
    replaceQueuedCommand(root, queued.number, ['test'])
    load = 0
    const before = polls
    await until(() => two || polls > before + 2, 'explicit class footprint must be checked')
    assert.equal(polls - before, 2, 'replacement must use class history on the first fitting poll, not repair an argv-keyed decision on a later poll')
    assert.ok(two, 'replacement must share using its class history despite a different argv category')
    await pending
    assert.deepEqual(plain(two.replacementArgv), ['test'], 'execute the accepted replacement')
    assert.equal(two.holder.reservation.mode, 'reservation')
    assert.equal(two.holder.jobClass, 'fixture')
    assert.equal(two.holder.reservation.cores, 1.25)
    assert.equal(two.record.journal.cmd, 'test', 'replacement must exercise the changed-category history lookup')
  } finally { releaseSuiteLock(one); await pending; if (two) releaseSuiteLock(two) }
})

reservationTest('concurrent API leases each publish exactly one terminal and symmetric overlap', async () => {
  const root = path.join(scratch, 'terminal')
  history(root)
  const options = { root, reservation: true, jobClass: 'fixture', readMachine: () => machine, waitS: 2, pollMs: 10,
    argv: ['fixture'], env: { WT_SUITE_LOCK_PRIORITY: 'P1' } }
  const one = await acquireSuiteLock(options)
  let two
  const waiting = acquireSuiteLock(options).then((lease) => { two = lease })
  try {
    await until(() => two, 'a second fitting reservation must acquire while the first holds')
    await pause()
    releaseSuiteLock(one, { exit: 0, served: true })
    releaseSuiteLock(one, { exit: 0, served: true })
    releaseSuiteLock(two, { exit: 0, served: true })
    const rows = readFileSync(path.join(root, 'journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    for (const lease of [one, two]) {
      const ends = rows.filter((row) => row.leaseId === lease.holder.leaseId && row.event === 'release')
      assert.equal(ends.length, 1, 'one terminal per concurrent lease')
      assert.equal(ends[0].overlaps.length, 1)
      assert.ok(ends[0].overlaps[0].durationMs > 0)
    }
  } finally { releaseSuiteLock(one); await waiting; if (two) releaseSuiteLock(two) }
})

reservationTest('watchdog stop is serialized and requeue preserves original ticket and rank', async () => {
  assert.equal(typeof reservations.watchReservationMemory, 'function', 'watchdog transaction seam exists')
  const root = path.join(scratch, 'watchdog')
  history(root)
  const options = { root, reservation: true, jobClass: 'fixture', readMachine: () => machine, waitS: 2, pollMs: 10, argv: ['fixture'],
    priority: 'P2', size: 'L', env: {} }
  const one = await acquireSuiteLock(options)
  const two = await acquireSuiteLock(options)
  try {
    reservations.watchReservationMemory(root, { ...machine, availableMiB: 0 })
    reservations.watchReservationMemory(root, { ...machine, availableMiB: 0 })
    const state = reservations.readReservationState(root)
    assert.equal(state.holders.filter((holder) => holder.stop).length, 1, 'one outstanding stop')
    assert.equal(state.holders.find((holder) => holder.stop).leaseId, two.holder.leaseId)
    releaseSuiteLock(two, { exit: 75, served: false, requeue: true })
    const [retry] = readQueueSnapshot(path.join(root, 'queue.d'))
    assert.equal(retry?.number, two.ticket, 'retry ticket must exist before freed capacity is observable')
    for (const key of ['level', 'startedAt', 'lightGrantsAtQueue', 'p0GrantsAtQueue']) assert.equal(retry.holder[key], two.record[key])
    assert.equal(retry.holder.memoryRetries, 1)
    assert.notEqual(retry.holder.leaseId, two.holder.leaseId)
    releaseSuiteLock(one, { exit: 0 })
    const again = await acquireSuiteLock({ ...options, priority: 'P0', light: true, project: 'different', size: 'S', requeue: two })
    try {
      assert.equal(again.ticket, two.ticket, 'requeue keeps original ticket')
      assert.equal(again.holder.level, 2, 'requeue keeps original priority')
      assert.equal(again.record.light, two.record.light, 'requeue must not inherit a newly requested light class')
      assert.equal(again.record.project, two.record.project)
      assert.equal(again.record.size, two.record.size)
      assert.notEqual(again.holder.leaseId, two.holder.leaseId, 'new attempt has its own terminal identity')
    } finally { releaseSuiteLock(again, { exit: 0 }) }
    const rows = readFileSync(path.join(root, 'journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    const stopped = rows.filter((row) => row.leaseId === two.holder.leaseId && row.event === 'release')
    assert.equal(stopped.length, 1)
    assert.equal(stopped[0].cause, 'memory-pressure')
  } finally { releaseSuiteLock(one); releaseSuiteLock(two) }
})

reservationTest('a released memory victim keeps its place ahead of an already polling peer', async () => {
  const root = path.join(scratch, 'retry-place')
  history(root)
  const options = { root, reservation: true, jobClass: 'fixture', readMachine: () => ({ ...machine, cores: 2.5 }),
    waitS: 5, pollMs: 10, argv: ['fixture'], priority: 'P2', project: 'same', env: {} }
  const keeper = await acquireSuiteLock(options)
  const victim = await acquireSuiteLock(options)
  let peer
  let polls = 0
  const pending = acquireSuiteLock({ ...options, onQueuePlace: () => { polls++ } }).then((lease) => { peer = lease })
  let retry
  try {
    await until(() => polls > 0, 'peer must already be polling')
    reservations.watchReservationMemory(root, { ...machine, availableMiB: 0 })
    releaseSuiteLock(victim, { exit: 75, served: false, requeue: true })
    const before = polls
    await until(() => peer || polls > before + 2, 'peer must observe the released capacity')
    assert.equal(peer, undefined, 'a polling peer must not steal the memory retry position')
    retry = await acquireSuiteLock({ ...options, requeue: victim })
    assert.equal(retry.ticket, victim.ticket)
    releaseSuiteLock(retry, { exit: 0 })
    await until(() => peer, 'peer must acquire after retry')
    await pending
    assert.ok(peer.ticket > retry.ticket)
  } finally { releaseSuiteLock(keeper); releaseSuiteLock(victim); if (retry) releaseSuiteLock(retry); await pending; if (peer) releaseSuiteLock(peer) }
})

reservationTest('memory retry preserves populated light size and explicit class against conflicting inputs', async () => {
  const root = path.join(scratch, 'populated-retry')
  history(root)
  const options = { root, reservation: true, jobClass: 'fixture', light: true, size: 'M',
    readMachine: () => machine, waitS: 2, pollMs: 10, argv: ['fixture'], env: {} }
  const victim = await acquireSuiteLock(options)
  let again
  try {
    for (const record of [victim.record, reservations.readReservationState(root).holders[0]]) {
      assert.equal(Object.hasOwn(record, 'light'), true, 'light metadata must be populated before the stop')
      assert.equal(Object.hasOwn(record, 'size'), true, 'size metadata must be populated before the stop')
      assert.equal(record.light, true)
      assert.equal(record.size, 'M')
      assert.equal(record.jobClass, 'fixture')
    }
    reservations.watchReservationMemory(root, { ...machine, availableMiB: 0 })
    releaseSuiteLock(victim, { exit: 75, served: false, requeue: true })
    again = await acquireSuiteLock({ ...options, light: false, size: 'S', jobClass: 'conflicting', requeue: victim })
    assert.equal(again.ticket, victim.ticket)
    for (const record of [again.record, again.holder]) {
      assert.equal(record.light, true, 'resumed record retains its explicit light metadata')
      assert.equal(record.size, 'M', 'resumed record retains its explicit non-default size')
      assert.equal(record.jobClass, 'fixture', 'resumed record retains its workload identity')
    }
  } finally { releaseSuiteLock(victim); if (again) releaseSuiteLock(again, { exit: 0 }) }
})

reservationTest('thirty-three measured heavy leases fit without a holder-count cap', async () => {
  const root = path.join(scratch, 'many-holders')
  history(root)
  const count = 33
  const held = []
  try {
    for (let i = 0; i < count; i++) held.push(await acquireSuiteLock({ root, reservation: true, jobClass: 'fixture',
      readMachine: () => ({ ...machine, cores: count * 1.25, memMiB: count * 125 }),
      waitS: 5, pollMs: 10, argv: ['fixture'], env: {} }))
    assert.equal(reservations.readReservationState(root).holders.length, count,
      'resource fit, not a fixed number of jobs, must determine concurrent holders')
  } finally { for (const lease of held) releaseSuiteLock(lease, { exit: 0 }) }
})

for (const sensitive of [false, true]) reservationTest(`same-name light jobs use history, not their name: sensitive=${sensitive}`, async () => {
  const root = path.join(scratch, `sensitivity-${sensitive}`)
  if (!sensitive) warmSupervisor(root)
  if (sensitive) {
    history(root)
    const rows = readFileSync(path.join(root, 'journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    rows[1].exit = 1
    rows[1].overlaps = [{ leaseId: 'concurrent', durationMs: 1 }]
    writeFileSync(path.join(root, 'journal.jsonl'), rows.map(JSON.stringify).join('\n') + '\n')
  }
  const options = { root, reservation: true, jobClass: 'fixture', light: true, readMachine: () => machine,
    waitS: 5, pollMs: 10, argv: ['fixture'], env: {} }
  const first = await acquireSuiteLock(options)
  let second
  let polls = 0
  const pending = acquireSuiteLock({ ...options, onQueuePlace: () => { polls++ } }).then((lease) => { second = lease })
  try {
    await until(() => second || polls > 2, 'second same-name ticket must be inspected')
    assert.equal(first.holder.reservation.mode, 'exclusive')
    assert.equal(first.holder.reservation.basis, sensitive ? 'timing-history' : 'declared')
    assert.equal(second, undefined, 'both unmeasured and timing-sensitive light jobs must stay exclusive')
    releaseSuiteLock(first, { exit: 0 })
    await until(() => second, 'second ticket must acquire after release')
    await pending
  } finally { releaseSuiteLock(first); await pending; if (second) releaseSuiteLock(second) }
})

reservationTest('queue status exposes the same full-precision reservation used by admission', async () => {
  const root = path.join(scratch, 'queue-reservations')
  history(root, 1.00000001, 100.00000001)
  const budget = { ...machine, load: 99 }
  const controller = new AbortController()
  let polls = 0
  const pending = acquireSuiteLock({ root, reservation: true, jobClass: 'fixture', readMachine: () => budget, light: false,
    signal: controller.signal, pollMs: 10, argv: ['fixture'], env: {}, onQueuePlace: () => { polls++ } })
    .catch((error) => assert.equal(error.code, 'ABORT_ERR'))
  try {
    await until(() => polls > 1, 'resource waiter must queue')
    const state = readSuiteLockStatus({ root })
    assert.deepEqual(plain(state.queue[0].reservation), { mode: 'reservation', cores: 1.00000001 * 1.25, memMiB: 100.00000001 * 1.25, basis: 'measured' },
      'every queued managed job must show its admission reservation')
    assert.deepEqual(suiteLockStatusJson(state).queue[0].reservation, state.queue[0].reservation)
    const text = formatSuiteLockStatus(state, 'fixture')
    assert.match(text, /reservation 1\.25 cores, 125\.00 MiB \(measured\)/)
    assert.match(text, /P[012] reserved,/, 'a shareable heavy waiter must not be labelled exclusive')
  } finally { controller.abort(); await pending }
})
