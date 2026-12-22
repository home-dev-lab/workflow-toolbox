// Incremental analysis of a transcript: the fallback targets of a parent session (cachedTargets) and
// the served models of one agent (cachedTranscript). The cache decides how many bytes are read to
// reach the answer a full scan would give.
//
// A parent can be many gigabytes, and no single hook call can read that. One call therefore scans at
// most maxBytes and stores how far it got; the next call continues there. Until a call reaches the end
// (stats.complete), the answer is that of the transcript's beginning, not the full scan's: a later record
// can add a fallback or change the time of the last one. A caller must not warn from it.
//
// One entry per transcript: the tracker snapshot after every complete line before `offset`, plus the
// file identity (dev, ino), two hashes (the first WINDOW bytes, and the WINDOW bytes before `offset`),
// and the hash of the serialized snapshot. A call validates the entry against the current file, scans only [offset, size), and
// writes a whole new entry atomically. Anything that does not validate is a miss: a full scan from 0.
//
// Two calls that save at the same moment can leave the smaller progress of the two: the check for a newer
// entry and the replacement are two steps. Each entry is a whole snapshot with its own offset, so this
// costs a repeated read, never a skipped line or another answer.
//
// Residual, by design: an in-place rewrite that keeps the inode and the size (or grows the file) and
// changes only bytes strictly between the two hash windows is not detected: the cache assumes a transcript is only ever appended to.
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { RECORD_NEEDLE, TARGET_NEEDLE, analyseTranscript, createModelTracker, mayHoldReadRecord, observeLine } from './model-fallback-core.mjs'
import { WINDOW, scanRange } from './model-fallback-scan.mjs'
import { cacheFiles, defaultCacheBase, readModuleSources, transcriptIo } from './host/model-fallback-cache-files.mjs'
import { pluginName, resolvePluginDataDir } from './plugin-data-dir.mjs'

const MAX_ENTRY_BYTES = 4 * 1024 * 1024
// What an entry holds beside its snapshot: hashes, numbers and a path.
const IDENTITY_BYTES = 64 * 1024
const PRUNE_AGE_MS = 14 * 24 * 60 * 60 * 1000
const EMPTY = Buffer.alloc(0)
// Most bytes one hook call scans, and the least its parent scan keeps when the agent used most of it.
export const CALL_BYTES = 128 * 1024 * 1024
export const MIN_PARENT_BYTES = 16 * 1024 * 1024
// A smaller agent transcript is rescanned whole: cheaper than one more entry file per agent.
export const MIN_CACHED_AGENT_BYTES = 8 * 1024 * 1024
// The hook reads only the fallbacks of a parent, so its snapshot is made to fit whatever it holds. Every
// run of an agent is part of its answer: an agent snapshot that does not fit is not stored.
const TARGETS = { suffix: '', needle: TARGET_NEEDLE, targetsOnly: true, limits: { events: 4096, bytes: MAX_ENTRY_BYTES - IDENTITY_BYTES }, minBytes: 0 }
const RECORDS = { suffix: '\0records', needle: RECORD_NEEDLE, targetsOnly: false, limits: {}, minBytes: MIN_CACHED_AGENT_BYTES }
// Sibling module names, resolved against this module's URL.
const LOGIC = ['model-fallback-core.mjs', 'model-fallback-state.mjs', 'model-fallback-scan.mjs', 'model-fallback-cache.mjs']

export const LOGIC_MODULES = LOGIC.map((name) => new URL(name, import.meta.url))

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
// Each module's bytes are hashed separately, so no module can be dropped or merged unnoticed.
export const versionOf = (sources) => sha256(sources.map((bytes) => sha256(bytes)).join('\n'))
let logicVersion = null
// An entry is only as valid as the code that wrote it: its version is the hash of the modules that
// decide what a snapshot means, read once per process.
export function entryVersion() {
  logicVersion ??= versionOf(readModuleSources(LOGIC_MODULES))
  return logicVersion
}

export function cacheDirectory(env = process.env) {
  if (env.WT_MODEL_FALLBACK_CACHE_DIR) return env.WT_MODEL_FALLBACK_CACHE_DIR
  return join(resolvePluginDataDir({ env, fallback: defaultCacheBase(env), pluginName: pluginName() }).dir, 'fallback-cache')
}

