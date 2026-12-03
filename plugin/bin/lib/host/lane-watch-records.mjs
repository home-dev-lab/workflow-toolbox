import { realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { currentMarker, laneHostDir } from './lane-host-dir.mjs'
import { createLaneRecordCache } from './lane-record-cache.mjs'

const terminal = new Set(['exited', 'abandoned', 'launch-failed'])
const slotName = /^supervision(?:-[A-Za-z0-9._-]+)?$/
const runName = /^\d+-\d+\.json$/
const hostName = /^[0-9a-f]{32}$/
const slotOrder = (a, b) => {
  if (a.name === 'supervision') return -1
  if (b.name === 'supervision') return 1
  return a.name.localeCompare(b.name)
}

const untrusted = (message) => Object.assign(new Error(message), { untrustedLaneState: true })
const within = (candidate, root) => candidate === root || candidate.startsWith(`${root}${path.sep}`)
const realOrResolved = (realpath, file) => { try { return realpath(file) } catch { return path.resolve(file) } }

// Records steer cleanup, so the sweep refuses the state a lane writer would refuse to create,
// and fails as the former writer-side discovery did rather than reading it.
function assertPrivate(directory, stat) {
  const info = stat(directory)
  if (!info.isDirectory() || (process.platform !== 'win32' && (info.uid !== process.getuid() || (info.mode & 0o022) !== 0))) {
    throw untrusted(`lane host state directory is not privately owned: ${directory}`)
  }
}

function markedOwner(root, realRoot, names, marker) {
  for (const name of names) {
    if (!hostName.test(name)) continue
    const other = marker(path.join(root, name, 'worktree'))
    if (other !== null && (within(root, other) || within(realRoot, other))) return other
  }
  return null
}

// The marker scan costs one read per host directory, so it reruns only when the root listing does.
function createRootGuard({ cache, stat, realpath, marker }) {
  let listing = null, owner = null
  return (root, sweep) => {
    if (sweep.root === root) return
    assertPrivate(root, stat)
    sweep.realRoot = realOrResolved(realpath, root)
    const names = cache.entries(root)
    if (names !== listing) { owner = markedOwner(root, sweep.realRoot, names, marker); listing = names }
    if (owner !== null) throw untrusted(`lane host state root is inside a lane worktree: ${owner}`)
    sweep.root = root
  }
}

function assertOutside(worktree, sweep, realpath) {
  const own = realOrResolved(realpath, worktree)
  if (within(sweep.root, own) || within(sweep.realRoot, own)) throw untrusted(`lane host state root is inside a lane worktree: ${own}`)
}

function readSlot(dir, worktree, slot, context) {
  const { cache, files, dirs, out, includeSettled, sources } = context
  dirs.add(dir)
  let currentRunId = null
  try {
    const pointer = path.join(dir, 'current.json'); files.add(pointer)
    currentRunId = cache.read(pointer).record.runId
  } catch {}
  const names = cache.entries(dir).filter((name) => runName.test(name))
  if (currentRunId) names.sort((a, b) => Number(b === `${currentRunId}.json`) - Number(a === `${currentRunId}.json`))
  for (const name of names) try {
    const file = path.join(dir, name); files.add(file)
    const cached = cache.read(file)
    if (cached.settled && !includeSettled) continue
    const record = cached.record && typeof cached.record === 'object' ? { ...cached.record } : cached.record
    Object.defineProperties(record, { __recordWorktree: { value: worktree }, __supervisionSlot: { value: slot } })
    sources.set(record, cached)
    out.push(record)
  } catch {}
}

function readWorktree(worktree, context) {
  const { cache, hostDir, guard, stat, realpath, sweep } = context
  const directory = hostDir(worktree); context.dirs.add(directory)
  const root = path.dirname(directory); context.dirs.add(root)
  guard(root, sweep)
  assertOutside(worktree, sweep, realpath)
  assertPrivate(directory, stat)
  const slots = cache.entries(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && slotName.test(entry.name)).sort(slotOrder)
  for (const entry of slots) try {
    const slot = entry.name === 'supervision' ? null : entry.name.slice('supervision-'.length)
    readSlot(path.join(directory, entry.name), worktree, slot, context)
  } catch {}
}

export function createWatcherRecordReader({ hostDir = laneHostDir, realpath = realpathSync.native, marker = currentMarker, ...io } = {}) {
  const cache = createLaneRecordCache(io), sources = new WeakMap(), stat = io.stat ?? statSync
  const guard = createRootGuard({ cache, stat, realpath, marker })
  const read = (worktrees, { includeSettled = false } = {}) => {
    const context = { cache, sources, includeSettled, hostDir, guard, stat, realpath, sweep: {}, files: new Set(), dirs: new Set(), out: [] }
    try {
      for (const worktree of worktrees) try { readWorktree(worktree, context) } catch (error) {
        if (error?.untrustedLaneState) throw error
      }
    } finally { cache.retain(context.files, context.dirs) }
    return context.out
  }
  const settle = (record, verdict) => {
    const cached = sources.get(record)
    if (cached && terminal.has(record.state) && verdict.child === 'gone') cached.settled = true
  }
  return { read, settle }
}
