import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { closeQueuedReplacement, finishQueuedReplacement, replacementQueueFields } from './host/suite-lock-replace.mjs'
import path from 'node:path'
import { foreignNamespaceStale, pidProvesGone, platformOf, ticketIsStale, TICKET_SILENCE_MS } from './host/suite-lock-liveness.mjs'
import { suiteLockDir } from './host/suite-lock-dir.mjs'
import { assertCurrentSuiteLockClient } from './host/suite-lock-client-currency.mjs'
import { currentPidNamespace, processStartTime } from './host/pid-namespace.mjs'
import { discardDirectory, heartbeatTicket, abandonEmptyLockDir, ensureLightCounter, ensureP0Counter, readAdmissionCounter, readLightCounter, readP0Counter, readQueueSnapshot, reclaimInFlight, savedSuiteLockInFlight, recordAdmissionGrant, recordLightGrant, recordP0Grant, readHolderIn, removeDirectoryOlderThan, removeTicket, setLockAside } from './host/suite-lock-queue.mjs'
import { operatorReleaseSavedSuiteLocks, recoverSavedSuiteLocks, restoreSavedSuiteLock } from './host/suite-lock-restoration.mjs'
import { connectSuiteLockBroker } from './host/suite-lock-host.mjs'
import { displayArgv } from './suite-lock-display.mjs'
import * as suiteLockOrder from './suite-lock-order.mjs'
import { parseSuiteLockPriority, suiteLockPriority } from './suite-lock-priority.mjs'
import { readSuiteLockRankState, recordAbandonedSuiteLock, recordSuiteLockService, suiteLockReleaseOutcome } from './host/suite-lock-rank-state.mjs'
import { normalizeSuiteLockProject } from './suite-lock-rank-common.mjs'
import { observeSuiteQueuePlace, suiteQueueAdvanced } from './suite-lock-progress.mjs'
import { negotiateSuiteOffload } from './suite-lock-offload-client.mjs'
import { requestBrokerLease } from './suite-lock-broker-client.mjs'
import { suiteLockStatusSnapshot } from './suite-lock-status.mjs'
import { readSuiteResourceClasses, suiteJournalEvent } from './suite-lock-journal.mjs'
import { suiteResourceReleaseOutcome } from './suite-lock-resources.mjs'
import { acquireJournalLease, finishBrokerLease, finishSuiteResourceSample, handBackJournalLease, journalHolder, journalWaiterRecord, notePublishedLease } from './suite-lock-journal-lifecycle.mjs'
import { assertParkClaim, finishParkQueue, grantParkState, liveParkedTickets, parkQueueMetadata, parkStatusEntries, suiteLeaseWithPark, takeParkTicket } from './suite-lock-park.mjs'
import { staticLaneEnabled, staticLeaseRoot, staticRunCommand, withStaticLaneSnapshot } from './suite-lock-static.mjs'
import { cleanSuiteRecoveryFiles, journalReclaimedHolder, reapSuiteTicket, removeLeaseTickets } from './host/suite-lock-recovery.mjs'
import { claimSuiteSection, RECLAIM_BUSY, RECLAIM_DIR_STALE_MS, retrySuiteSection, retryWhileBusy } from './host/suite-lock-section.mjs'
import { pollReservationLease, readReservationState, releaseReservationLease, reservationLeaseHeld, reservationMarkerEnabled, reservationQueueStatus, reservationStateVisible, RESERVATION_PROTOCOL } from './host/suite-lock-reservations.mjs'
import { publishReservationRetry } from './host/suite-lock-memory-retry.mjs'
import { abandonFailedPublication, publishHolderFile, samePublication } from './host/suite-lock-publication.mjs'
import { windowsPidReused } from './host/suite-lock-identity.mjs'
import { prepareJournalTicket, takeJournalTicket } from './suite-lock-journal-lifecycle.mjs'
export { LIGHT_BYPASS_MAX_GRANTS, P0_BYPASS_MAX_GRANTS } from './suite-lock-order.mjs'

export const DEFAULT_SUITE_LOCK_WAIT_S = 2700
export const DEFAULT_SUITE_LOCK_STALE_S = 10_800
const { BOUNDED_P0_ORDER_VERSION, SUITE_LOCK_ORDER_VERSION, orderSuiteLockTickets } = suiteLockOrder
const suiteLockNow = (options) => options.now?.() ?? Date.now()
const SUITE_LOCK_MODULE_URL = import.meta.url
const publishedFailures = new WeakSet()

export function suiteLockWaitSeconds(env = process.env) {
  return env.WT_SUITE_LOCK_WAIT_S === undefined
    ? DEFAULT_SUITE_LOCK_WAIT_S
    : positiveSeconds(env.WT_SUITE_LOCK_WAIT_S, 'WT_SUITE_LOCK_WAIT_S')
}

// processStartTime (host perimeter) is recorded beside the PID so a reused PID does not read as the
// same holder: a live process with that PID but a different start time is a DIFFERENT process, and
// the lock is stale (M4 "dead locks kept", LOW 7).

function abortError() {
  const error = new Error('suite lock acquisition aborted')
  error.code = 'ABORT_ERR'
  return error
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError()
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return }
    const timer = setTimeout(done, ms)
    function done() { signal?.removeEventListener?.('abort', aborted); resolve() }
    function aborted() { clearTimeout(timer); signal?.removeEventListener?.('abort', aborted); reject(abortError()) }
    signal?.addEventListener?.('abort', aborted, { once: true })
  })
}

function positiveSeconds(value, name) {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) throw new Error(`${name} must be a non-negative number of seconds`)
  return number
}

export function readSuiteLock(options = {}) {
  const root = options.root ?? suiteLockDir(options.env, options.home, options.platform)
  const lockDir = path.join(root, 'lock.d')
  let holder = null
  let ageMs
  try { holder = JSON.parse(readFileSync(path.join(lockDir, 'holder.json'), 'utf8')) } catch { /* writer may still be publishing */ }
  try { ageMs = suiteLockNow(options) - statSync(lockDir).mtimeMs } catch (error) {
    if (error?.code === 'ENOENT') return { held: false, root, lockDir, holder: null, ageMs: null }
    throw error
  }
  return { held: true, root, lockDir, holder, ageMs }
}