export const entryPathFor = (dir, file, suffix = '') => join(dir, `${sha256(resolve(file) + suffix)}.json`)

function readExact(io, fd, position, length) {
  const buffer = Buffer.alloc(length)
  let filled = 0
  while (filled < length) {
    const count = io.read(fd, buffer, filled, length - filled, position + filled)
    if (count <= 0) throw new Error('short read')
    filled += count
  }
  return buffer
}

const sameFile = (entry, file, stat) => entry.path === resolve(file) && entry.dev === stat.dev && entry.ino === stat.ino
const offsetFits = (entry, stat) => Number.isSafeInteger(entry.offset) && entry.offset > 0 && entry.offset <= stat.size
const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
// The snapshot text was written as JSON.stringify output, so parsing and re-serializing it gives the
// same bytes; any edit to it since, even one that keeps a valid shape, changes the hash.
const snapshotIntact = (entry) => typeof entry.snapshotHash === 'string' && sha256(JSON.stringify(entry.snapshot)) === entry.snapshotHash
// A missing or non-object snapshot is a miss: never a fresh tracker resumed at the stored offset.
const entryApplies = (entry, file, stat, version) => isRecord(entry) && isRecord(entry.snapshot) && entry.version === version
  && snapshotIntact(entry) && sameFile(entry, file, stat) && offsetFits(entry, stat)
// The offset must sit just after a newline; the window ending there is already in memory.
const endsLine = (recent) => recent[recent.length - 1] === 10

function miss(context, dir) {
  try { context.files.prune(dir, PRUNE_AGE_MS, context.now()) } catch { /* pruning is housekeeping */ }
  return { hit: false, offset: 0, head: EMPTY, recent: EMPTY, headHash: null, tracker: createModelTracker(context.requested, context.env) }
}

// The stored entry when it was written for this file by this code, else null.
function storedEntry(file, stat, context) {
  try {
    // An entry file larger than any entry this code writes is not read, let alone parsed.
    const entry = JSON.parse(context.files.read(context.entryPath, MAX_ENTRY_BYTES))
    return entryApplies(entry, file, stat, context.version) ? entry : null
  } catch { return null }
}

// The same, when the file still holds the bytes the entry was written from.
function validEntry(entry, fd, context) {
  if (!entry) return null
  try {
    const head = readExact(context.io, fd, 0, Math.min(WINDOW, entry.offset))
    const recent = readExact(context.io, fd, Math.max(0, entry.offset - WINDOW), Math.min(WINDOW, entry.offset))
    if (sha256(head) !== entry.headHash || sha256(recent) !== entry.tailHash || !endsLine(recent)) return null
    return { hit: true, offset: entry.offset, head, recent, headHash: entry.headHash, tracker: createModelTracker(context.requested, context.env, entry.snapshot) }
  } catch { return null }
}

const loadEntry = (file, fd, stat, context) => validEntry(storedEntry(file, stat, context), fd, context) ?? miss(context, context.dir)

// Hashes come only from bytes this call already read: the validation windows and the scanned range.
function headHash(prior, scan) {
  if (prior.offset >= WINDOW) return prior.headHash
  return sha256(Buffer.concat([prior.head, scan.head]).subarray(0, Math.min(WINDOW, scan.committedEnd)))
}

// Calls that started together scan the same slice: the one that ends last must not take back progress.
// The size is read again, because the other call may have stored lines added since this one measured it.
function overtaken(file, fd, scan, context) {
  const entry = storedEntry(file, context.io.fstat(fd), context)
  return entry !== null && entry.offset > scan.committedEnd && validEntry(entry, fd, context) !== null
}

function saveEntry(file, stat, prior, scan, committed, context) {
  const identity = { version: context.version, path: resolve(file), dev: stat.dev, ino: stat.ino, offset: scan.committedEnd, headHash: headHash(prior, scan), tailHash: sha256(scan.window), snapshotHash: sha256(committed) }
  const text = `${JSON.stringify(identity).slice(0, -1)},"snapshot":${committed}}`
  // An entry that does not fit leaves the previous one in place: the next call continues from that.
  if (Buffer.byteLength(text) > MAX_ENTRY_BYTES) return false
  try {
    context.files.writeAtomic(context.entryPath, text)
    return true
  } catch { return false }
}

