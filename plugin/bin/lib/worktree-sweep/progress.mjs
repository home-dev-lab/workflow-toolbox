// History schedules fresh observations; it never supplies a safety verdict.
import { lstatSync, readFileSync } from '../host/worktree-sweep-io.mjs'
import path from 'node:path'

export function entryIdentity(file) {
  try {
    const stat = lstatSync(file, { bigint: true })
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino === 0n) return null
    return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs].map(String).join(':')
  } catch { return null }
}

export function readProgress(dir) {
  try { return JSON.parse(readFileSync(path.join(dir, 'last.json'), 'utf8')).scanState } catch { return null }
}

const validRow = row => typeof row?.name === 'string' && typeof row.identity === 'string'
  && Number.isSafeInteger(row.attemptedAt) && row.attemptedAt >= 0

// Damaged history must not stop a run: a bad row is ignored, the others still count.
function historyRows(state, source) {
  return state?.version === 1 && state.source === source && Array.isArray(state.entries) ? state.entries.filter(validRow) : []
}

export function retainedObservations(boundary, state) {
  return new Map(historyRows(state, boundary.source).filter(row => boundary.names.includes(row.name)
    && row.identity === entryIdentity(path.join(boundary.source, row.name))).map(row => [row.name, row]))
}

export function scheduledNames(boundary, state) {
  const previous = new Map(historyRows(state, boundary.source).map(row => [row.name, row]))
  const age = name => {
    const row = previous.get(name)
    return row?.identity === entryIdentity(path.join(boundary.source, name)) ? row.attemptedAt : -1
  }
  return boundary.names.map(name => ({ name, age: age(name) }))
    .sort((a, b) => a.age - b.age || a.name.localeCompare(b.name)).map(row => row.name)
}

// An unfinished scan counts as an attempt, so one large entry cannot take every run's budget.
export function attemptObservation(file, before, entry, now) {
  const identity = entryIdentity(file)
  if (!identity || entry.reason === 'scan-deadline') return null
  if (identity !== before && !entry.scanIncomplete) return null
  return { name: entry.name, identity, attemptedAt: now }
}