export function readSuiteLockStatus(options = {}) {
  const now = suiteLockNow(options)
  const current = readSuiteLock({ ...options, now: () => now })
  const tickets = readQueueSnapshot(path.join(current.root, 'queue.d'), now).map((ticket) => ({
    number: ticket.number, record: ticket.holder, stale: ticketIsStale(ticket, options),
  }))
  const managed = reservationStateVisible(current.root)
  const queue = managed ? reservationQueueStatus(current.root, tickets) : tickets
  const snapshot = suiteLockStatusSnapshot(current, queue, readLightCounter(current.root), now, options.env ?? process.env, readP0Counter(current.root), readSuiteLockRankState(current.root, tickets))
  snapshot.resourceClasses = readSuiteResourceClasses(current.root)
  snapshot.reservations = managed ? readReservationState(current.root) : null
  snapshot.parked = parkStatusEntries(readSuiteLockParked(path.join(current.root, 'queue.d'), options, now), now)
  if (current.held) snapshot.stale = holderIsStale(current, options)
  return withStaticLaneSnapshot(snapshot, options.env ?? process.env, now, (ticket) => ticketIsStale(ticket, options))
}

const parkOwnerJudge = (options) => (owner) => foreignNamespaceStale({ holder: owner }, options) ?? pidProvesGone(owner, options)
export const parkAttemptIsGone = (holder) => parkOwnerJudge({})(holder)

export function readSuiteLockParked(queueDir, options = {}, now = suiteLockNow(options)) {
  const parked = liveParkedTickets(queueDir, now, parkOwnerJudge(options))
  if (parked.length === 0) return parked
  const waiting = new Set(readQueueSnapshot(queueDir, now).filter((ticket) => !ticketIsStale(ticket, options)).map((ticket) => ticket.number))
  return parked.filter((entry) => !waiting.has(entry.number))
}

// A lock.d with no valid holder.json was left by an acquirer that died between `mkdir` and publishing
// its holder (a live one publishes within milliseconds): reclaimable once this old.
const HALF_CREATED_LOCK_MS = 60_000
// Stale = positive proof the holder is gone. A host holder seen from inside a sandbox is never stale
// there (its PID proves nothing from that side). On Windows a signalable PID proves nothing either:
// --stale-s (3 h by default) only starts an identity probe, and the holder is stale only when its PID
// now names a process created after it published. Never the waiter's own --wait-s: a short-wait waiter
// reclaiming a live holder ran two suites at once.
export function holderIsStale(lock, options = {}) {
  if (!lock.held) return false
  if (!Number.isSafeInteger(lock.holder?.pid) || lock.holder.pid <= 0) return lock.ageMs !== null && lock.ageMs >= HALF_CREATED_LOCK_MS
  const platform = platformOf(options)
  const staleMs = positiveSeconds(options.staleS ?? DEFAULT_SUITE_LOCK_STALE_S, '--stale-s') * 1000
  const foreign = foreignNamespaceStale(lock, options)
  if (foreign !== null) return foreign
  if (pidProvesGone(lock.holder, options)) return true
  // Windows signalability does not prove process identity: past the age bound, the process table decides
  // (a recycled PID would otherwise make a crashed holder permanent). POSIX never reaches the probe.
  return windowsHolderReused(lock, platform, staleMs, options)
}

const holderAgeExpired = (lock, platform, staleMs) => platform === 'win32' && lock.ageMs !== null && lock.ageMs >= staleMs
const windowsHolderReused = (lock, platform, staleMs, options) => holderAgeExpired(lock, platform, staleMs) && windowsPidReused(lock.holder, options, suiteLockNow(options))

// A holder record is read from a file any local process can write, then printed on a terminal and
// into logs: control characters (escape sequences, newlines, C1, bidi overrides) are replaced and the
// command is capped, so a crafted argv cannot forge or hide a line.
export function formatSuiteLockHolder(holder) {
  if (!holder || typeof holder !== 'object') return 'holder unknown'
  const pid = Number.isSafeInteger(holder.pid) ? holder.pid : 'unknown'
  const started = new Date(holder.startedAt)
  const since = Number.isNaN(started.valueOf())
    ? 'unknown time'
    : started.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })
  return `holder pid ${pid} (${displayArgv(holder.argv)}) since ${since}${holder.priority === 'release' ? ' (release priority)' : ''}`
}

// Every acquirer uses the same FIFO mutex; a holder covers its descendant commands by marker.
// FIFO queue. Without it every waiter polled `mkdir lock.d` and the first poller after a release
// won, so a waiter asleep between polls starved behind arrivals that kept coming. Each waiter now
// takes a numbered ticket in queue.d (file layer: host/suite-lock-queue.mjs) and only the LOWEST live
// ticket may try to take the lock. A ticket is judged by the SAME rule as the holder (holderIsStale:
// pid, start time, pid namespace), its age read as the time since its last heartbeat.
// The head of the queue polls fast: the hand-over after a release takes a tenth of a second, and a
// launcher from an older release, which takes no ticket and polls every two seconds, rarely gets in first.
const HEAD_OF_QUEUE_POLL_MS = 100

// A ticket is stale on SILENCE or on PROOF, never on the caller's own bounds. Silence: a live waiter
// refreshes its record at least every TICKET_HEARTBEAT_MAX_MS, so a record silent for
// TICKET_SILENCE_MS has nobody behind it, in every view (host, sandbox, Windows) and whatever a
// populated namespace suggests; no caller's --wait-s/--stale-s can shorten that. Proof: the holder's
// own namespace and PID evidence (foreignNamespaceStale with no age branch, pidProvesGone). A waiter
// that was merely suspended puts its record back under the same number.
const TICKET_HEARTBEAT_MAX_MS = TICKET_SILENCE_MS / 4

