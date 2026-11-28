// Find the report a lane run wrote under `<worktree>/.lane/`. Briefs often name their own report
// file (`<card>-lane-report-r2.md`), so `.lane/report.md` is only the first of the names searched.
import { lstatSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'

export const LANE_REPORT_PATTERNS = Object.freeze(['.lane/report.md', '.lane/*report*.md'])
const STANDARD_NAME = 'report.md'
// Case-insensitive for macOS and Windows file systems; dotfiles are not reports.
const REPORT_NAME = /^(?!\.).*report.*\.md$/i
// Coarsest common modification-time resolution (FAT keeps 2 s); keeps a report written in the launch second.
const MTIME_TOLERANCE_MS = 2000
const ABSENT = new Set(['ENOENT', 'ENOTDIR'])

const toMs = (value) => (typeof value === 'number' ? value : Date.parse(value))

/**
 * Epoch ms a lane run started: `launchedAt`, else the launch time carried in a `<pid>-<ms>` runId,
 * which a record that never reached `running` (for example `launch-failed`) still has. NaN if neither.
 */
export function laneRunStartMs(record) {
  const launched = toMs(record?.launchedAt)
  if (Number.isFinite(launched)) return launched
  const match = /^\d+-(\d+)$/.exec(record?.runId ?? '')
  return match ? Number(match[1]) : Number.NaN
}

// An unknown start applies no lower bound, so a written report is never hidden. There is no upper
// bound: a report edited after the run ended is still that run's report.
function startCutoff(startedAt) {
  const start = toMs(startedAt)
  return Number.isFinite(start) ? start - MTIME_TOLERANCE_MS : -Infinity
}

// Entries that are symbolic links are skipped, so a link named like a report is never chosen. `.lane`
// itself is not link-checked, and the chosen file is read later by path.
function candidate(laneDir, entry) {
  if (!entry.isFile() || !REPORT_NAME.test(entry.name)) return null
  const file = path.join(laneDir, entry.name)
  try { return { path: file, name: entry.name, mtimeMs: statSync(file).mtimeMs } } catch (error) {
    if (ABSENT.has(error?.code)) return null
    throw error
  }
}

// Newest first; the standard name wins a tie, then the later round by numeric name order (r10 after r2).
function better(a, b) {
  if (!b) return true
  if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs > b.mtimeMs
  if ((a.name === STANDARD_NAME) !== (b.name === STANDARD_NAME)) return a.name === STANDARD_NAME
  return a.name.localeCompare(b.name, 'en', { numeric: true }) > 0
}

function pick(candidates, cutoff) {
  let standard = null; let fresh = null; let older = null
  for (const item of candidates) {
    if (item.mtimeMs < cutoff) {
      if (better(item, older)) older = item
    } else if (item.name === STANDARD_NAME) {
      standard = item
    } else if (better(item, fresh)) {
      fresh = item
    }
  }
  return { chosen: standard ?? fresh, older }
}

function failure(error) {
  return { status: 'unknown', searched: LANE_REPORT_PATTERNS, error: error?.code ?? String(error) }
}

/**
 * Resolve the report of the lane run that started at `startedAt` (ISO string or epoch ms). Only files
 * modified since that start count: `.lane/report.md` wins, else the newest `.lane/*report*.md`.
 * With none, `older` names the newest report written before the start.
 * @returns {{status: 'present', path: string} | {status: 'none', searched: readonly string[], older: string | null}
 *   | {status: 'unknown', searched: readonly string[], error: string}}
 */
export function resolveLaneReport(worktree, startedAt) {
  const laneDir = path.join(worktree, '.lane')
  let candidates
  try {
    candidates = readdirSync(laneDir, { withFileTypes: true }).map((entry) => candidate(laneDir, entry)).filter(Boolean)
  } catch (error) {
    return ABSENT.has(error?.code) ? { status: 'none', searched: LANE_REPORT_PATTERNS, older: null } : failure(error)
  }
  const { chosen, older } = pick(candidates, startCutoff(startedAt))
  if (chosen) return { status: 'present', path: chosen.path }
  return { status: 'none', searched: LANE_REPORT_PATTERNS, older: older?.path ?? null }
}

// `.lane/report.md` when it is a regular file, whatever its age; null otherwise (links are not followed).
export function standardLaneReport(worktree) {
  const file = path.join(worktree, '.lane', STANDARD_NAME)
  try { return lstatSync(file).isFile() ? file : null } catch { return null }
}
