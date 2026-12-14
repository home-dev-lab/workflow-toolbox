import { lstat, mkdir, open, opendir, readlink, realpath, stat as targetStat, symlink } from 'node:fs/promises'
import { constants } from 'node:fs'
import path from 'node:path'
import { snapshotBudget } from './admission-snapshot-budget.mjs'
import { trackedSnapshotPaths } from './admission-snapshot-git.mjs'
import { checkOpenedSource, checkSourceParents, sourceChanged } from './admission-snapshot-source.mjs'

async function copyFile(source, target, state, expected) {
  const { budget } = state
  await checkSourceParents(source, state)
  let input
  try { input = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)) } catch { throw sourceChanged() }
  try {
    await checkOpenedSource(input, expected, source, state)
    const output = await open(target, 'wx', 0o600)
    try {
      const buffer = Buffer.alloc(64 * 1024)
      for (;;) {
        budget.check()
        const { bytesRead } = await input.read(buffer)
        if (!bytesRead) break
        budget.bytes(bytesRead)
        let offset = 0
        while (offset < bytesRead) {
          budget.check()
          const { bytesWritten } = await output.write(buffer, offset, bytesRead - offset)
          offset += bytesWritten
        }
      }
    } finally { await output.close() }
  } finally { await input.close() }
}

async function copyEntry(source, target, state, recursive) {
  state.budget.check()
  await checkSourceParents(source, state)
  const stat = await lstat(source)
  state.budget.entry()
  if (stat.isFile()) {
    await copyFile(source, target, state, stat)
    state.fileCount += 1
    return
  }
  if (stat.isSymbolicLink()) {
    // Classify before Windows stats the target to choose the symlink type.
    try { await realpath(source) } catch (error) { throw new Error(`unresolved snapshot symlink: ${source}: ${error.code}`, { cause: error }) }
    const link = await readlink(source)
    state.budget.bytes(Buffer.byteLength(link))
    let type
    if (process.platform === 'win32') type = (await targetStat(source)).isDirectory() ? 'dir' : 'file'
    await symlink(link, target, type)
    state.links.push(target)
    return
  }
  if (!stat.isDirectory()) throw new Error(`unsupported snapshot entry (socket, FIFO or device): ${source}`)
  if (!recursive) throw new Error(`SNAPSHOT_GIT_ENTRY: tracked directory or submodule requires a separate review: ${source}`)
  await mkdir(target)
  await walk(source, target, state)
}

async function walk(source, target, state) {
  state.budget.check()
  await checkSourceParents(path.join(source, 'entry'), state)
  const directory = await opendir(source)
  for await (const entry of directory) {
    state.budget.check()
    if (entry.name === '.git') continue
    await copyEntry(path.join(source, entry.name), path.join(target, entry.name), state, true)
  }
}

async function trackedParents(source, target, parts, state) {
  for (const part of parts.slice(0, -1)) {
    state.budget.check()
    source = path.join(source, part); target = path.join(target, part)
    if (state.directories.has(target)) continue
    const stat = await lstat(source)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`SNAPSHOT_GIT_PATH: non-directory tracked parent: ${source}`)
    state.budget.entry()
    await mkdir(target)
    state.directories.add(target)
  }
}

async function copyTracked(source, target, paths, state) {
  for (const parts of paths) {
    state.budget.check()
    const file = path.join(source, ...parts)
    // Only a missing entry itself is a working-tree deletion; copy failures refuse.
    try { await lstat(file) } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    await trackedParents(source, target, parts, state)
    await copyEntry(file, path.join(target, ...parts), state, false)
  }
}

async function validateLinks(root, state) {
  for (const file of state.links) {
    state.budget.check()
    let target
    try { target = await realpath(file) } catch (error) { throw new Error(`unresolved snapshot symlink: ${file}: ${error.code}`, { cause: error }) }
    const relative = path.relative(root, target)
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`symlink escapes snapshot: ${file}`)
  }
}

export async function copyBoundedSnapshot(source, target, options = {}) {
  const budget = snapshotBudget(options)
  const onProgress = options.onProgress ?? (() => {})
  const state = { budget, source, links: [], directories: new Set(), parents: new Map(), fileCount: 0 }
  try {
    await checkSourceParents(path.join(source, 'entry'), state)
    onProgress('SNAPSHOT_START: preparing private input; limits apply to bytes, entries and elapsed time')
    const paths = await trackedSnapshotPaths(source, budget, { ...options, onProgress })
    if (paths === null) await walk(source, target, state)
    else await copyTracked(source, target, paths, state)
    await validateLinks(target, state)
    budget.check()
    onProgress('SNAPSHOT_READY: private input copy complete')
    budget.check()
    return { fileCount: state.fileCount }
  } finally { budget.dispose() }
}