// Light runs (a typecheck, a lint, one test file) go before exclusive tickets queued EARLIER than
// them: a 20-second run no longer waits behind every full suite queued before it. Only the ORDER
// changes; the lock is still held by one process at a time. A ticket sorts by (rank, number): rank 0
// for a light ticket, rank 1 for an exclusive one that light leases may still pass. What a full suite
// can lose is bounded by a COUNT, never by its age (in a backed-up queue every full suite is old, and
// an age bound would cancel the priority exactly when it is needed): the lock root keeps `light-grants`,
// a generation id plus how many light leases were granted under it; an exclusive ticket records both
// when it is queued and is passed at most LIGHT_BYPASS_MAX_GRANTS times, checked again after the lock
// is won. A ticket recorded under another generation (the counter was lost or replaced) is never passed,
// and while any live ticket comes from an older client, every waiter orders by number only.
// Both filesystem waiters and broker clients select their watchdog from the same current state.
function waiterBudget(wait, hold, ahead, holderPriority) {
  if (wait === 0) return 0
  return ahead === 0 || holderPriority === 'release' ? hold : wait
}
const progressPlace = ({ ahead, aheadExcludingRelease, total }) => ({ ahead, aheadExcludingRelease, total })

// Reclaims dead tickets and returns my place: how many live tickets are ahead, and how many in all.
function queuePlace(queueDir, mine, mineRecord, counter, options) {
  const now = suiteLockNow(options)
  cleanSuiteRecoveryFiles(queueDir, '.reaped-')
  readSuiteLockParked(queueDir, options, now)
  const live = [{ number: mine, record: mineRecord }]
  for (const ticket of readQueueSnapshot(queueDir, now)) {
    const { number } = ticket
    if (number === mine) continue
    if (ticketIsStale(ticket, options)) {
      reapSuiteTicket(queueDir, ticket, options)
      continue
    }
    live.push({ number, record: ticket.holder })
  }
  const rankState = options.staticDomain ? {} : readSuiteLockRankState(path.dirname(queueDir), live)
  const ordered = orderSuiteLockTickets(live, counter, now, readP0Counter(path.dirname(queueDir)), rankState).tickets
  const ranked = ordered.find((ticket) => ticket.number === mine)
  const preceding = ordered.slice(0, ordered.findIndex((ticket) => ticket.number === mine))
  const ahead = preceding.length
  return observeSuiteQueuePlace(options, { ahead, aheadExcludingRelease: preceding.filter((other) => other.record?.priority !== 'release').length, total: live.length,
    reason: ranked.reason, rankLevel: ranked.effectiveLevel, admissions: readAdmissionCounter(path.dirname(queueDir)) })
}

// true: acquired. 'unconfirmed': the holder was written, but the read-back found another holder or none
// (lock.d reclaimed or moved aside mid-write): not a grant, see pollQueue. false: the lock is held.
// 'reclaim': a reclaimer is in flight, so the acquisition is
// withdrawn (an acquirer that completes during a reclaim breaks the reclaimer's put-back; priority lets a
// waiter other than the head acquire, so the head-only assumption no longer covers it). The order matters:
// a reclaimer creates reclaim.d BEFORE it judges lock.d, so an acquirer that saw no reclaim.d after its
// mkdir is judged by that reclaimer as a fresh, unpublished lock and left alone.
function tryTakeLock(lockDir, holder, options) {
  try {
    mkdirSync(lockDir)
  } catch (error) {
    if (error?.code === 'EEXIST') return false
    throw error
  }
  if (reclaimInFlight(path.dirname(lockDir))) {
    abandonEmptyLockDir(lockDir)
    return 'reclaim'
  }
  try {
    options.beforePublish?.()
    return publishHolderFile(lockDir, holder, options)
  } catch (error) {
    // Reclaimed as half-created while this acquirer was suspended: the lock is no longer mine, and the
    // lock.d now there may be someone else's.
    if (unpublishedLockDisappeared(error)) return false
    abandonFailedPublication(lockDir)
    throw error
  }
}

const unpublishedLockDisappeared = (error) => error?.code === 'ENOENT' || error?.code === 'EEXIST'

// Returns true only when it removed the stale holder, so the caller retries at once; otherwise the
// caller's timeout check and sleep run (no spin behind another reclaimer's, or an abandoned, reclaim.d).
// leaseId identifies ONE acquisition; pid + startedAt is the rule for holders written by older copies.
const sameInstance = (left, right) => {
  if (left === null || right === null) return left === right
  if (left?.leaseId && right?.leaseId) return left.leaseId === right.leaseId
  return sameLegacyInstance(left, right)
}
const sameLegacyInstance = (left, right) => left?.pid === right?.pid && left?.startedAt === right?.startedAt

// Removes the judged lock instance and nothing newer: lock.d is renamed aside, and deleted only
// if the holder that moved is the one judged; a newer instance (a holder that acquired in between) is
// put back. `options.beforeReclaimRemoval` is a test seam that runs between judgment and removal.
function removeJudgedInstance(lockDir, judged, options, removed) {
  options.beforeReclaimRemoval?.()
  const aside = setLockAside(lockDir, { rename: options.reclaimRename, processStartTime: options.processStartTime })
  if (aside?.busy) return reportReclaimBusy(aside, options)
  options.afterLockAside?.()
  if (aside === null) return true
  const holder = readHolderIn(aside)
  if (sameInstance(holder, judged)) {
    try { removeLeaseTickets(path.dirname(lockDir), holder?.leaseId) } catch (error) {
      return restoreAfterCleanupError(aside, lockDir, options, error)
    }
    recordRemovedInstance(removed, lockDir, judged, options, holder)
    discardDirectory(aside)
    return true
  }
  if (!restoreSavedSuiteLock(aside, lockDir, options)) return false
  return false
}

function recordRemovedInstance(removed, lockDir, judged, options, holder) {
  if (removed) removed()
  else {
    const elapsedMs = recordAbandonedSuiteLock(path.dirname(lockDir), judged, options)
    journalReclaimedHolder(holder, options, elapsedMs)
  }
}

function restoreAfterCleanupError(aside, lockDir, options, error) {
  if (!restoreSavedSuiteLock(aside, lockDir, options)) return false
  throw error
}

// Set by a caller that retries a busy removal itself and names the outcome once, at its own bound.
const QUIET_BUSY = Symbol('quiet busy')

function reportReclaimBusy(outcome, options) {
  if (options[QUIET_BUSY]) return false
  const line = `wt-suite-lock: reclamation busy (${outcome.code} after ${outcome.attempts} attempts); lock directory retained`
  if (options.onWait) options.onWait(line)
  else process.stderr.write(`${line}\n`)
  return false
}

