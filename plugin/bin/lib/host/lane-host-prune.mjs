import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync } from 'node:fs'
import path from 'node:path'
import { laneHostStateRoot, laneWritablePath, sandboxed } from './lane-host-dir.mjs'
import { probePruneIdentity } from './lane-host-prune-identity.mjs'
import { hostWorktreeStatus, parseWorktreeMarker } from './lane-host-prune-worktree.mjs'

export { probePruneIdentity }

const HOST_PRUNE_AGE_MS = 24 * 60 * 60 * 1000
const CLASSES = ['removable', 'live', 'worktree present', 'unknown identity', 'too recent', 'unreadable', 'unsupervised']
const MAX_STATE_FILE_BYTES = 64 * 1024 * 1024
const SLOT_ENTRY = /^(?:current|\d+-\d+|\d+-\d+\.decision)\.json$/
const HOST_NAME = /^[0-9a-f]{32}$/
const SLOT_NAME = /^supervision(?:-|$)/

function privateDirectory(dir) {
  const info = lstatSync(dir)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('not a plain directory')
  if (process.platform !== 'win32' && (info.uid !== process.getuid() || (info.mode & 0o022))) throw new Error('directory is not privately owned')
}

// Opened without following links, then compared with the walk's lstat: a file swapped for a link or
// another file between the two is refused, and a file past the bound is never loaded.
export function readPinnedFile(file, info) {
  if (info.size > MAX_STATE_FILE_BYTES) throw new Error('state file too large')
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size > MAX_STATE_FILE_BYTES) throw new Error('state file changed while reading')
    return readFileSync(fd)
  } finally { closeSync(fd) }
}

function snapshotTree(dir, files = new Map()) {
  const info = lstatSync(dir)
  if (info.isSymbolicLink() || !(info.mode & 0o444)) throw new Error('unreadable or redirected state')
  if (!info.isDirectory() && !info.isFile()) throw new Error('non-regular state')
  files.set(dir, { info, bytes: info.isFile() ? readPinnedFile(dir, info) : null })
  if (info.isDirectory()) {
    for (const name of readdirSync(dir)) snapshotTree(path.join(dir, name), files)
  }
  return files
}

function workerStatus(record, role, probe) {
  const pid = record[`${role}Pid`]
  const startTime = record[`${role}StartTime`]
  if (role === 'child' && pid == null) return startTime == null ? 'gone' : 'unknown'
  if (!Number.isSafeInteger(pid) || pid <= 1) return 'unknown'
  if (!Number.isSafeInteger(startTime) || startTime <= 0 || record[`${role}StartTimeApproximate`]) return 'unknown'
  try { return probe({ pid, startTime }) } catch { return 'unknown' }
}

function recordStatus(bytes, options) {
  let record
  try { record = JSON.parse(bytes) } catch { return 'unknown identity' }
  if (!record || typeof record !== 'object') return 'unknown identity'
  const statuses = ['worker', 'child'].map((role) => workerStatus(record, role, options.probe))
  if (statuses.includes('live')) return 'live'
  if (statuses.some((status) => status !== 'gone')) return 'unknown identity'
  if (record.exitedAt !== undefined) {
    const settled = Date.parse(record.exitedAt)
    if (!Number.isFinite(settled)) return 'unknown identity'
    if (settled >= options.cutoff) return 'too recent'
  }
  return 'removable'
}

function slotStatus(slot, value, files, options) {
  if (!value.info.isDirectory() || holdsUnexpectedEntry(slot, files)) return 'unknown identity'
  const pointer = files.get(path.join(slot, 'current.json'))
  let runId
  try { runId = JSON.parse(pointer.bytes).runId } catch { return 'unknown identity' }
  if (typeof runId !== 'string' || !/^\d+-\d+$/.test(runId) || !files.get(path.join(slot, `${runId}.json`))?.bytes) return 'unknown identity'
  const records = [...files].filter(([file]) => path.dirname(file) === slot && /^\d+-\d+\.json$/.test(path.basename(file)))
  return combineStatuses(records.map(([, value]) => recordStatus(value.bytes, options)))
}

// A slot holds only the pointer, run records and decision files. A launch lock means a launcher is live
// whatever the age of its files; any other entry is state this classifier does not interpret.
function holdsUnexpectedEntry(slot, files) {
  return [...files.keys()].some((file) => path.dirname(file) === slot && !SLOT_ENTRY.test(path.basename(file)))
}

function combineStatuses(statuses) {
  return ['live', 'worktree present', 'unknown identity', 'too recent'].find((status) => statuses.includes(status)) ?? 'removable'
}

