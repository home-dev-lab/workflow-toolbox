import { hostAdapter } from './adapter.mjs'

// A process that existed when the holder published started before startedAt; clock skew between the
// process table and the holder's own clock stays well under this.
export const WIN32_REUSE_TOLERANCE_MS = 5000
const VERDICT_TTL_MS = 60_000
const verdicts = new Map()

/**
 * Windows only, once the holder is past --stale-s: a signalable PID proves nothing there, so the
 * holder is reclaimed only on positive proof that its PID now names another process, one created
 * after the holder published. No snapshot, no row, or no readable start time is a named unknown:
 * the holder is retained. The verdict is cached per holder for 60 s of the injected clock, so a
 * waiter polling every second reads the process table at most once a minute.
 */
export function windowsPidReused(holder, options, now) {
  const key = `${holder.leaseId ?? holder.startedAt}|${holder.pid}`
  for (const [entry, verdict] of verdicts) if (verdict.expiresAt <= now) verdicts.delete(entry)
  const cached = verdicts.get(key)
  if (cached) return cached.reused
  const reused = snapshotProvesReuse(holder, options)
  verdicts.set(key, { reused, expiresAt: now + VERDICT_TTL_MS })
  return reused
}

function snapshotProvesReuse(holder, options) {
  const published = Date.parse(holder.startedAt)
  if (!Number.isFinite(published)) return false
  const row = readProcessRows(options).find((process) => process?.pid === holder.pid)
  return Number.isFinite(row?.startTime) && row.startTime > published + WIN32_REUSE_TOLERANCE_MS
}

function readProcessRows(options) {
  try {
    const snapshot = (options.hostAdapter ?? hostAdapter).readProcessSnapshot()
    return snapshot?.supported === true && Array.isArray(snapshot.processes) ? snapshot.processes : []
  } catch { return [] }
}
