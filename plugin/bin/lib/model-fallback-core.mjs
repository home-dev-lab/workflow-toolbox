import path from 'node:path'
import { effectiveModel } from './pilot-model-config.mjs'
import { readText, entries } from './host/model-fallback-files.mjs'
import { scanFile } from './model-fallback-scan.mjs'
import { trackerState, snapshotTrackerState } from './model-fallback-state.mjs'

const normalize = (value) => typeof value === 'string' ? value.replace(/\[\d+m\]$/, '') : null
const family = (value) => /claude-(opus|sonnet|haiku|fable)-/i.exec(value ?? '')?.[1] ?? null
const aliases = new Set(['opus', 'sonnet', 'haiku', 'fable'])
const request = (value) => value === 'inherit' ? null : normalize(value)
const same = (requested, served, env) => {
  const resolved = normalize(effectiveModel(request(requested), { env }).effective)
  if (resolved === normalize(served)) return true
  return aliases.has(resolved) && new RegExp(`claude-${resolved}-`, 'i').test(normalize(served) ?? '')
}

function recordRun(state, message, model, time, position) {
  const id = message.id
  if (id && state.seenMessages.has(id)) return
  if (id) state.seenMessages.add(id)
  const last = state.runs.at(-1)
  if (last?.model === model) last.calls += 1
  else state.runs.push({ model, calls: 1, time, position })
  state.lastFromRun.set(model, position)
  state.lastServedPosition = position
}

function recordRefusal(state, record, message, model, time, position) {
  if (message?.stop_reason !== 'refusal') return
  if (message.id && state.seenRefusals.has(message.id)) return
  if (message.id) state.seenRefusals.add(message.id)
  state.refusals.push({ model, time, uuid: record.uuid, position })
}

// Informational safeguard text is the only classifier signal in some SDK streams and
// in transcripts without an assistant refusal. This text key is version-fragile.
function recordNotice(state, record, time, position) {
  if (record.type === 'system' && record.subtype === 'informational' && /safeguards stopped/i.test(record.content ?? '')) {
    state.notices.push({ time, parentUuid: record.parentUuid, position, lastServedPosition: state.lastServedPosition })
  }
}

// Both descriptions of a fallback: the structured system record and the assistant content item.
const fallbackItem = (message) => Array.isArray(message?.content) ? message.content.find((entry) => entry?.type === 'fallback') : undefined
const itemEnds = (item) => [item.from?.model, item.to?.model]

function transition(record, message) {
  const structured = record.type === 'system' && record.subtype === 'model_refusal_fallback'
  const item = fallbackItem(message)
  if (!structured && !item) return null
  const [from, to] = (structured ? [record.originalModel, record.fallbackModel] : itemEnds(item)).map(normalize)
  return from && to ? { structured, item, from, to, source: structured ? 'system' : 'assistant' } : null
}

const describesPrevious = (state, previous, change) => previous?.from === change.from && previous?.to === change.to
  && previous.source !== change.source && (state.lastFromRun.get(change.from) ?? 0) <= previous.position

const fallbackEvent = (record, message, change, time, position) => ({ from: change.from, to: change.to, time,
  category: change.structured ? record.apiRefusalCategory ?? null : null, requestId: record.requestId ?? null, source: change.source, position, messageId: message?.id })

// Adjacent descriptions of one transition can have different requestIds. The
// structured record wins; distinct transitions without ids are not collapsed.
function recordFallback(state, record, message, change, time, position) {
  if (state.closed) return
  const previous = state.fallbacks.at(-1)
  if (describesPrevious(state, previous, change)) {
    if (change.structured) Object.assign(previous, { time, category: record.apiRefusalCategory ?? null, requestId: record.requestId ?? null, source: 'system' })
  } else if (!(change.item && message.id && state.fallbacks.some((event) => event.messageId === message.id))) state.fallbacks.push(fallbackEvent(record, message, change, time, position))
}

function observeRecord(state, record) {
  const position = ++state.position
  const time = record.timestamp ?? 'unknown time'
  if (record.type === 'system' && record.subtype === 'init') state.initialModel = normalize(record.model)
  const message = record.type === 'assistant' ? record.message : null
  const model = normalize(message?.model)
  if (model && model !== '<synthetic>') recordRun(state, message, model, time, position)
  recordRefusal(state, record, message, model, time, position)
  recordNotice(state, record, time, position)
  const change = transition(record, message)
  if (change) recordFallback(state, record, message, change, time, position)
}

