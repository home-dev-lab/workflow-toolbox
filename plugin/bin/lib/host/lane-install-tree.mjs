import { accessSync, constants, lstatSync, opendirSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'

// Follow dependency containers and links, never package payload trees. Workspace discovery
// prunes at its own bounds; dependency/enumeration exhaustion is an explicit unknown.
const INSTALL_ENTRY_LIMIT = 20_000
const ENUMERATION_ENTRY_LIMIT = 1_000_000
const INSTALL_DEPTH_LIMIT = 64
const WORKSPACE_DIRECTORY_LIMIT = 10_000
const WORKSPACE_DEPTH_LIMIT = 8

function unknown(file, reason) {
  throw Object.assign(new Error(`install-readability-unknown: ${file}: ${reason}`), { file })
}

function entriesAt(file, kind, state) {
  let directory
  try { directory = opendirSync(file) }
  catch (error) {
    if (error.code === 'EACCES' && process.platform !== 'win32') {
      accessSync(file, constants.X_OK)
      if (!(statSync(file).mode & 0o444)) return { entries: [], empty: true }
    }
    unknown(file, `enumeration ${error.code ?? error.message}`)
  }
  try { return followedEntries(directory, file, kind, state) }
  finally { directory.closeSync() }
}

function followedEntries(directory, file, kind, state) {
  const entries = []
  let empty = true
  for (let entry; (entry = directory.readSync()) !== null;) {
    empty = false
    if (++state.enumerated > state.enumerationLimit) unknown(file, `enumeration budget ${state.enumerationLimit} exceeded`)
    const nextKind = dependencyKind(kind, entry)
    if (nextKind) entries.push({ entry, nextKind })
  }
  return { entries, empty }
}

function lstatOf(file, optional) {
  try { return lstatSync(file) }
  catch (error) {
    if (optional && error.code === 'ENOENT') return null
    unknown(file, `resolution ${error.code ?? error.message}`)
  }
}

function realTarget(file, link) {
  try { return realpathSync.native(file) }
  catch (error) {
    if (link && error.code === 'ENOENT') return null
    unknown(file, `resolution ${error.code ?? error.message}`)
  }
}

function describePath(file, candidate, state, optional = false) {
  const link = lstatOf(file, optional)?.isSymbolicLink()
  if (link === undefined) return null
  const target = realTarget(file, link)
  if (target === null) return null
  let info
  try { info = statSync(file, { bigint: true }) }
  catch (error) { unknown(file, `resolution ${error.code ?? error.message}`) }
  const item = { candidate, modules: file, link: file, target, identity: `${info.dev}:${info.ino}`, directory: info.isDirectory() }
  if (!state.paths.has(file)) state.paths.set(file, item)
  return item
}

function dependencyKind(kind, entry) {
  if (entry.name === 'node_modules') return 'modules'
  if (kind === 'workspace') return workspaceKind(entry)
  if (kind === 'modules') return modulesKind(entry)
  return packageKind(kind, entry)
}

function workspaceKind(entry) {
  return entry.isDirectory() && !entry.name.startsWith('.') ? 'workspace' : null
}

function packageKind(kind, entry) {
  if (entry.isSymbolicLink()) return 'package'
  if (kind === 'package') return null
  if (kind === 'store') return 'instance'
  if (entry.name.startsWith('@')) return 'scope'
  if (kind === 'instance') return null
  return 'package'
}

function modulesKind(entry) {
  if (entry.name === '.pnpm') return 'store'
  return entry.name.startsWith('@') && !entry.isSymbolicLink() ? 'scope' : 'package'
}

function admitWorkspace(state, depth) {
  if (state.workspaces >= state.workspaceLimit || depth > state.workspaceDepthLimit) {
    state.discoveryTruncated = true
    return false
  }
  state.workspaces++
  return true
}

function admit(kind, file, state, depth) {
  if (kind === 'workspace') return admitWorkspace(state, depth)
  if (++state.visited > state.limit) unknown(file, `entry budget ${state.limit} exceeded`)
  return true
}

function visitEntry(file, candidate, kind, state, depth, optional = false) {
  const item = describePath(file, candidate, state, optional)
  if (!item?.directory) return
  const key = `${kind}:${item.target}`
  if (state.seen.has(key)) return
  if (depth > state.depthLimit) unknown(file, `depth budget ${state.depthLimit} exceeded`)
  state.seen.add(key)
  const { entries, empty } = entriesAt(file, kind, state)
  visitChildren(file, kind === 'workspace' ? file : candidate, entries, state, depth + 1)
  if (empty) visitKnownContainers(file, candidate, kind, state, depth)
}

function visitChildren(file, candidate, entries, state, depth) {
  for (const { entry, nextKind } of entries) {
    if (admit(nextKind, file, state, depth)) visitEntry(path.join(file, entry.name), candidate, nextKind, state, depth)
  }
}

function visitKnownContainers(file, candidate, kind, state, depth) {
  if (kind === 'modules') visitEntry(path.join(file, '.pnpm'), candidate, 'store', state, depth + 1, true)
  if (kind === 'package' || kind === 'instance') visitEntry(path.join(file, 'node_modules'), candidate, 'modules', state, depth + 1, true)
}

export function inspectInstallTree(candidates, options = {}) {
  const { limit = INSTALL_ENTRY_LIMIT, enumerationLimit = ENUMERATION_ENTRY_LIMIT, depthLimit = INSTALL_DEPTH_LIMIT,
    workspaceLimit = WORKSPACE_DIRECTORY_LIMIT, workspaceDepthLimit = WORKSPACE_DEPTH_LIMIT } = options
  const state = { paths: new Map(), seen: new Set(), visited: 0, limit, enumerated: 0, enumerationLimit,
    depthLimit, workspaces: 0, workspaceLimit, workspaceDepthLimit, discoveryTruncated: false }
  for (const candidate of candidates) visitEntry(candidate, candidate, 'workspace', state, 0, true)
  const paths = [...state.paths.values()].filter(({ modules }) => modules.split(path.sep).includes('node_modules'))
  return { paths, visited: state.visited, discoveryTruncated: state.discoveryTruncated }
}