function classifyHost(dir, options) {
  let files
  try { files = snapshotTree(dir) } catch { return { status: 'unreadable' } }
  if ([...files.values()].some(({ info }) => info.mtimeMs >= options.cutoff)) return { status: 'too recent' }
  const slots = [...files].filter(([file]) => path.dirname(file) === dir && SLOT_NAME.test(path.basename(file)))
  if (!slots.length) return { status: 'unsupervised' }
  const statuses = slots.map(([slot, value]) => slotStatus(slot, value, files, options))
  const status = combineStatuses([...statuses, hostWorktreeStatus(dir, files, SLOT_NAME)])
  return { status, fingerprint: fingerprint(files) }
}

function fingerprint(files) {
  return JSON.stringify([...files].map(([file, { info, bytes }]) => [file, info.dev, info.ino, info.mtimeMs, info.ctimeMs, info.size, bytes?.toString('base64')]))
}

function assertOutsideWorktrees(root, worktree) {
  if (laneWritablePath(worktree, root, { scanHostState: false })) throw new Error('lane host state root is inside a lane worktree')
  for (const name of readdirSync(root).filter((name) => HOST_NAME.test(name))) {
    const host = path.join(root, name)
    const info = lstatSync(host)
    if (!info.isDirectory() || info.isSymbolicLink()) continue
    const marker = readHostWorktree(host)
    if (marker === null) continue
    if (laneWritablePath(marker, root, { scanHostState: false })) throw new Error('lane host state root is inside a lane worktree')
  }
}

function readHostWorktree(host) {
  try {
    const file = path.join(host, 'worktree')
    if (!lstatSync(file).isFile()) return null
    return parseWorktreeMarker(readFileSync(file, 'utf8'))
  } catch (error) { if (error?.code === 'ENOENT') return null; throw error }
}

function archiveHost(root, name, classified, options) {
  const dir = path.join(root, name)
  const checked = classifyHost(dir, options)
  if (checked.status !== 'removable') return checked.status
  if (checked.fingerprint !== classified.fingerprint) return 'too recent'
  const archive = path.join(root, '.archive')
  mkdirSync(archive, { mode: 0o700, recursive: true })
  privateDirectory(archive)
  // Never merge with or replace a prior archive. Keep a relaunch's later history instead.
  if (readdirSync(archive).includes(name)) return 'unreadable'
  renameSync(dir, path.join(archive, name))
  return 'removable'
}

function countHost(result, status, name) {
  result.classes[status].count += 1
  result.classes[status].example ??= name
}

export function pruneLaneHosts({ root = laneHostStateRoot(), worktree = process.cwd(), now = Date.now(), ageMs = HOST_PRUNE_AGE_MS, dryRun = false, probe = probePruneIdentity, insideSandbox = sandboxed() } = {}) {
  validatePruneClock(ageMs, now)
  refuseInsideSandbox(dryRun, insideSandbox)
  privateDirectory(root)
  root = realpathSync(root)
  assertOutsideWorktrees(root, worktree)
  const fence = path.join(root, '.prune.lock')
  takePruneLock(fence)
  try { return scanHosts(root, { cutoff: now - ageMs, probe, dryRun }) } finally { rmdirSync(fence) }
}

// Prune-only lock: launches never take it, so a crashed prune cannot block a lane.
function takePruneLock(fence) {
  try { mkdirSync(fence, { mode: 0o700 }) } catch (error) {
    if (error?.code !== 'EEXIST') throw error
    throw new Error(`prune lock exists: ${fence}; another prune is running or a crashed prune left it (remove it by hand)`)
  }
}

// Inside a lane sandbox /proc may show a different process view than the recorded workers ran in.
function refuseInsideSandbox(dryRun, insideSandbox) {
  if (!dryRun && insideSandbox) throw new Error('prune refuses to run inside a lane sandbox: its process view may not match the recorded workers; run it on the host')
}

function validatePruneClock(ageMs, now) {
  if (!Number.isFinite(ageMs) || ageMs < HOST_PRUNE_AGE_MS) throw new Error('prune age must be at least 24 hours')
  if (!Number.isFinite(now)) throw new Error('invalid prune clock')
}

function scanHosts(root, options) {
  const result = { dryRun: options.dryRun, scanned: 0, archived: 0, classes: Object.fromEntries(CLASSES.map((name) => [name, { count: 0, example: null }])) }
  for (const name of readdirSync(root).filter((name) => HOST_NAME.test(name))) {
    result.scanned += 1
    const classified = classifyHost(path.join(root, name), options)
    let status = classified.status
    if (status === 'removable' && !options.dryRun) {
      try { status = archiveHost(root, name, classified, options) } catch { status = 'unreadable' }
      if (status === 'removable') result.archived += 1
    }
    countHost(result, status, name)
  }
  return result
}
