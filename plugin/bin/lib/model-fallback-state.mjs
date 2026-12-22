// The model tracker's mutable state, and its plain-JSON snapshot. A snapshot restored here must
// continue observing exactly as the tracker that took it would have; a malformed one throws, so the
// caller can treat it as absent rather than build a tracker on it.

const ARRAYS = ['runs', 'fallbacks', 'refusals', 'notices']

function freshTrackerState() {
  return { runs: [], fallbacks: [], refusals: [], notices: [], seenMessages: new Set(), seenRefusals: new Set(), lastFromRun: new Map(), position: 0, initialModel: null, lastServedPosition: 0, closed: false }
}

// A message is written as consecutive lines with one id, so only recent ids can come back. Keeping all
// of them made the snapshot grow with the transcript until it was too large to be stored at all.
// Measured on five real agent transcripts (25,863 ids, 21,109 repeated records): no other id ever came
// between two records of one message, a distance of 0 against the 4096 kept here.
export const SNAPSHOT_IDS = 4096
const recentIds = (ids) => [...ids].slice(-SNAPSHOT_IDS)

const UNKNOWN_TIME = 'unknown time'
const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value) ?? 'null')

// How many items from the front of the list fit in `bytes` of JSON.
function fitting(list, bytes) {
  let used = 0
  let count = 0
  while (count < list.length && (used += jsonBytes(list[count]) + 1) <= bytes) count++
  return count
}
const newestFitting = (ids, bytes) => { const newest = recentIds(ids).reverse(); return newest.slice(0, fitting(newest, bytes)).reverse() }

// A reader takes the first fallback to its model that is not later than its run. An earlier event of the
// same transition with a time no later is therefore always taken before this one.
const covers = (earlier, event) => typeof earlier.time === 'string' && typeof event.time === 'string'
  && (earlier.time === UNKNOWN_TIME || (event.time !== UNKNOWN_TIME && earlier.time <= event.time))

// The fallbacks no reader can miss, in order. The last one is kept too: a later record may still complete it.
function neededFallbacks(fallbacks) {
  const first = new Map()
  return fallbacks.filter((event, at) => {
    const key = JSON.stringify([event.from, event.to])
    if (first.has(key) && covers(first.get(key), event)) return at === fallbacks.length - 1
    first.set(key, event)
    return true
  })
}

// Only a run of the last fallback's own model, after it, decides whether the next record describes it again.
function lastFromRun(state) {
  const from = state.fallbacks.at(-1)?.from
  return state.lastFromRun.has(from) ? [[from, state.lastFromRun.get(from)]] : []
}

// The fallbacks when even the needed ones do not fit: the first ones, and the tracker takes no more
// (closed). What is kept is a true beginning of the full list, so a reader can miss one, never see a wrong one.
function boundedFallbacks(state, bytes) {
  const needed = neededFallbacks(state.fallbacks)
  const count = fitting(needed, bytes)
  const closed = state.closed || count < needed.length
  return { fallbacks: needed.slice(0, count), closed, lastFromRun: closed ? [] : lastFromRun(state) }
}

// The snapshot of a targets-only reader in at most `bytes`, whatever the transcript holds: what such a
// reader does not use is left out, the rest gets a fixed share.
function boundedSnapshot(state, bytes) {
  const share = Math.floor(bytes / 8)
  return {
    runs: [], refusals: [], notices: [], ...boundedFallbacks(state, 2 * share),
    seenMessages: newestFitting(state.seenMessages, share), seenRefusals: newestFitting(state.seenRefusals, share),
    position: state.position, initialModel: null, lastServedPosition: state.lastServedPosition,
  }
}

// events bounds the lists a targets-only reader does not use; bytes bounds the whole snapshot for one.
export function snapshotTrackerState(state, { events = Infinity, bytes = Infinity } = {}) {
  const recent = (list) => list.length > events ? list.slice(-events) : list
  const snapshot = {
    runs: recent(state.runs), fallbacks: state.fallbacks, refusals: recent(state.refusals), notices: recent(state.notices),
    seenMessages: recentIds(state.seenMessages), seenRefusals: recentIds(state.seenRefusals), lastFromRun: lastFromRun(state),
    position: state.position, initialModel: state.initialModel, lastServedPosition: state.lastServedPosition, closed: state.closed,
  }
  return bytes === Infinity || jsonBytes(snapshot) <= bytes ? snapshot : boundedSnapshot(state, bytes)
}

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const isCount = (value) => Number.isSafeInteger(value) && value >= 0
const isPair = (value) => Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && isCount(value[1])
// The answer is built from these two event lists: each element must carry the fields it is read by.
const isRun = (run) => isRecord(run) && typeof run.model === 'string' && Number.isSafeInteger(run.calls) && run.calls > 0 && Number.isSafeInteger(run.position)
const isFallback = (event) => isRecord(event) && typeof event.from === 'string' && typeof event.to === 'string' && Number.isSafeInteger(event.position)
const hasEvents = (snapshot) => snapshot.runs.every(isRun) && snapshot.fallbacks.every(isFallback)

const hasCollections = (snapshot) => ARRAYS.every((key) => Array.isArray(snapshot[key]) && snapshot[key].every(isRecord))
  && Array.isArray(snapshot.seenMessages) && Array.isArray(snapshot.seenRefusals)
  && Array.isArray(snapshot.lastFromRun) && snapshot.lastFromRun.every(isPair)
const hasScalars = (snapshot) => isCount(snapshot.position) && isCount(snapshot.lastServedPosition)
  && (snapshot.initialModel === null || typeof snapshot.initialModel === 'string') && typeof snapshot.closed === 'boolean'

function checkShape(snapshot) {
  if (!isRecord(snapshot) || !hasCollections(snapshot) || !hasScalars(snapshot) || !hasEvents(snapshot)) throw new Error('malformed model tracker snapshot')
}

// Deep copy through JSON: the restored tracker never shares an object with the snapshot it came from.
function restoreTrackerState(snapshot) {
  checkShape(snapshot)
  const copy = JSON.parse(JSON.stringify(snapshot))
  return {
    runs: copy.runs, fallbacks: copy.fallbacks, refusals: copy.refusals, notices: copy.notices,
    seenMessages: new Set(copy.seenMessages), seenRefusals: new Set(copy.seenRefusals), lastFromRun: new Map(copy.lastFromRun),
    position: copy.position, initialModel: copy.initialModel, lastServedPosition: copy.lastServedPosition, closed: copy.closed,
  }
}

export const trackerState = (snapshot) => snapshot ? restoreTrackerState(snapshot) : freshTrackerState()