// All holder removals and ticket endings share reclaim.d. Residual cleanup
// needs both age and a dead claimant; it never writes another terminal.
function withReclaimSection(root, critical) {
  return claimSuiteSection(root, () => {
    cleanSuiteRecoveryFiles(root, 'lock.d.reclaimed-')
    return critical()
  })
}

function reclaimStaleHolder(root, lockDir, options) {
  const outcome = withReclaimSection(root, () => {
    const confirmed = readSuiteLock({ root })
    if (!holderIsStale(confirmed, options)) return false
    return removeJudgedInstance(lockDir, confirmed.holder, options)
  })
  return outcome === RECLAIM_BUSY ? false : outcome
}

// The P0 counter a P1/P2 ticket records at queue time (see P0_BYPASS_MAX_GRANTS). Never a failure of the
// acquisition: without a readable counter the ticket records nothing, is not P0-passable, and ages as before.
function p0QueueFields(root, priority) {
  if (priority !== 'P1' && priority !== 'P2') return {}
  try {
    const counter = ensureP0Counter(root)
    return { p0GrantsAtQueue: counter.grants, p0GrantsGeneration: counter.generation }
  } catch {
    return {}
  }
}

function waiterRecord(options, counter, priority, p0Fields) {
  return journalWaiterRecord({
    pid: process.pid,
    argv: options.argv ?? process.argv,
    cwd: options.cwd ?? process.cwd(),
    startedAt: new Date(suiteLockNow(options)).toISOString(),
    level: priority === 'release' ? 0 : Number(priority[1]),
    ...(priority === 'release' ? { priority: 'release' } : {}),
    ...queueClassFields(options, counter),
    levelOrderVersion: options.staticDomain ? BOUNDED_P0_ORDER_VERSION : SUITE_LOCK_ORDER_VERSION,
    project: normalizeSuiteLockProject(options.project), size: options.size,
    ...p0Fields,
    platform: options.platform ?? process.platform,
    pidNamespace: options.pidNamespace ?? currentPidNamespace(),
    startTime: options.startTime ?? processStartTime(process.pid),
    ...replacementQueueFields(options),
    ...(options.reservation === true ? { reservationProtocol: RESERVATION_PROTOCOL } : {}),
  }, options, priority)
}

const queueClassFields = (options, counter) => options.light === true
  ? { light: true } : { lightGrantsAtQueue: counter.grants, lightGrantsGeneration: counter.generation }

function describeWait(place, current, record) {
  const holder = current.held ? formatSuiteLockHolder(current.holder) : 'holder none (handing over)'
  let priority = ''
  if (record.priority === 'release') priority = ' (release priority)'
  else if (record.light === true) priority = ' (light priority)'
  return `position ${place.ahead + 1} of ${place.total}${priority}, ${holder}${place.reason?.line ? ', ' + place.reason.line : ''}`
}

// Windows reports a file or directory that another process is deleting ("delete pending") as EPERM,
// EACCES or EBUSY instead of ENOENT/EEXIST, and the lock's hot path meets exactly that when a holder
// releases while waiters poll: an attempt that meets one is retried. One that persists for
// TRANSIENT_FS_WINDOW_MS is a real permission problem and is thrown.
// After publication, errors instead end the lease through its release context.
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const TRANSIENT_FS_WINDOW_MS = 5000

async function retryTransient(operation, pauseMs, readSignal) {
  const since = Date.now()
  while (true) {
    const signal = readSignal?.()
    throwIfAborted(signal)
    try {
      return operation()
    } catch (error) {
      if (publishedFailures.has(error) || !TRANSIENT_FS_CODES.has(error?.code) || Date.now() - since >= TRANSIENT_FS_WINDOW_MS) throw error
      await sleep(pauseMs, signal)
    }
  }
}

// Revalidate after winning the atomic mutex, before counting any grant or returning a lease.
// Post-publication errors are released by the journal context, without retrying
// admission under the already-published holder.
function confirmAdmission(state, holder, place, options) {
  const { root, queueDir, ticket, record } = state
  const lease = { ...suiteLeaseWithPark(state, holder, options.park), staticDomain: options.staticDomain, startedMonotonic: performance.now() }
  assertParkClaim(state)
  const lightCounterBeforeGrant = readLightCounter(root)
  const confirmed = queuePlace(queueDir, ticket, record, lightCounterBeforeGrant, options)
  if (confirmed.ahead > 0) {
    handBackJournalLease(lease, state, options, releaseSuiteLock)
    return { again: true, place }
  }
  if (record.light === true) { lease.lightCounterBeforeGrant = lightCounterBeforeGrant; recordLightGrant(root) }
  throwIfAborted(options.signal)
  // A failed counter reset ends this published lease through the error-release path.
  if (record.level === 0 && record.priority !== 'release') recordP0Grant(root, options.p0GrantSeams)
  recordAdmissionGrant(root)
  lease.rankLevel = confirmed.rankLevel
  lease.reason = confirmed.reason
  closeQueuedReplacement(state, options.replacementSeams, options.onWait)
  return { lease: record.replaceToken ? { ...lease, replacementArgv: record.argv } : lease }
}

// One poll of the queue: `{ lease }` when acquired, `{ again: true, place }` to poll again at once, or
// `{ place, current }` to wait.
function pollQueue(state, options) {
  const { root, lockDir, queueDir, ticket, record } = state
  recoverSavedSuiteLocks(root, options)
  assertParkClaim(state)
  heartbeatTicket(queueDir, ticket, record, !state.resumed)
  const place = queuePlace(queueDir, ticket, record, readLightCounter(root), options)
  if (pendingPublicationIsCanonical(state)) return admitPublishedLease(state, takePendingHolder(state), place, options)
  if (record.reservationProtocol === RESERVATION_PROTOCOL) return pollManagedReservation(state, place, options)
  if (place.ahead === 0) {
    const holder = journalHolder(record, options, suiteLockNow(options))
    delete holder.lightGrantsAtQueue // queue-only: what a full suite records to bound how often light runs pass it
    delete holder.lightGrantsGeneration
    delete holder.p0GrantsAtQueue // queue-only: what a P1/P2 ticket records to bound how often declared P0 passes it
    delete holder.p0GrantsGeneration
    delete holder.levelOrderVersion // queue-only: the order reads it from waiting tickets, never from the holder
    options.beforeAcquire?.() // test seam: runs between the placement and the attempt
    const taken = tryTakeLock(lockDir, holder, options)
    notePublication(state, holder, taken)
    if (taken === true) return admitPublishedLease(state, holder, place, options)
    if (taken === 'reclaim') {
      removeDirectoryOlderThan(path.join(root, 'reclaim.d'), RECLAIM_DIR_STALE_MS)
      return { place, current: readSuiteLock({ root }) }
    }
  }
  const current = readSuiteLock({ root })
  // First in line and the holder released between my attempt and this read: try again now.
  if (place.ahead === 0 && !current.held) return { again: true, place }
  // Only the head of the queue reclaims (acquisition also withdraws while reclaim.d exists, see tryTakeLock).
  if (headReclaimed(place, current, root, lockDir, options)) return { again: true, place }
  return { place, current }
}

