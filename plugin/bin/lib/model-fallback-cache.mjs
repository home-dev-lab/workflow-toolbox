// Incremental analysis of a parent transcript: the fallbacks analyseTranscript(file, { targetsOnly: true })
// finds, reading only what was added since the last call.
//
// A parent can be many gigabytes, and no single hook call can read that. A call that runs out of time
// (expired()) saves how far it got, and the next one continues there. stats.complete tells the two apart:
// only a complete read gives the answer of a full scan. A caller must not warn from any other, because a
// later record can add a fallback or change the time of the last one.
//
// One entry: the tracker snapshot after every complete line before `offset`, the file identity (path, dev,
// ino), two hashes (the first WINDOW bytes, and the WINDOW bytes before `offset`), and the hash of the
// serialized snapshot. A call validates it against the current file and scans only [offset, size).
// Anything that does not validate is a miss: a scan from 0.
//
// Several calls can run at once. An entry file is named by its file identity and its offset, is never
// changed, and the reader takes the valid one with the highest offset. So a call that saves an older
// position late adds a file nobody chooses: it cannot replace a newer one, and no lock is needed.
// A file shorter than a saved offset was cut: that entry is removed, or it could be chosen again once the
// file has grown past it with other content.
//
// Residual, by design: an in-place rewrite that keeps the inode and the size (or grows the file) and
// changes only bytes strictly between the two hash windows is not detected: the cache assumes a transcript
// is only ever appended to.
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { TARGET_NEEDLE, analyseTranscript, createModelTracker, mayHoldReadRecord, observeLine } from './model-fallback-core.mjs'
import { WINDOW, scanRange } from './model-fallback-scan.mjs'
import { cacheFiles, defaultCacheBase, readModuleSources, transcriptIo } from './host/model-fallback-cache-files.mjs'
import { pluginName, resolvePluginDataDir } from './plugin-data-dir.mjs'

const MAX_ENTRY_BYTES = 4 * 1024 * 1024
const PRUNE_AGE_MS = 14 * 24 * 60 * 60 * 1000
const EMPTY = Buffer.alloc(0)
// The hook reads only the fallbacks of a parent, so the event lists it does not use are kept short.
const SNAPSHOT_LIMITS = { events: 4096 }
const OFFSET_DIGITS = 16
// How often the entries are listed again when one disappears because a newer one replaced it.
const LOOKUPS = 3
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

const entryPrefix = (file, stat, version) => `${sha256([version, resolve(file), stat.dev, stat.ino].join('\0'))}-`
const entryName = (prefix, offset) => `${prefix}${String(offset).padStart(OFFSET_DIGITS, '0')}.json`

// The entries of one transcript as [name, offset], the highest offset first.
function entryNames({ files, dir }, prefix) {
  return files.names(dir).filter((name) => name.startsWith(prefix) && name.endsWith('.json'))
    .map((name) => [name, Number(name.slice(prefix.length, -'.json'.length))]).sort((a, b) => b[1] - a[1])
}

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

function miss({ files, dir, now, env }) {
  try { files.prune(dir, PRUNE_AGE_MS, now()) } catch { /* pruning is housekeeping */ }
  return { hit: false, offset: 0, head: EMPTY, recent: EMPTY, headHash: null, tracker: createModelTracker(null, env) }
}

// The stored entry when the file still holds the bytes it was written from, else null.
function resume(entry, file, fd, stat, { io, env, version }) {
  if (!entryApplies(entry, file, stat, version)) return null
  const head = readExact(io, fd, 0, Math.min(WINDOW, entry.offset))
  const recent = readExact(io, fd, Math.max(0, entry.offset - WINDOW), Math.min(WINDOW, entry.offset))
  if (sha256(head) !== entry.headHash || sha256(recent) !== entry.tailHash || !endsLine(recent)) return null
  return { hit: true, offset: entry.offset, head, recent, headHash: entry.headHash, tracker: createModelTracker(null, env, entry.snapshot) }
}

// prior: what the entry gives, or null when it cannot be used. gone: another call has removed it.
function tryEntry(name, file, fd, stat, context) {
  try {
    // An entry file larger than any entry this code writes is not read, let alone parsed.
    return { prior: resume(JSON.parse(context.files.read(join(context.dir, name), MAX_ENTRY_BYTES)), file, fd, stat, context) }
  } catch (error) { return { prior: null, gone: error?.code === 'ENOENT' } }
}

function removeEntry(name, { files, dir }) {
  try { files.remove(join(dir, name)) } catch { /* the next lookup tries again */ }
}

// The size is measured after the entries are listed: an append-only file has then reached every listed offset.
// An entry that disappears was replaced by a newer one, so nothing lower is accepted before the entries are
// listed again; only the last lookup takes the best that is left.
function lookUp(file, fd, context, isLast) {
  const names = entryNames(context, entryPrefix(file, context.io.fstat(fd), context.version))
  const stat = context.io.fstat(fd)
  for (const [name, offset] of names) if (offset > stat.size) removeEntry(name, context)
  for (const [name, offset] of names) if (offset <= stat.size) {
    const { prior, gone } = tryEntry(name, file, fd, stat, context)
    if (prior || (gone && !isLast)) return { stat, prior, gone }
  }
  return { stat, prior: null, gone: false }
}