function trackerResult(state, requested, env, unreadable) {
  const { runs, fallbacks, refusals, notices } = state
  const stops = [...refusals]
  for (const notice of notices) {
    const linked = stops.findLast((entry) => entry.position < notice.position && entry.position >= notice.lastServedPosition)
    if (linked) linked.notice = true
    else stops.push({ model: null, time: notice.time, notice: true })
  }
  return { requested, initialModel: state.initialModel, runs, fallbacks, refusals: stops, notices, unknown: unreadable || !(runs.length || stops.length || fallbacks.length), env }
}

export function createModelTracker(requested = null, env = process.env, snapshot = null) {
  const state = trackerState(snapshot)
  let unreadable = false
  function observe(record) {
    if (!record || typeof record !== 'object') return
    if (record.parent_tool_use_id != null) return
    observeRecord(state, record)
  }
  // snapshot(): plain JSON of every observation-derived field; taken before result(), which marks
  // refusal entries. A transcript read failure (markUnknown) is deliberately not part of it.
  return {
    observe,
    result: () => trackerResult(state, requested, env, unreadable),
    snapshot: (limits) => snapshotTrackerState(state, limits),
    markUnknown() { unreadable = true },
  }
}

// The one matching rule for targets-only reads: a line can describe a fallback only if it contains this.
export const TARGET_NEEDLE = 'fallback'

// The two record types observeRecord() reads. Any other line changes nothing in the tracker, so it is
// refused on its raw bytes: decoding and parsing are what a large transcript costs.
const TYPE_KEY = Buffer.from('"type"')
// Keyed by the first letter of the value, so most values are ruled out by one byte.
const READ_TYPES = new Map(['"assistant"', '"system"'].map((value) => [value.charCodeAt(1), Buffer.from(value)]))
const COLON = 58
const isSpace = (byte) => byte === 32 || byte === 9 || byte === 13
const afterSpaces = (bytes, at) => { while (isSpace(bytes[at])) at++; return at }

function namesReadType(bytes, afterKey) {
  const colon = afterSpaces(bytes, afterKey)
  if (bytes[colon] !== COLON) return false
  const value = afterSpaces(bytes, colon + 1)
  const type = READ_TYPES.get(bytes[value + 1])
  return type !== undefined && bytes.subarray(value, value + type.length).equals(type)
}

export function mayHoldReadRecord(bytes) {
  for (let at = bytes.indexOf(TYPE_KEY); at >= 0; at = bytes.indexOf(TYPE_KEY, at + TYPE_KEY.length)) if (namesReadType(bytes, at + TYPE_KEY.length)) return true
  return false
}
export const RECORD_NEEDLE = '"type"'

export const observeLine = (tracker) => (line) => {
  try { tracker.observe(JSON.parse(line)) } catch { /* corrupt lines do not mask good observations */ }
}

// onEnd receives whether the transcript was read to its end; it is not called when a read fails.
export function analyseTranscript(file, { requested = null, env = process.env, targetsOnly = false, chunkSize, io, maxBytes, onEnd } = {}) {
  const tracker = createModelTracker(requested, env)
  try {
    const complete = scanFile(file, targetsOnly ? TARGET_NEEDLE : RECORD_NEEDLE, { io, chunkSize, maxBytes, accept: mayHoldReadRecord, onLine: observeLine(tracker) })
    onEnd?.(complete)
  } catch { tracker.markUnknown() }
  return tracker.result()
}

export function requestedFromMeta(transcript) {
  try {
    const basename = path.basename(transcript)
    if (!/^agent-[A-Za-z0-9_-]+\.jsonl$/.test(basename)) return null
    return JSON.parse(readText(path.join(path.dirname(transcript), basename.replace(/\.jsonl$/, '.meta.json')))).model ?? null
  } catch { return null }
}

const UNKNOWN_TIME = 'unknown time'
const notLater = (event, run) => run.time === UNKNOWN_TIME || event.time === UNKNOWN_TIME || run.time >= event.time