function pollManagedReservation(state, place, options) {
  for (const root of [state.root, staticLeaseRoot(state.root)]) {
    recoverSavedSuiteLocks(root, options)
    const current = readSuiteLock({ root })
    if (headReclaimed(place, current, root, current.lockDir, options)) return { again: true, place }
  }
  const holder = journalHolder(state.record, options, suiteLockNow(options))
  const lease = pollReservationLease(state, holder, options)
  if (!lease) return { place, current: readSuiteLock({ root: state.root }) }
  notePublishedLease(lease, options, releaseSuiteLock)
  options.afterPublish?.()
  closeQueuedReplacement(state, options.replacementSeams, options.onWait)
  return { lease }
}

function admitPublishedLease(state, holder, place, options) {
  notePublishedLease(suiteLeaseWithPark(state, holder, options.park), options, releaseSuiteLock)
  try {
    options.afterPublish?.()
    return confirmAdmission(state, holder, place, options)
  } catch (error) {
    if (error && typeof error === 'object') publishedFailures.add(error)
    throw error
  }
}

// A publication left unconfirmed (its lock.d was moved aside mid-write) becomes this acquirer's grant
// once recovery puts that lock.d back as the canonical one.
const pendingPublicationIsCanonical = (state) => Boolean(state.pendingHolder) && samePublication(readHolderIn(state.lockDir), state.pendingHolder)

// The latest unconfirmed publication stays pending until a grant (its own adoption or a fresh one).
function notePublication(state, holder, taken) {
  if (taken === 'unconfirmed') state.pendingHolder = holder
  else if (taken === true) state.pendingHolder = undefined
}

function takePendingHolder(state) {
  const holder = state.pendingHolder
  state.pendingHolder = undefined
  return holder
}

// The acquisition ends without adopting its unconfirmed publication: put any saved lock.d back first,
// then remove the canonical one only while it still carries that exact publication. A busy section, a
// lock.d still set aside, a busy rename or a transient filesystem error is retried for a bounded time;
// at the bound, or on any other error, the leftover is named once. The acquisition's own outcome (lease,
// timeout, abort) is never replaced by an error from here.
function abandonPendingPublication(state, options) {
  const holder = takePendingHolder(state)
  if (!holder) return
  let outcome
  try {
    outcome = retryWhileBusy(() => attemptPendingRemoval(state, holder, options),
      { sectionNow: options.sectionNow, sectionPause: options.sectionPause })
  } catch { /* reported below */ }
  if (outcome !== true) reportPendingLeftover(options)
}

const PENDING_REMOVAL_FAILED = Symbol('pending removal failed')

function attemptPendingRemoval(state, holder, options) {
  try { return removePendingPublication(state, holder, options) } catch (error) {
    return TRANSIENT_FS_CODES.has(error?.code) ? RECLAIM_BUSY : PENDING_REMOVAL_FAILED
  }
}

function reportPendingLeftover(options) {
  const line = 'wt-suite-lock: an unconfirmed holder publication may remain until its process exits or release --force'
  try {
    if (options.onWait) options.onWait(line)
    else process.stderr.write(`${line}\n`)
  } catch { /* best effort, see above */ }
}

function removePendingPublication(state, holder, options) {
  if (!recoverSavedSuiteLocks(state.root, options)) return RECLAIM_BUSY
  return withReclaimSection(state.root, () => {
    const current = readHolderIn(state.lockDir)
    if (!samePublication(current, holder)) return true
    return removeJudgedInstance(state.lockDir, current, { ...options, [QUIET_BUSY]: true }, () => undefined) ? true : RECLAIM_BUSY
  })
}

function headReclaimed(place, current, root, lockDir, options) {
  return place.ahead === 0 && current.held && holderIsStale(current, options) && reclaimStaleHolder(root, lockDir, options)
}

function acquisitionPriority(options, env) {
  if (options.mode !== undefined) throw new Error('unknown suite lease mode argument: mode')
  const explicit = options.priority === undefined ? undefined : parseSuiteLockPriority(options.priority)
  if (explicit === 'release' && options.light === true) throw new Error('release priority cannot be combined with light')
  // Release is refused anywhere inside a lane sandbox, whatever the route; only the level follows the route.
  const sandboxed = typeof env.WT_SUITE_LOCK_BROKER === 'string' && Boolean(env.WT_SUITE_LOCK_BROKER.trim())
  if (sandboxed && explicit === 'release') {
    const error = new Error('release priority is not available inside a lane sandbox')
    error.code = 'WT_SUITE_LOCK_PRIORITY_REFUSED'
    throw error
  }
  return suiteLockPriority({ priority: explicit }, env)
}

