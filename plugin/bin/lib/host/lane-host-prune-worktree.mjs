import { lstatSync } from 'node:fs'
import path from 'node:path'

const RECORD_NAME = /^\d+-\d+\.json$/

// A marker is the worktree's absolute path followed by exactly one newline. Only that newline is
// removed: a path may end in whitespace, and trimming would name a different directory.
export function parseWorktreeMarker(text) {
  if (!text.endsWith('\n')) return null
  const worktree = text.slice(0, -1)
  return worktree && path.isAbsolute(worktree) ? worktree : null
}

// Present unless lstat says the path, or one of its ancestors, is absent: any other failure is doubt.
function worktreePresent(worktree) {
  try { lstatSync(worktree); return true } catch (error) { return !['ENOENT', 'ENOTDIR'].includes(error?.code) }
}

function recordWorktree(bytes) {
  try {
    const worktree = JSON.parse(bytes)?.worktree
    return typeof worktree === 'string' && path.isAbsolute(worktree) ? worktree : null
  } catch { return null }
}

function markerWorktree(host, files) {
  const marker = files.get(path.join(host, 'worktree'))
  if (!marker) return undefined
  return marker.info.isFile() ? parseWorktreeMarker(marker.bytes.toString('utf8')) : null
}

function isSlotRecord(host, file, slotName) {
  const slot = path.dirname(file)
  return RECORD_NAME.test(path.basename(file)) && path.dirname(slot) === host && slotName.test(path.basename(slot))
}

// Every worktree path the host names (its marker and each supervision record), or null on any doubt.
function namedWorktrees(host, files, slotName) {
  const named = [markerWorktree(host, files)]
  for (const [file, value] of files) if (isSlotRecord(host, file, slotName)) named.push(recordWorktree(value.bytes))
  if (named.includes(null)) return null
  return new Set(named.filter((worktree) => worktree !== undefined).map((worktree) => path.resolve(worktree)))
}

// A host is archivable only when its lane's worktree is gone. Missing or contradictory
// worktree evidence is unknown identity, never a reason to archive.
export function hostWorktreeStatus(host, files, slotName) {
  const named = namedWorktrees(host, files, slotName)
  if (named === null || named.size !== 1) return 'unknown identity'
  return worktreePresent([...named][0]) ? 'worktree present' : 'removable'
}
