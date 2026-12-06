import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'

export function sourceChanged() {
  return new Error('SNAPSHOT_SOURCE_CHANGED: source identity, type or containment changed')
}

export function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino
}

function inside(root, target) {
  const relative = path.relative(root, target)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

async function checkDirectory(directory, state) {
  state.budget.check()
  const current = await lstat(directory)
  const previous = state.parents.get(directory)
  if (!current.isDirectory() || current.isSymbolicLink()) throw sourceChanged()
  if (previous && !sameIdentity(previous, current)) throw sourceChanged()
  if (!inside(state.source, await realpath(directory))) throw sourceChanged()
  state.parents.set(directory, current)
}

// Recheck every ancestor, including cached destination parents, before and after open.
export async function checkSourceParents(file, state) {
  const parent = path.dirname(file)
  if (!inside(state.source, parent)) throw sourceChanged()
  const relative = path.relative(state.source, parent)
  let directory = state.source
  try {
    await checkDirectory(directory, state)
    for (const part of relative.split(path.sep).filter(Boolean)) {
      directory = path.join(directory, part)
      await checkDirectory(directory, state)
    }
  } catch {
    state.budget.check()
    throw sourceChanged()
  }
}

export async function checkOpenedSource(input, expected, source, state) {
  const opened = await input.stat()
  if (!opened.isFile() || !sameIdentity(expected, opened)) throw sourceChanged()
  await checkSourceParents(source, state)
  // Linux can resolve the actual open descriptor, even if an ancestor was swapped back.
  if (process.platform === 'linux') {
    let resolved
    try { resolved = await realpath(`/proc/self/fd/${input.fd}`) } catch { throw sourceChanged() }
    if (!inside(state.source, resolved)) throw sourceChanged()
  }
}
