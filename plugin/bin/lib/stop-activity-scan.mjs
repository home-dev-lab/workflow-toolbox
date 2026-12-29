import { join } from 'node:path'
import { ACTIVITY_SKIP_DIRS, hasActiveLaneLog } from './lane-live-scan.mjs'
import { scanStat } from './host/stop-scan-files.mjs'
import { projectScan } from './stop-scan.mjs'

function modificationTime(path, stat) {
  try { return stat(path).mtimeMs } catch { return 0 }
}

export function stopActivityScan(worktrees, cutoff, file, options = {}) {
  const { stat = scanStat, laneCheck = hasActiveLaneLog } = options
  // Liveness is independent of persisted traversal progress and covers every root each turn.
  const discovered = worktrees.status === 'bounded' ? { ...worktrees, status: 'known' } : worktrees
  if (laneCheck(discovered, cutoff)) return 'recent'
  if (worktrees.status !== 'known') return worktrees.status
  let recent = false
  const roots = [...worktrees.worktrees].sort((a, b) => modificationTime(b, stat) - modificationTime(a, stat))
  const laneDirs = new Set(roots.map((root) => join(root, '.lane')))
  const result = projectScan(file, {
    ...options, roots,
    skip: (name) => ACTIVITY_SKIP_DIRS.has(name),
    visit: (path, entry, parent) => {
      if (entry.name === '.lane' && entry.directory) return
      if (laneDirs.has(parent) && entry.name.endsWith('.log')) return
      if (modificationTime(path, stat) >= cutoff) recent = true
    },
  })
  if (recent) return 'recent'
  return result.complete ? 'idle' : 'bounded'
}
