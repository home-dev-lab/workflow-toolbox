import { readFileSync, readdirSync, statSync } from 'node:fs'

// File systems stamp times from a coarse clock (a kernel tick, two seconds on FAT), so a change
// made in the same tick as the one already seen can leave every stamp field equal. An entry is
// trusted only once its newest stamp is older than this window when it is read.
const RACY_WINDOW_MS = 2000

const signature = (info) => `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`
const settledInTime = (info, readAt) => readAt - Math.max(info.mtimeMs, info.ctimeMs) > RACY_WINDOW_MS

// Directory timestamps describe names, not writes to existing children. Always stat each
// record, even when its parent's cached listing can be reused.
export function createLaneRecordCache({ readFile = readFileSync, readdir = readdirSync, stat = statSync, now = Date.now } = {}) {
  const directories = new Map(), records = new Map()
  const reusable = (cached, stamp) => cached?.trusted === true && cached.stamp === stamp
  const entries = (directory, options) => {
    const readAt = now(), info = stat(directory), stamp = signature(info)
    let cached = directories.get(directory)
    if (!reusable(cached, stamp)) {
      cached = { stamp, value: readdir(directory, options), trusted: settledInTime(info, readAt) }
      directories.set(directory, cached)
    }
    return cached.value
  }
  // A record older than the cutoff is never opened: it may be unreadable and is not wanted.
  const read = (file, cutoff = -Infinity) => {
    const readAt = now()
    let info
    try { info = stat(file) } catch (error) { records.delete(file); throw error }
    if (info.mtimeMs < cutoff) return null
    const stamp = signature(info)
    let cached = records.get(file)
    if (!reusable(cached, stamp)) {
      cached = { stamp, record: JSON.parse(readFile(file, 'utf8')), modifiedAt: info.mtimeMs, settled: false, trusted: settledInTime(info, readAt) }
      records.set(file, cached)
    }
    return cached
  }
  const retain = (files, dirs) => {
    for (const file of records.keys()) if (!files.has(file)) records.delete(file)
    for (const directory of directories.keys()) if (!dirs.has(directory)) directories.delete(directory)
  }
  return { entries, read, retain }
}