function scanFrom(fd, prior, stat, context) {
  return scanRange({ io: context.io, fd, needle: context.mode.needle, accept: mayHoldReadRecord, start: prior.offset, end: stat.size, softEnd: prior.offset + context.maxBytes, chunkSize: context.chunkSize, onLine: observeLine(prior.tracker), recent: prior.recent })
}

function analyseOpen(file, fd, context) {
  const stat = context.io.fstat(fd)
  if (stat.size < context.mode.minBytes) return plainScan(file, context, { hit: false, start: 0, end: stat.size })
  const prior = loadEntry(file, fd, stat, context)
  let scan
  try { scan = scanFrom(fd, prior, stat, context) } catch {
    // A transcript read failure: the plain full scan answers (unknown only if it fails too); no entry.
    return plainScan(file, context, { hit: prior.hit, start: prior.offset, readError: true })
  }
  // The file ended before the size this call measured (truncated meanwhile): nothing cached is trusted.
  if (scan.ended) return plainScan(file, context, { hit: prior.hit, start: prior.offset, shortRead: true })
  return finish(file, fd, stat, prior, scan, context)
}

function finish(file, fd, stat, prior, scan, context) {
  const complete = scan.end >= stat.size
  const snapshot = prior.tracker.snapshot(context.mode.limits)
  const committed = JSON.stringify(snapshot)
  // The unterminated last line belongs to this call's answer only: the entry was serialized before it is
  // observed. A line cut by the byte bound is not a last line: the next call reads it whole.
  if (complete && scan.tail !== null) observeLine(prior.tracker)(scan.tail)
  const moved = scan.committedEnd !== prior.offset && !overtaken(file, fd, scan, context)
  const written = moved && saveEntry(file, stat, prior, scan, committed, context)
  const stats = { hit: prior.hit, start: prior.offset, end: scan.end, committedEnd: scan.committedEnd, complete, written, kept: !moved || written, closed: snapshot.closed }
  return { result: prior.tracker.result(), stats }
}

// The answer without the cache, under the same byte bound; it keeps no progress. complete stays false when a read fails.
function plainScan(file, { mode, requested, env, io, chunkSize, maxBytes }, stats) {
  let complete = false
  const result = analyseTranscript(file, { targetsOnly: mode.targetsOnly, requested, env, io, chunkSize, maxBytes, onEnd: (ended) => { complete = ended } })
  return { result, stats: { ...stats, complete, written: false } }
}

function analyseWithEntry(file, context) {
  let fd
  try { fd = context.io.open(file) } catch { return plainScan(file, context, { hit: false, openError: true }) }
  try { return analyseOpen(file, fd, context) } catch {
    return plainScan(file, context, { hit: false, fallback: true })
  } finally { context.io.close(fd) }
}

function scanOptions(mode, options) {
  const { requested = null, env = process.env, io = transcriptIo, chunkSize, maxBytes = Infinity } = options
  return { mode, requested, env, io, chunkSize, maxBytes }
}

function createContext(file, scan, options) {
  const dir = options.stateDir ?? cacheDirectory(scan.env)
  const { version = entryVersion(), files = cacheFiles, now = Date.now } = options
  return { ...scan, dir, entryPath: entryPathFor(dir, file, scan.mode.suffix), version, files, now }
}

function cached(file, mode, options) {
  const scan = scanOptions(mode, options)
  let outcome
  try { outcome = analyseWithEntry(file, createContext(file, scan, options)) } catch {
    outcome = plainScan(file, scan, { hit: false, fallback: true })
  }
  try { options.onStats?.({ ...outcome.stats, fallbacks: outcome.result.fallbacks.length }) } catch { /* a reporting callback never changes the answer */ }
  return outcome.result
}

/**
 * The fallbacks analyseTranscript(file, { targetsOnly: true, env }) finds, reading only what changed
 * since the last call when a valid entry exists, and at most about maxBytes. Any cache-layer failure
 * falls back to that plain scan, under the same bound.
 * options: stateDir, env, io (transcript reads), files (entry files), version, now, chunkSize, maxBytes, onStats.
 */
export const cachedTargets = (file, options = {}) => cached(file, TARGETS, { maxBytes: CALL_BYTES, ...options })

/** Same result as analyseTranscript(file, { requested, env }); an agent that stops again costs only its new lines. */
export const cachedTranscript = (file, options = {}) => cached(file, RECORDS, options)