async function acquireSuiteLock(options = {}) {
  const env = options.env ?? process.env
  const priority = acquisitionPriority(options, env)
  throwIfAborted(options.signal)
  // The marker decision precedes every wait (including a broker connection). An explicit root
  // selects its own filesystem domain, regardless of the caller's broker environment.
  const domain = suiteLeaseDomain({ ...options, env })
  const id = coveredSuiteLease(env, domain)
  if (id) return { inherited: true, holder: { leaseId: id }, domain }
  // Inside a lane sandbox the host lock directory is not writable: the host-side broker takes the
  // lock for this process and holds it while the connection stays open (host/lane-suite-lock-broker.mjs).
  const broker = suiteBroker(env)
  if (broker && !options.root) return acquireBrokerSuiteLock(broker, options)
  const root = domain
  const waiting = prepareSuiteWait(root, reservationRequestOptions(root, options), env, priority)
  const { lockDir, queueDir, record } = waiting
  const ticket = await retryTransient(() => takeAcquisitionTicket(queueDir, record, options), HEAD_OF_QUEUE_POLL_MS, () => options.signal)
  const state = { root, lockDir, queueDir, ticket, record, ...parkQueueMetadata(record) }
  try {
    while (true) {
      throwIfAborted(options.signal)
      const step = await retryTransient(() => pollQueue(state, options), HEAD_OF_QUEUE_POLL_MS, () => options.signal)
      if (step.lease) return grantParkState(state, step.lease)
      const current = step.again ? readSuiteLock({ root }) : step.current
      const now = Date.now()
      observeSuiteHandover(waiting, step, current, now, options)
      observeSuitePlace(waiting, step, current, now, options)
      const { budget, remaining } = remainingSuiteWait(waiting, current, now)
      if (step.again) continue
      const delay = noticeSuiteWait(waiting, step, current, now, options)
      await sleep(Math.min(delay, budget / 4, remaining), options.signal)
    }
  } finally {
    abandonPendingPublication(state, options)
    try { finishQueuedReplacement(state) } finally { finishParkQueue(state, options.park, () => removeTicket(queueDir, ticket)) }
  }
}

function reservationRequestOptions(root, options) {
  if (options.reservation !== true || reservationMarkerEnabled(root)) return options
  return { ...options, reservation: false }
}

function takeAcquisitionTicket(queueDir, record, options) {
  if (!options.requeue) return takeParkTicket(queueDir, record, options, parkOwnerJudge(options))
  const leaseId = options.requeue.retryRecord?.leaseId ?? record.leaseId
  for (const key of Object.keys(record)) delete record[key]
  Object.assign(record, options.requeue.retryRecord ?? options.requeue.record, { leaseId })
  delete record.journal
  const ticket = options.requeue.ticket
  prepareJournalTicket(queueDir, record, ticket, ticket)
  publishReservationRetry(queueDir, ticket, record)
  return takeJournalTicket(queueDir, record, ticket)
}

function suiteBroker(env) {
  return typeof env.WT_SUITE_LOCK_BROKER === 'string' ? env.WT_SUITE_LOCK_BROKER.trim() : ''
}

function prepareSuiteWait(root, options, env, priority) {
  const lockDir = path.join(root, 'lock.d')
  const queueDir = path.join(root, 'queue.d')
  const waitMs = positiveSeconds(options.waitS ?? suiteLockWaitSeconds(env), '--wait-s') * 1000
  // An explicit zero wait stays a fail-fast request at the head too.
  const headWaitMs = waitMs === 0 ? 0 : Math.max(waitMs, positiveSeconds(options.staleS ?? DEFAULT_SUITE_LOCK_STALE_S, '--stale-s') * 1000)
  const pollMs = options.pollMs ?? 2000
  const noticeMs = options.noticeMs ?? 30_000
  const startedWaiting = Date.now()
  assertCurrentSuiteLockClient(SUITE_LOCK_MODULE_URL, SUITE_LOCK_ORDER_VERSION, env, options)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const record = waiterRecord(options, options.light === true ? null : ensureLightCounter(root), priority, p0QueueFields(root, priority))
  return { lockDir, queueDir, record, waitMs, headWaitMs, pollMs, noticeMs, nextNoticeAt: startedWaiting, lastProgressAt: startedWaiting,
    bestAhead: Infinity, lastPlace: null, lastHolderId: null, holderPriority: undefined }
}

function observeSuiteHandover(waiting, step, current, now, options) {
  const holderId = current.holder?.leaseId ?? null
  if (holderId && holderId !== waiting.lastHolderId) {
    waiting.holderPriority = current.holder.priority
    options.onHandover?.(holderId, current.holder.priority)
    renewSuiteHandover(waiting, step, now, options)
  }
  if (holderId) waiting.lastHolderId = holderId
}

function renewSuiteHandover(waiting, step, now, options) {
  if (waiting.lastHolderId || waiting.holderPriority === 'release') {
    waiting.lastProgressAt = now
    if (step.place) options.onProgress?.(progressPlace(step.place))
  }
}

function observeSuitePlace(waiting, step, current, now, options) {
  // Immediate retries retain their place; only actual progress renews the budget.
  if (step.place) {
    if (suiteQueueAdvanced(waiting.lastPlace, step.place)) {
      waiting.lastProgressAt = now
      options.onRenew?.(progressPlace(step.place))
    }
    waiting.lastPlace = step.place
    if (waiting.lastPlace.aheadExcludingRelease < waiting.bestAhead) {
      waiting.bestAhead = waiting.lastPlace.aheadExcludingRelease
      waiting.lastProgressAt = now
      options.onProgress?.(progressPlace(waiting.lastPlace))
      options.onWait?.(`waiting for suite lock: ${describeWait(waiting.lastPlace, current, waiting.record)}`)
      waiting.nextNoticeAt = now + waiting.noticeMs
    }
  }
}

function remainingSuiteWait(waiting, current, now) {
  // Once the non-release head is reached its budget holds, even while a release ticket passes.
  const budget = waiterBudget(waiting.waitMs, waiting.headWaitMs, waiting.bestAhead, waiting.holderPriority)
  const remaining = budget - (now - waiting.lastProgressAt)
  if (remaining <= 0) {
    const position = waiting.lastPlace ? `position ${waiting.lastPlace.ahead + 1} of ${waiting.lastPlace.total}` : 'position unknown'
    const timeout = new Error(`timed out waiting for suite lock: ${formatSuiteLockHolder(current.holder)}; no queue progress for ${((now - waiting.lastProgressAt) / 1000).toFixed(1)} s at ${position}; inspect with wt-suite-lock status`)
    timeout.code = 'WT_SUITE_LOCK_TIMEOUT'
    timeout.holder = current.holder
    throw timeout
  }
  return { budget, remaining }
}

function noticeSuiteWait(waiting, step, current, now, options) {
  const { place } = step
  if (now >= waiting.nextNoticeAt) {
    options.onWait?.(`waiting for suite lock: ${describeWait(place, current, waiting.record)}`)
    waiting.nextNoticeAt = now + waiting.noticeMs
  }
  return Math.min(place.ahead === 0 ? HEAD_OF_QUEUE_POLL_MS : TICKET_HEARTBEAT_MAX_MS, waiting.pollMs)
}