// Whether a fallback from this model can explain the request: none was made, or an alias of its family that no setting remaps.
function explains(event, requested, env) {
  if (!requested) return true
  return aliases.has(requested) && family(event.from) === requested && !effectiveModel(requested, { env }).remappedBy
}

// The warning for a run served by a model the session had fallen back to, or null.
function targetWarning(result, run, fallbacks) {
  const requested = request(result.requested)
  const target = fallbacks.find((event) => !result.fallbacks.includes(event) && normalize(event.to) === run.model && notLater(event, run) && explains(event, requested, result.env))
  if (!target) return null
  return requested ? `requested ${requested} served ${run.model} is session fallback target from ${target.from}` : `no model requested; served ${run.model}, the session's fallback target after ${target.time} — verify it was not pinned deliberately`
}

const warningLine = (name, time, text) => `WARN model-fallback: ${name} ${text} at ${time}`

// The warnings of modelWarnings() that depend on the session's own fallbacks, and only those.
export function sessionTargetWarnings(result, { name, fallbacks }) {
  return result.runs.flatMap((run) => { const text = targetWarning(result, run, fallbacks); return text ? [warningLine(name, run.time, text)] : [] })
}

// Each part below gives [time, text] pairs, in the order they are said.
function initialChange({ initialModel, runs, fallbacks }) {
  const first = runs[0]
  return initialModel && first && initialModel !== first.model && !fallbacks.length ? [[first.time, `model changed ${initialModel} -> ${first.model}`]] : []
}

const describesChange = (event, before, after) => event.from === before.model && event.to === after.model && (event.position ?? 0) >= (before.position ?? 0)

// The changes of model between two runs that no fallback record describes.
function unexplainedChanges({ runs, fallbacks, refusals }) {
  const used = new Set()
  const cause = refusals.length ? 'classifier-associated ' : ''
  return runs.slice(1).flatMap((run, i) => {
    const match = fallbacks.find((event) => !used.has(event) && describesChange(event, runs[i], run))
    if (match) used.add(match)
    return match ? [] : [[run.time, `${cause}model changed ${runs[i].model} -> ${run.model}`]]
  })
}

function runNotices(result, run, fallbacks) {
  const requested = request(result.requested)
  const other = requested && !same(requested, run.model, result.env) ? [[run.time, `requested ${requested} served ${run.model}`]] : []
  const target = targetWarning(result, run, fallbacks)
  return target ? [...other, [run.time, target]] : other
}

const fallbackNotice = ({ time, from, to, category }) => [time, `fallback model changed ${from} -> ${to}${category ? ` category=${category}` : ''}`]
const refusalNotice = (stop) => [stop.time, `${stop.notice ? 'classifier notice' : 'refusal'} model=${stop.model ?? 'unknown'}`]

export function modelWarnings(result, { name = 'session', fallbacks = result.fallbacks } = {}) {
  if (result.unknown) return []
  const said = [
    ...initialChange(result), ...unexplainedChanges(result), ...result.runs.flatMap((run) => runNotices(result, run, fallbacks)),
    ...result.fallbacks.map(fallbackNotice), ...result.refusals.map(refusalNotice),
  ]
  return said.map(([time, text]) => warningLine(name, time, text))
}

export function analyseSession(file, { env = process.env } = {}) {
  const parent = analyseTranscript(file, { env })
  const agents = []
  try {
    const directory = path.join(path.dirname(file), path.basename(file, '.jsonl'), 'subagents')
    for (const entry of entries(directory)) {
      if (!/^agent-[A-Za-z0-9_-]+\.jsonl$/.test(entry)) continue
      const transcript = path.join(directory, entry)
      agents.push({ name: entry.slice(0, -6), result: analyseTranscript(transcript, { requested: requestedFromMeta(transcript), env }) })
    }
  } catch { /* sessions without agents are normal */ }
  return { file, parent, agents, fallbacks: parent.fallbacks }
}

export function classifyProviderRefusal(text) {
  return /(?:^|\n)\[codex\] Codex error:[^\n]*flagged for possible cybersecurity risk/i.test(text)
    ? { provider: 'openai', category: 'cyber' } : null
}
