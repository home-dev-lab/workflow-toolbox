// What one hook call says: the warnings of the agent it is about, those of the agents that were waiting
// for the parent transcript, and a note when the parent's progress could not be kept.
//
// A warning that needs the parent is given only by a call that read the parent to its end: before that,
// a later record can still change the answer. Until then the agent waits (model-fallback-waiting.mjs).
import { modelWarnings, requestedFromMeta, sessionTargetWarnings } from './model-fallback-core.mjs'
import { CALL_BYTES, MIN_PARENT_BYTES, cacheDirectory, cachedTargets, cachedTranscript } from './model-fallback-cache.mjs'
import { waitingAgents } from './model-fallback-waiting.mjs'

const NOTE = 'NOTE model-fallback:'
const PARENT_NOT_SAVED = `${NOTE} this session's transcript is not yet read to its end and the progress could not be saved, so the next call reads the same part again; warnings about the session's fallback model are not given until it can be saved`
const PARENT_CLOSED = `${NOTE} this session's transcript holds more different model fallbacks than can be kept; a warning about a later one can be missing`
const AGENT_NOT_SAVED = `${NOTE} the progress on this agent's transcript could not be saved; its next stop reads the whole transcript again`
const notWaiting = (name) => `${NOTE} ${name} could not be kept for a later check against the session's fallback model`

// WT_MODEL_FALLBACK_CALL_BYTES: the most bytes one call reads. Anything but a positive whole number is ignored.
function callBytes(env) {
  const value = Number(env.WT_MODEL_FALLBACK_CALL_BYTES)
  return Number.isSafeInteger(value) && value > 0 ? value : CALL_BYTES
}

function readParent(parent, usedBytes, { env, report }) {
  if (!parent) return { fallbacks: [], settled: true, notes: [] }
  const most = callBytes(env)
  let stats = {}
  const maxBytes = Math.max(Math.min(MIN_PARENT_BYTES, most), most - usedBytes)
  const { fallbacks } = cachedTargets(parent, { env, maxBytes, onStats: (value) => { stats = value; report('model-fallback-cache', value) } })
  // A transcript that cannot be opened has nothing to wait for.
  const settled = Boolean(stats.complete || stats.openError)
  return { fallbacks, settled, notes: [...(!settled && !stats.kept ? [PARENT_NOT_SAVED] : []), ...(stats.closed ? [PARENT_CLOSED] : [])] }
}

function settledNotices(result, name, fallbacks, waiting, env) {
  const { agents, forget } = waiting?.take() ?? { agents: [], forget: () => {} }
  const late = agents.flatMap((agent) => sessionTargetWarnings({ ...agent, fallbacks: [], env }, { name: agent.name, fallbacks }))
  return { warnings: [...modelWarnings(result, { name, fallbacks: [...result.fallbacks, ...fallbacks] }), ...late], notes: [], forget }
}

function waitingNotices(kind, result, name, waiting) {
  const kept = waiting.add(kind, { ...result, name })
  return { warnings: modelWarnings(result, { name }), notes: kept ? [] : [notWaiting(name)], forget: () => {} }
}

// lines: what to print, each once (an agent that stops again can also be waiting). forget: to call once printed.
function notices(kind, { result, name, usedBytes = 0, notes = [] }, parent, options) {
  const read = readParent(parent, usedBytes, options)
  const waiting = parent ? waitingAgents(parent, { dir: cacheDirectory(options.env) }) : null
  const { warnings, notes: more, forget } = read.settled
    ? settledNotices(result, name, read.fallbacks, waiting, options.env)
    : waitingNotices(kind, result, name, waiting)
  return { lines: [...new Set([...warnings, ...notes, ...read.notes, ...more])], forget }
}

/** The notices when an agent stops. file: its transcript. options: env, report(label, stats). */
export function stopNotices({ file, name, parent }, options) {
  let stats = {}
  const result = cachedTranscript(file, { requested: requestedFromMeta(file), env: options.env, onStats: (value) => { stats = value; options.report('model-fallback-agent', value) } })
  if (result.unknown) return { lines: [], forget: () => {} }
  const usedBytes = Math.max(0, (stats.end ?? 0) - (stats.start ?? 0))
  return notices('stop', { result, name, usedBytes, notes: stats.kept === false ? [AGENT_NOT_SAVED] : [] }, parent, options)
}

/** The notices when an agent has just started on `model`. */
export function spawnNotices({ name, requested, model, time, parent }, options) {
  const result = { requested, runs: [{ model, calls: 1, time }], fallbacks: [], refusals: [], unknown: false, env: options.env }
  return notices('spawn', { result, name }, parent, options)
}