function inheritStaticLease(options, domain, id) {
  acquisitionPriority(options, options.env ?? process.env)
  throwIfAborted(options.signal)
  return { inherited: true, holder: { leaseId: id }, domain }
}

const acquireJournalledSuiteLock = (options = {}) => acquireJournalLease(acquireSuiteLock, options, suiteLeaseDomain(options), coveredSuiteLease, inheritStaticLease)
export { acquireJournalledSuiteLock as acquireSuiteLock }

// A broker from an older release refuses the `light` field with its generic request refusal: retry
// once without it (the run queues without priority) rather than fail a run only asking for priority.
// The exact refusal text of a broker from before priority; the current broker's text extends it (and names `light`).
const OLDER_BROKER_REFUSAL = 'error argv must be an array of strings (only argv and waitS accepted)'
// The pre-priority broker appends `; requested command "unavailable"` to it (develop 353112a5, lane-suite-lock-broker.mjs line 93).
const isOlderBrokerRefusal = (line) => line === OLDER_BROKER_REFUSAL || line.startsWith(`${OLDER_BROKER_REFUSAL};`)

async function acquireBrokerSuiteLock(socketPath, options) {
  options = await negotiateSuiteOffload(socketPath, options, readBrokerSuiteLock)
  if (options.light !== true && !options.offloadRequest) return requestBrokerSuiteLock(socketPath, options)
  try {
    return await requestBrokerSuiteLock(socketPath, options)
  } catch (error) {
    if (error?.code !== 'WT_SUITE_LOCK_BROKER_OLDER') throw error
    process.stderr.write(options.offloadRequest ? 'wt-suite-lock: the lane broker is older and does not take offload requests; this run queues locally\n' : 'wt-suite-lock: the lane broker is older and does not take priority requests; this run queues without priority\n')
    const lease = await requestBrokerSuiteLock(socketPath, { ...options, light: false, offloadRequest: undefined })
    // The grant is exclusive, whatever was requested: the run's watcher reads this, not the request.
    return { ...lease, holder: { ...lease.holder, light: false } }
  }
}

// The light runs `pnpm typecheck|lint|quality` (and `-r typecheck`): the one small table lane runners
// classify by, since a lane calls the runner with a bare command and no flags.
// A lane `vitest run <file>` is NOT in the table on purpose: Vitest filters by substring, so a file-shaped
// argument does not bound the selection, and the resolved config can enable coverage.

export function lightRunCommand(argv) {
  return ['pnpm', 'npm'].includes(argv?.[0]) && staticRunCommand(argv) && !argv.at(-1).includes(':')
}

function requestBrokerSuiteLock(socketPath, options) {
  return requestBrokerLease(socketPath, options, { positiveSeconds, suiteLockWaitSeconds, throwIfAborted, abortError,
    waiterBudget, isOlderBrokerRefusal, staleS: DEFAULT_SUITE_LOCK_STALE_S })
}

export function releaseSuiteLock(lease, outcome = {}, options = {}) {
  if (lease?.inherited) return true
  outcome = finishSuiteResourceSample(lease, outcome)
  if (lease?.broker) {
    return finishBrokerLease(lease, outcome)
  }
  if (lease?.reservationLease) return releaseReservationLease(lease, suiteResourceReleaseOutcome(suiteLockReleaseOutcome(lease, outcome)))
  return releaseFilesystemSuiteLock(lease, outcome, options)
}

function releaseFilesystemSuiteLock(lease, outcome, options) {
  if (!recoverSavedSuiteLocks(lease.root, options)) return reportReclaimBusy({ code: 'RESTORATION', attempts: 1 }, options)
  const current = readSuiteLock({ root: lease.root })
  if (!current.held) return true
  if (!sameInstance(current.holder, lease.holder)) return false
  outcome = suiteLockReleaseOutcome(lease, outcome)
  outcome = suiteResourceReleaseOutcome(outcome)
  return retrySuiteSection(lease.root, () => {
    if (savedSuiteLockInFlight(lease.root)) return RECLAIM_BUSY
    const confirmed = readSuiteLock({ root: lease.root })
    if (!confirmed.held) return true
    if (!sameInstance(confirmed.holder, lease.holder)) return false
    cleanSuiteRecoveryFiles(lease.root, 'lock.d.reclaimed-')
    recordSuiteLockService(lease, outcome)
    const removed = removeJudgedInstance(lease.lockDir, confirmed.holder, options, () => {
      suiteJournalEvent(lease.journal, 'release', outcome)
    })
    return removed ? true : RECLAIM_BUSY
  }, options)
}

function queryBroker(socketPath, request) {
  return new Promise((resolve, reject) => {
    const socket = connectSuiteLockBroker(socketPath)
    let text = ''
    const timer = setTimeout(() => socket.destroy(new Error('broker status unavailable after 2 s')), 2000)
    socket.once('connect', () => socket.write(`${JSON.stringify(request)}\n`))
    socket.on('data', (chunk) => { text += String(chunk) })
    socket.once('error', reject)
    socket.once('close', () => {
      clearTimeout(timer)
      resolve(text)
    })
  })
}

export async function readBrokerSuiteLock(socketPath) {
  const reply = await queryBroker(socketPath, { status: true })
  if (reply.startsWith('status ')) {
    const state = JSON.parse(reply.slice(7))
    if (typeof state.held === 'boolean') return state
  }
  // 0.189.x brokers reject a status request with exactly this text (later brokers add a suffix).
  if (reply.startsWith('error argv must be an array of strings')) return { held: null, holder: null, legacyStatus: 'status unavailable (older broker)' }
  throw new Error(`broker status unavailable: ${reply.trim()}`)
}

export function suiteLeaseDomain({ root, env = process.env, home, platform } = {}) {
  if (!root && env.WT_SUITE_LOCK_BROKER?.trim()) return `broker:${env.WT_SUITE_LOCK_BROKER.trim()}`
  return path.resolve(root ?? suiteLockDir(env, home, platform))
}

