import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { readSuiteLock } from '../suite-lock.mjs'
import { supervisionSlots } from '../lane-supervisor-core.mjs'
import { sameIdentity } from './lane-lock-wait.mjs'
import { laneHostDir } from './lane-host-dir.mjs'
import { parseStat } from './loaded-version/census.mjs'
import { createProcfs } from './procfs.mjs'
import { readQueueSnapshot } from './suite-lock-queue.mjs'
import { staticSemaphoreRoot } from './suite-lock-static-semaphore.mjs'

// A lane whose broker is queued on the suite lock is waiting, not working. Positive proof only: the
// lane's own supervision record, its process shape and the host queue must all agree, twice in a
// row. Anything unproved is `unknown`, and an unknown lane counts toward the bound.
//
// Real shape (a worker with two children; the lane is the descendant at the end of the other one):
//   node .../wt-lane.mjs --worker --dir <worktree> --run-id <id>
//     |- node .../lane-suite-lock-broker.mjs   (holds the host queue ticket itself)
//     `- sandbox wrapper chain (the record's childPid) ... -> opencode -> sh -> sleep
//
// The worker's argv is only a LOCATOR for the record (no path of this installation is pinned: a live
// worker may run another version). The record is read by its exact path; the host state is never
// scanned, created or written, and no process environment is read.

const MAX_HOPS = 12
const MAX_DESCENDANTS = 64
const TICKET_FRESH_MS = 30_000
const RUN_ID = /^[A-Za-z0-9._-]+$/
const LANE_NAMES = new Set(['opencode', 'codex'])
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash'])
const POLLING_COMMANDS = new Set([...SHELLS, 'sleep', 'tail'])
const ACTIVE_STATES = new Set(['running', 'decision-needed'])

class Unproved extends Error {}
const unproved = (reason) => new Unproved(reason)
const unknown = (reason) => ({ state: 'unknown', reason })
const safeInteger = (value) => Number.isSafeInteger(value)
const exited = (error) => error?.code === 'ENOENT' || error?.code === 'ESRCH'

const procfs = createProcfs()

function readChildren(pid) {
  const children = new Set()
  // Children are listed per thread: a lane with many threads may fork from any of them.
  for (const thread of readdirSync(`/proc/${pid}/task`)) {
    let text
    try { text = readFileSync(`/proc/${pid}/task/${thread}/children`, 'utf8').trim() } catch (error) {
      if (exited(error)) continue
      throw error
    }
    if (text && !/^\d+(?:\s+\d+)*$/.test(text)) throw new Error('malformed children')
    for (const child of text ? text.split(/\s+/) : []) children.add(Number(child))
  }
  return [...children]
}

export function readLaneQueueProcess(pid) {
  const text = procfs.readProcessStat(pid, 'utf8')
  const stat = parseStat(text)
  const startTime = Number(text.slice(text.lastIndexOf(')') + 2).split(' ')[19])
  const ppid = Number(stat?.ppid)
  if (!text.startsWith(`${pid} (`) || !stat || !safeInteger(ppid) || !safeInteger(startTime)) throw new Error('malformed process identity')
  const argv = procfs.readCommandLine(pid, 'utf8').split('\0')
  if (argv.at(-1) === '') argv.pop()
  return { pid, ppid, startTime, comm: stat.comm, state: stat.state, argv, namespace: procfs.readPidNamespace(pid), children: readChildren(pid) }
}