function newestEntry(file, fd, context) {
  try {
    for (let lookup = 1; lookup <= LOOKUPS; lookup++) {
      const found = lookUp(file, fd, context, lookup === LOOKUPS)
      if (found.prior) return found
      if (!found.gone) break
    }
  } catch { /* no directory yet, or one that cannot be listed */ }
  return { stat: context.io.fstat(fd), prior: miss(context) }
}

// Hashes come only from bytes this call already read: the validation windows and the scanned range.
function headHash(prior, scan) {
  if (prior.offset >= WINDOW) return prior.headHash
  return sha256(Buffer.concat([prior.head, scan.head]).subarray(0, Math.min(WINDOW, scan.committedEnd)))
}

// Only entries behind the one just written are removed: a newer one is another call's progress.
function removeOlder(prefix, offset, context) {
  try {
    for (const [name, older] of entryNames(context, prefix)) if (older < offset) context.files.remove(join(context.dir, name))
  } catch { /* left for the next call, or for pruning */ }
}

function saveEntry(file, stat, prior, scan, committed, context) {
  const identity = { version: context.version, path: resolve(file), dev: stat.dev, ino: stat.ino, offset: scan.committedEnd, headHash: headHash(prior, scan), tailHash: sha256(scan.window), snapshotHash: sha256(committed) }
  const text = `${JSON.stringify(identity).slice(0, -1)},"snapshot":${committed}}`
  // An entry that does not fit leaves the previous one in place: the next call continues from that.
  if (Buffer.byteLength(text) > MAX_ENTRY_BYTES) return false
  try {
    const prefix = entryPrefix(file, stat, context.version)
    context.files.writeAtomic(join(context.dir, entryName(prefix, scan.committedEnd)), text)
    removeOlder(prefix, scan.committedEnd, context)
    return true
  } catch { return false }
}

function analyseOpen(file, fd, context) {
  const { stat, prior } = newestEntry(file, fd, context)
  const { io, chunkSize, expired } = context
  let scan
  try {
    scan = scanRange({ io, fd, needle: TARGET_NEEDLE, accept: mayHoldReadRecord, start: prior.offset, end: stat.size, chunkSize, onLine: observeLine(prior.tracker), recent: prior.recent, expired })
  } catch {
    // A transcript read failure: the plain full scan answers (unknown only if it fails too); no entry.
    return plainScan(file, context, { hit: prior.hit, start: prior.offset, readError: true })
  }
  // The file ended before the size this call measured (truncated meanwhile): nothing cached is trusted.
  if (scan.ended) return plainScan(file, context, { hit: prior.hit, start: prior.offset, shortRead: true })
  return finish(file, stat, prior, scan, context)
}

function finish(file, stat, prior, scan, context) {
  const complete = scan.end >= stat.size
  const committed = JSON.stringify(prior.tracker.snapshot(SNAPSHOT_LIMITS))
  // The unterminated last line belongs to this call's answer only: the entry was serialized before it is
  // observed. A line cut because time ran out is not a last line: the next call reads it whole.
  if (complete && scan.tail !== null) observeLine(prior.tracker)(scan.tail)
  const written = scan.committedEnd !== prior.offset && saveEntry(file, stat, prior, scan, committed, context)
  const stats = { hit: prior.hit, start: prior.offset, end: scan.end, committedEnd: scan.committedEnd, complete, timedOut: !complete, written }
  return { result: prior.tracker.result(), stats }
}

// The answer without the cache, under the same time limit; it saves no position. After a read failure both
// complete and timedOut stay false: the transcript was not read, and not for want of time.
function plainScan(file, { env, io, chunkSize, expired }, stats) {
  let ended = null
  const result = analyseTranscript(file, { targetsOnly: true, env, io, chunkSize, expired, onEnd: (value) => { ended = value } })
  return { result, stats: { ...stats, complete: ended === true, timedOut: ended === false, written: false } }
}

function analyseWithEntry(file, context) {
  let fd
  try { fd = context.io.open(file) } catch { return plainScan(file, context, { hit: false, openError: true }) }
  try { return analyseOpen(file, fd, context) } catch {
    return plainScan(file, context, { hit: false, fallback: true })
  } finally { context.io.close(fd) }
}

function analyseCached(file, scan, options) {
  try {
    const { stateDir: dir = cacheDirectory(scan.env), version = entryVersion(), files = cacheFiles, now = Date.now } = options
    return analyseWithEntry(file, { ...scan, dir, version, files, now })
  } catch { return plainScan(file, scan, { hit: false, fallback: true }) }
}

/**
 * The fallbacks analyseTranscript(file, { targetsOnly: true, env }) finds, reading only what changed since
 * the last call when a valid entry exists. Any cache-layer failure falls back to that plain scan.
 * options: stateDir, env, io (transcript reads), files (entry files), version, now, chunkSize, onStats, and
 * expired(): true once the caller's time is up. onStats receives complete (read to the end) and timedOut.
 */
export function cachedTargets(file, options = {}) {
  const { env = process.env, io = transcriptIo, chunkSize, expired, onStats } = options
  const { result, stats } = analyseCached(file, { env, io, chunkSize, expired }, options)
  try { onStats?.({ ...stats, fallbacks: result.fallbacks.length }) } catch { /* a reporting callback never changes the answer */ }
  return result
}