export function suiteLeaseMarker(lease) {
  const domain = lease.domain ?? (lease.broker ? 'broker:' + lease.broker : lease.root)
  const token = lease.staticDomain ? `static:${lease.holder.leaseId}` : lease.holder.leaseId
  return `${lease.staticDomain && !lease.broker ? path.dirname(domain) : domain}|${token}`
}

function suiteLeaseToken(marker, domain) {
  const prefix = `${domain}|`
  if (typeof marker !== 'string' || !marker.startsWith(prefix)) return null
  const token = marker.slice(prefix.length)
  const staticToken = token.startsWith('static:')
  const id = staticToken ? token.slice(7) : token
  return id ? { token, staticToken, id } : null
}

function coveredSuiteLease(env, domain, staticRequest) {
  const parsed = suiteLeaseToken(env.WT_SUITE_LEASE, domain)
  if (!parsed) return null
  const { token, staticToken, id } = parsed
  // The connection-owning ancestor stops its tree on loss. A typed static grant
  // only covers static children; exclusive work must acquire the main queue.
  if (domain.startsWith('broker:')) return coveredBrokerToken(staticToken, staticRequest, token)
  if (readSuiteLock({ root: domain }).holder?.leaseId === id) return id
  if (reservationLeaseHeld(domain, id)) return id
  if (readSuiteLock({ root: staticLeaseRoot(domain) }).holder?.leaseId === id) return staticRequest ? `static:${id}` : null
  const error = new Error(`suite lease ${id} from WT_SUITE_LEASE is no longer held; inspect with wt-suite-lock status`)
  error.code = 'WT_SUITE_LOCK_UNAVAILABLE'
  throw error
}

const coveredBrokerToken = (staticToken, staticRequest, token) => staticToken && !staticRequest ? null : token

export async function hasSuiteLeaseAsync(env = process.env, options = {}) {
  return Boolean(coveredSuiteLease(env, suiteLeaseDomain({ ...options, env }), options.static === true && staticLaneEnabled(env)))
}

export function operatorReleaseSuiteLock(options = {}) {
  const current = readSuiteLock(options)
  const saved = savedSuiteLockInFlight(current.root)
  if (!current.held && !saved) return { released: false, reason: 'free', holder: null }
  if (operatorHolderRetained(current, saved, options)) return { released: false, reason: 'live', holder: current.holder }
  options.beforeOperatorReclaim?.()
  // The same guarded critical section as a waiter's reclaim; busy when another holds it.
  const outcome = claimSuiteSection(path.dirname(current.lockDir), () => {
    const recovery = operatorReleaseSavedSuiteLocks(current.root, options)
    cleanSuiteRecoveryFiles(current.root, 'lock.d.reclaimed-', { ...options, preserveSavedDirectories: true })
    if (recovery) return recovery
    const confirmed = readSuiteLock(options)
    if (!confirmed.held) return { released: false, reason: 'free', holder: null }
    if (!operatorMayRemove(current, confirmed, options)) return { released: false, reason: 'live', holder: confirmed.holder }
    const removed = removeJudgedInstance(confirmed.lockDir, confirmed.holder, options)
    return removed ? { released: true, reason: options.force ? 'forced' : 'stale', holder: confirmed.holder } : { released: false, reason: 'live', holder: readSuiteLock(options).holder }
  })
  return outcome === RECLAIM_BUSY ? { released: false, reason: 'busy', holder: current.holder } : outcome
}

function operatorHolderRetained(current, saved, options) {
  return current.holder?.reservationProtocol || (!saved && !options.force && !holderIsStale(current, options))
}

function operatorMayRemove(current, confirmed, options) {
  if (options.force) return sameInstance(current.holder, confirmed.holder)
  return holderIsStale(confirmed, options)
}

// Windows needs a SHELL only to launch a `.cmd`/`.bat` shim (spawning one directly fails EINVAL).
// Passing `shell: true` for every command instead re-parses the argv through cmd.exe, which mangles
// quotes: measured 2026-09-17 on the 0.182.0 tag run, `node -e 'process.stdout.write("ran")'` exited 1
// on windows-latest while ubuntu and macOS passed. So the shell is decided per EXECUTABLE, never per
// platform alone. A bare name with no extension is resolved against PATH/PATHEXT because that is how
// Windows finds `opencode` -> `opencode.cmd`; an unresolvable name returns false so spawn reports its
// own ENOENT instead of a shell swallowing it.
const WINDOWS_SHELL_EXTENSIONS = new Set(['.cmd', '.bat'])

function resolveWindowsExecutable(executable, options = {}) {
  const env = options.env ?? process.env
  const exists = options.exists ?? ((candidate) => { try { return statSync(candidate).isFile() } catch { return false } })
  const pathExt = String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
  if (hasWindowsPath(executable)) {
    for (const extension of pathExt) {
      const candidate = `${executable}${extension}`
      if (exists(candidate)) return candidate
    }
    return null
  }
  const searchPath = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean)
  return windowsExecutableInDirectories(searchPath, executable, pathExt, exists)
}

const hasWindowsPath = (executable) => String(executable).includes('/') || String(executable).includes('\\')

function windowsExecutableInDirectories(searchPath, executable, pathExt, exists) {
  for (const directory of searchPath) {
    for (const extension of pathExt) {
      const candidate = path.join(directory, `${executable}${extension}`)
      if (exists(candidate)) return candidate
    }
  }
  return null
}

export function spawnNeedsShell(executable, options = {}) {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') return false
  const name = String(executable ?? '')
  if (!name) return false
  const extension = path.extname(name).toLowerCase()
  if (extension) return WINDOWS_SHELL_EXTENSIONS.has(extension)
  const resolved = options.resolve ? options.resolve(name) : resolveWindowsExecutable(name, options)
  return resolved ? WINDOWS_SHELL_EXTENSIONS.has(path.extname(resolved).toLowerCase()) : false
}

export function windowsShimArgumentRefusal(command, options = {}) {
  if (!Array.isArray(command) || !spawnNeedsShell(command[0], options)) return null
  const unsafe = command.slice(1).find((argument) => /[\r\n"%!^&|<>()]/.test(String(argument)))
  return unsafe === undefined ? null : `unsafe Windows shim argument refused because cmd.exe would re-parse it: ${JSON.stringify(String(unsafe))}`
}
