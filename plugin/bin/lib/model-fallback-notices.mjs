// What one hook call says about the agent it is called for: the answer of a full read of both transcripts,
// or nothing. A warning that needs the parent is given only by a call that read the parent to its end:
// before that, a later record can still change the answer.
import { analyseTranscript, modelWarnings, requestedFromMeta } from './model-fallback-core.mjs'
import { cachedTargets } from './model-fallback-cache.mjs'

// Claude Code stops the hook after the 15 s of plugin.json, and a stopped hook saves nothing. The rest is
// for the chunk being read when the limit is reached, the save, and the start of Node.
export const TIME_LIMIT_MS = 12_000

// A parent that cannot be read gives no fallback, so only the warnings that need no parent remain.
function sessionFallbacks(parent, { env, expired, report }) {
  let stats = {}
  const { fallbacks } = cachedTargets(parent, { env, expired, onStats: (value) => { stats = value; report(value) } })
  if (stats.timedOut) return { unread: { transcript: 'parent', start: stats.start ?? 0, end: stats.end ?? 0, saved: String(stats.written) } }
  return { fallbacks: stats.complete ? fallbacks : [] }
}

// lines: what to print. unread: null, or which transcript there was no time to finish; then nothing is said.
function notices(result, name, parent, options) {
  const { unread = null, fallbacks = [] } = parent ? sessionFallbacks(parent, options) : {}
  return { lines: unread ? [] : modelWarnings(result, { name, fallbacks: [...result.fallbacks, ...fallbacks] }), unread }
}

/** The notices when an agent stops. file: its transcript. options: env, expired() (the time is up), report(stats). */
export function stopNotices({ file, name, parent }, options) {
  let ended = true
  const result = analyseTranscript(file, { requested: requestedFromMeta(file), env: options.env, expired: options.expired, onEnd: (value) => { ended = value } })
  if (!ended) return { lines: [], unread: { transcript: 'agent' } }
  return result.unknown ? { lines: [], unread: null } : notices(result, name, parent, options)
}

/** The notices when an agent has just started on `model`. */
export function spawnNotices({ name, requested, model, time, parent }, options) {
  return notices({ requested, runs: [{ model, calls: 1, time }], fallbacks: [], refusals: [], unknown: false, env: options.env }, name, parent, options)
}