function readRecordFile(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

function resolveDeps(deps) {
  const env = deps.stateRoot ? { ...(deps.env ?? process.env), WT_LANE_HOST_STATE: deps.stateRoot } : deps.env ?? process.env
  const defaults = {
    platform: process.platform,
    now: () => Date.now(),
    readProcess: readLaneQueueProcess,
    readRecord: readRecordFile,
    readLock: (options) => readSuiteLock(options),
    readQueue: (dir, now) => readQueueSnapshot(dir, now),
    hostDir: (dir) => laneHostDir(dir, { env }),
    slots: (dir) => supervisionSlots(dir, { env }),
  }
  return { ...defaults, ...deps, env }
}

// A process that exited between two reads is simply absent; every other failure stays a failure.
function readIfPresent(pid, deps) {
  try { return deps.readProcess(pid) } catch (error) {
    if (exited(error)) return null
    throw error
  }
}

const hasBasename = (argv, name) => argv.some((part) => path.basename(part) === name)

function flagValues(argv, name) {
  const values = []
  argv.forEach((part, index) => {
    if (part === name) values.push(argv[index + 1])
    else if (part.startsWith(`${name}=`)) values.push(part.slice(name.length + 1))
  })
  return values
}

function findWorker(pid, deps) {
  const chain = []
  let row = deps.readProcess(pid)
  for (let hop = 0; hop <= MAX_HOPS; hop += 1) {
    if (hasBasename(row.argv, 'wt-lane.mjs') && row.argv.includes('--worker')) return { chain, worker: row }
    chain.push(row)
    if (row.ppid <= 1) break
    row = deps.readProcess(row.ppid)
  }
  throw unproved('no wt-lane worker ancestor')
}

function workerTarget(worker) {
  const dirs = flagValues(worker.argv, '--dir'), ids = flagValues(worker.argv, '--run-id')
  if (dirs.length !== 1 || ids.length !== 1) throw unproved('worker argv does not name one --dir and one --run-id')
  const [dir] = dirs, [runId] = ids
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw unproved('worker --dir is not an absolute path')
  if (typeof runId !== 'string' || !RUN_ID.test(runId)) throw unproved('worker --run-id is not a plain run id')
  return { dir, runId }
}

function findRecord({ dir, runId }, deps) {
  const base = deps.hostDir(dir)
  const found = []
  for (const slot of deps.slots(dir)) {
    const record = deps.readRecord(path.join(base, slot ? `supervision-${slot}` : 'supervision', `${runId}.json`))
    if (record !== null) found.push(record)
  }
  if (found.length !== 1) throw unproved(found.length ? 'supervision records are ambiguous' : 'no supervision record')
  return found[0]
}

function checkRecordWorker(record, worker) {
  const times = [record.workerStartTime, worker.startTime]
  if (record.workerPid !== worker.pid || !times.every(safeInteger) || times[0] !== times[1]) throw unproved('supervision record names another worker')
  if (!ACTIVE_STATES.has(record.state)) throw unproved('supervision record is not active')
}

function checkRecordIdentity(record, runId, worker, chain) {
  if (!record || typeof record !== 'object' || record.runId !== runId) throw unproved('supervision record names another run')
  checkRecordWorker(record, worker)
  const index = chain.findIndex((row) => row.pid === record.childPid)
  if (index < 0) throw unproved('record child is not an ancestor of the lane')
  if (!safeInteger(record.childStartTime) || record.childStartTime !== chain[index].startTime) throw unproved('record child start time differs')
  return index
}

function checkNoNestedLane(chain, childIndex) {
  // A lane started by another lane is never discounted through its parent's wait.
  if (chain.slice(1, childIndex + 1).some((row) => LANE_NAMES.has(row.comm))) throw unproved('another lane sits between this lane and the record child')
}

function checkQueued(record, runId) {
  if (record.queueWait?.status !== 'queued' || record.queueWait.runId !== runId) throw unproved('supervision record not queued')
}

// Names alone do not prove idleness: a shell can loop on builtins with a backgrounded sleep beside
// it. A polling descendant must be asleep, and a shell must be asleep waiting on a child.
function checkPollingRow(row) {
  if (!POLLING_COMMANDS.has(row.comm)) throw unproved('lane has non-polling descendants')
  if (row.state !== 'S') throw unproved(`lane descendant ${row.comm} is not asleep`)
  if (SHELLS.has(row.comm) && row.children.length === 0) throw unproved(`lane shell ${row.comm} is not waiting on a child`)
}

function checkPollingOnly(lane, deps) {
  const seen = new Set([lane.pid])
  const pending = [...lane.children]
  let sleeping = false
  if (pending.length === 0) throw unproved('lane has no polling descendant')
  while (pending.length) {
    const pid = pending.shift()
    if (seen.has(pid)) continue
    seen.add(pid)
    if (seen.size > MAX_DESCENDANTS) throw unproved('lane has too many descendants to inspect')
    const row = readIfPresent(pid, deps)
    if (row === null) continue
    checkPollingRow(row)
    sleeping ||= row.comm === 'sleep'
    pending.push(...row.children)
  }
  if (!sleeping) throw unproved('lane has no sleeping descendant')
}

function findBroker(worker, deps) {
  const brokers = worker.children.map((pid) => readIfPresent(pid, deps)).filter((row) => row && hasBasename(row.argv, 'lane-suite-lock-broker.mjs'))
  if (brokers.length !== 1) throw unproved(brokers.length ? 'worker has several suite-lock brokers' : 'worker has no suite-lock broker')
  const [broker] = brokers
  if (typeof broker.namespace !== 'string' || !broker.namespace) throw unproved('broker namespace unreadable')
  return broker
}

// The same identity the queue stores for a waiter; a missing namespace never matches another missing one.
function sameLiveIdentity(record, row) {
  return Boolean(row) && typeof row.namespace === 'string' && row.namespace !== '' && sameIdentity(record, row)
}

function otherLockHolder(holder, holderRow, broker) {
  return holderRow && holder.pid !== broker.pid && sameLiveIdentity(holder, holderRow) ? { pid: holderRow.pid, startTime: holderRow.startTime } : null
}

function readRootState(root, broker, deps) {
  const now = deps.now()
  const lock = deps.readLock({ env: deps.env, root, now: () => now })
  const tickets = deps.readQueue(path.join(root, 'queue.d'), now)
    .filter((entry) => entry.ageMs >= 0 && entry.ageMs < TICKET_FRESH_MS && sameLiveIdentity(entry.holder, broker))
  // A held root whose holder cannot be read might be held by this broker: nothing is proved.
  if (lock.held && (!lock.holder || typeof lock.holder !== 'object')) throw unproved('suite lock holder unreadable')
  const holder = lock.held ? lock.holder : null
  const holderRow = holder && safeInteger(holder.pid) ? readIfPresent(holder.pid, deps) : null
  return {
    root,
    tickets: tickets.map((entry) => entry.number),
    brokerHolds: Boolean(holder) && (holder.pid === broker.pid || sameLiveIdentity(holder, broker)),
    otherHolder: otherLockHolder(holder, holderRow, broker),
  }
}

function corroborate(broker, deps) {
  const root = deps.readLock({ env: deps.env, now: () => deps.now() }).root
  const states = [root, staticSemaphoreRoot(root)].map((candidate) => readRootState(candidate, broker, deps))
  if (states.some((state) => state.brokerHolds)) throw unproved('broker holds the suite lock')
  const withTicket = states.filter((state) => state.tickets.length > 0)
  if (withTicket.length === 0) throw unproved('no fresh broker ticket')
  if (!withTicket.some((state) => state.otherHolder)) throw unproved('no live lock holder ahead of the broker ticket')
  return states.map(({ root: where, tickets, otherHolder }) => ({ root: where, tickets, otherHolder }))
}

// One full pass of the predicate. Returns what was proved plus the stable tuple compared across passes.
function evaluate(pid, deps) {
  const { chain, worker } = findWorker(pid, deps)
  const target = workerTarget(worker)
  const record = findRecord(target, deps)
  const childIndex = checkRecordIdentity(record, target.runId, worker, chain)
  checkNoNestedLane(chain, childIndex)
  checkQueued(record, target.runId)
  checkPollingOnly(chain[0], deps)
  const broker = findBroker(worker, deps)
  const roots = corroborate(broker, deps)
  const child = chain[childIndex]
  return {
    runId: target.runId, broker,
    tuple: { worker: [worker.pid, worker.startTime], runId: target.runId, child: [child.pid, child.startTime],
      state: record.state, queueStatus: record.queueWait.status, broker: [broker.pid, broker.startTime], roots },
  }
}

/** `{ state: 'waiting', reason, waiterKey }` only when the lane's own record, process shape and the
 *  host queue all prove it is queued behind another holder, in two identical passes. */
export function inspectLaneQueueWait(pid, deps = {}) {
  const resolved = resolveDeps(deps)
  if (resolved.platform !== 'linux') return unknown(`queue-wait evidence unavailable on ${resolved.platform}`)
  try {
    const before = evaluate(pid, resolved)
    const after = evaluate(pid, resolved)
    if (JSON.stringify(before.tuple) !== JSON.stringify(after.tuple)) return unknown('queue-wait evidence changed during inspection')
    const ticket = after.tuple.roots.flatMap((state) => state.tickets).sort((left, right) => left - right)[0]
    return { state: 'waiting', waiterKey: after.runId,
      reason: `queued on the suite lock: lane run ${after.runId} is queued per its supervision record; broker pid ${after.broker.pid} waits with ticket ${ticket}` }
  } catch (error) {
    return unknown(error instanceof Unproved ? error.message : `lane queue evidence unreadable (${error.message})`)
  }
}
