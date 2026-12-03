import { lstatSync, readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { resolveLaneReport } from './lane-report.mjs'
import { createLaneRecordCache } from './lane-record-cache.mjs'

function directoryEntries(directory, report) {
  try { return readdirSync(directory, { withFileTypes: true }) } catch (error) {
    report(directory, error)
    return []
  }
}

function validEntry(entry) {
  return entry && typeof entry.runId === 'string' && Number.isFinite(entry.at)
}

function validArchive(value) {
  return value?.version === 1 && Array.isArray(value.entries) && value.entries.every(validEntry)
    && (value.through == null || validEntry(value.through))
}

function load(file, report) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'))
    if (!validArchive(value)) throw new Error('invalid completion notice archive')
    return { entries: new Map(value.entries.map((entry) => [entry.runId, entry])), through: value.through ?? null, baseline: false }
  } catch (error) {
    if (error?.code !== 'ENOENT') report(error)
    return { entries: new Map(), through: null, baseline: true }
  }
}

function recentStat(file, cutoff, report) {
  try {
    const info = statSync(file)
    return info.mtimeMs >= cutoff ? info : null
  } catch (error) { report(file, error); return null }
}

function* recordsInDirectory(dir, cutoff, report, cache, files) {
  for (const entry of cache.entries(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^\d+-\d+\.json$/.test(entry.name)) continue
    const file = path.join(dir, entry.name)
    files.add(file)
    try {
      const cached = cache.read(file, cutoff)
      if (cached) yield { record: cached.record, modifiedAt: cached.modifiedAt }
    } catch (error) {
      if (!(error instanceof SyntaxError)) report(file, error)
      continue
    }
  }
}

function supervisionDirectories(hostDir, cache) {
  return cache.entries(hostDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^supervision(?:-[A-Za-z0-9._-]+)?$/.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => path.join(hostDir, entry.name))
}

function createRecords(options) {
  const cache = createLaneRecordCache(options)
  return function* records(root, cutoff, report) {
    const files = new Set(), dirs = new Set([root])
    let entries
    try { entries = cache.entries(root, { withFileTypes: true }) } catch (error) { report(root, error); return }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[0-9a-f]{32}$/.test(entry.name)) continue
      const hostDir = path.join(root, entry.name); dirs.add(hostDir)
      try {
        for (const dir of supervisionDirectories(hostDir, cache)) {
          dirs.add(dir)
          if (!recentStat(dir, cutoff, report)) continue
          try { yield* recordsInDirectory(dir, cutoff, report, cache, files) } catch (error) { report(dir, error) }
        }
      } catch (error) { report(hostDir, error) }
    }
    cache.retain(files, dirs)
  }
}

function pruneArchives(ownFile, cutoff, report) {
  const directory = path.dirname(ownFile)
  for (const entry of directoryEntries(directory, report)) {
    if (!entry.isFile() || !/^[A-Za-z0-9_-]+\.json$/.test(entry.name)) continue
    const file = path.join(directory, entry.name)
    if (file === ownFile) continue
    try {
      const info = lstatSync(file)
      if (info.isFile() && info.mtimeMs < cutoff) unlinkSync(file)
    } catch (error) { report(file, error) }
  }
}

export function createExitNoticeStore(options = {}) {
  return { load, records: createRecords(options), resolveLaneReport, pruneArchives }
}

export const exitNoticeStore = createExitNoticeStore()
