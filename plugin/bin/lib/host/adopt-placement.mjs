import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

// Refresh publication and discovery share the installer's existing host seam. Keep the
// native filesystem receiver intact, including injected failures used by publication locks.
// `platform` is a seam so the Windows-only rename retry is testable on every host.
export const adoptRefreshHost = { fs, spawnSync, platform: process.platform }

// Git configuration can outlive both a worktree and a Claude config profile.
export function sshSignRetryDirectory() {
  return path.join(os.homedir(), '.workflow-toolbox', 'ssh-sign-retry')
}

const ON_DEMAND_NAME = 'rules-on-demand'

// The engine-owned on-demand roots. Mirrors ruleDirectories() in
// plugins/wt-rules-on-demand/paths.js; swap in the engine's placement API once it exposes one.
const clean = (value) => {
  let text = String(value)
  while (text.endsWith('/') || text.endsWith('\\')) text = text.slice(0, -1)
  return text
}

/** @knipTestSeam Computed file-URL import in adopt-installer.test.ts. */
export function onDemandRoots({ project, config }) {
  return { project: `${clean(project)}/.claude/${ON_DEMAND_NAME}`, user: `${clean(config)}/${ON_DEMAND_NAME}` }
}

// The static roots the engine loads recursively (projectStatic / userStatic in the same file).
function staticRoots({ project, config }) {
  return { project: `${clean(project)}/.claude/rules`, user: `${clean(config)}/rules` }
}

export function placementRoots(scope) {
  return { onDemand: onDemandRoots(scope), static: staticRoots(scope) }
}

/** Resolve `dir` through its nearest existing ancestor: realpath that ancestor, then append the
 *  segments that do not exist yet. A fully missing path resolves to itself. */
function resolveThroughAncestor(dir) {
  let current = path.resolve(dir)
  const missing = []
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...missing)
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return path.resolve(dir)
      missing.unshift(path.basename(current))
      current = parent
    }
  }
}

/** Filesystem identity (device + inode) of an existing directory, or null. A filesystem that
 *  reports inode 0 has no usable identity; it degrades to "no identity", never to a match. */
function directoryIdentity(dir) {
  try {
    const stat = fs.statSync(dir, { bigint: true })
    if (!stat.isDirectory() || stat.ino === 0n) return null
    return { dev: stat.dev, ino: stat.ino }
  } catch {
    return null
  }
}

const namedOnDemand = (dir) => path.basename(dir).toLowerCase() === ON_DEMAND_NAME

const sameIdentity = (a, b) => a !== null && b !== null && a.dev === b.dev && a.ino === b.ino

/** True when the resolved directory is, or lies under, a static root (by identity). Its real
 *  storage is then a static tree: the static loader reads it, and the engine does not serve an
 *  on-demand copy that is also loaded statically. */
function insideStaticTree(resolved, statics) {
  const identities = Object.values(statics).map(directoryIdentity).filter(Boolean)
  if (!identities.length) return false
  for (let current = resolved; ; current = path.dirname(current)) {
    const identity = directoryIdentity(current)
    if (identities.some((root) => sameIdentity(root, identity))) return true
    if (path.dirname(current) === current) return false
  }
}

/** True when `dir` is on-demand storage. A directory whose real storage is inside a static root
 *  never is. Otherwise: its own final name or its resolved final name is `rules-on-demand`
 *  (case-insensitively, every platform), or it is the same directory as an existing on-demand
 *  root by filesystem identity, never by path text. `roots` comes from placementRoots(). */
export function isOnDemandDir(dir, roots = {}) {
  const resolved = resolveThroughAncestor(dir)
  if (insideStaticTree(resolved, roots.static ?? {})) return false
  if (namedOnDemand(path.resolve(dir)) || namedOnDemand(resolved)) return true
  const identity = directoryIdentity(resolved)
  if (!identity) return false
  return Object.values(roots.onDemand ?? {}).some((root) => sameIdentity(directoryIdentity(root), identity))
}

export function readRuleText(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

/** `dir` through its real path; a directory not created yet resolves through its parent (one level only). */
export function realDirOrParent(dir) {
  const resolved = path.resolve(dir)
  for (const [base, rest] of [[resolved, ''], [path.dirname(resolved), path.basename(resolved)]]) {
    try {
      return path.join(fs.realpathSync(base), rest)
    } catch {
      // Try the parent next; neither existing leaves the path as given.
    }
  }
  return resolved
}

/** The UTF-8 text of `file` when it is a regular file; throws `not a regular file` otherwise. */
export function readRegularFileText(file) {
  if (!fs.statSync(file).isFile()) throw new Error('not a regular file')
  return fs.readFileSync(file, 'utf8')
}

/** The first path in `paths` that exists, or null. */
export function firstExistingPath(paths) {
  return paths.find((candidate) => fs.existsSync(candidate)) ?? null
}

/** Where the rules-on-demand engine's `hooks/runtime-rule.js` may live, in order: an explicit
 *  WT_RULES_ON_DEMAND_ROOT (the only candidate when set, never falling through), the engine beside this
 *  plugin (a repository or marketplace checkout), the registry's installPath, then the marketplace clone of
 *  the marketplace workflow-toolbox was installed from. */
export function onDemandEngineFiles({ pluginRoot, configDir, env = process.env }) {
  const file = (root) => path.join(root, 'hooks', 'runtime-rule.js')
  if (env.WT_RULES_ON_DEMAND_ROOT) return [file(path.resolve(env.WT_RULES_ON_DEMAND_ROOT))]
  const candidates = [file(path.join(pluginRoot, '..', 'plugins', 'wt-rules-on-demand'))]
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), 'utf8'))
    const plugins = parsed?.plugins && typeof parsed.plugins === 'object' ? parsed.plugins : parsed
    const installPath = (name) => {
      const entry = plugins[name]
      return (Array.isArray(entry) ? entry[0] : entry)?.installPath
    }
    const engineKey = Object.keys(plugins).find((name) => name.startsWith('wt-rules-on-demand@'))
    if (engineKey && typeof installPath(engineKey) === 'string') candidates.push(file(installPath(engineKey)))
    const toolboxKey = Object.keys(plugins).find((name) => name.startsWith('workflow-toolbox@'))
    if (toolboxKey) {
      candidates.push(file(path.join(configDir, 'plugins', 'marketplaces', toolboxKey.slice(toolboxKey.indexOf('@') + 1), 'plugins', 'wt-rules-on-demand')))
    }
  } catch {
    // No readable registry: the earlier candidates stand alone.
  }
  return candidates
}

// Windows refuses to rename over a target while any other handle is open on it (a concurrent
// reader, an indexer, an antivirus scan) and reports EPERM, EACCES or EBUSY; POSIX replaces it,
// so on POSIX those codes mean a lasting condition (permissions) and are never retried.
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
/** @knipTestSeam Imported by adopt-transient-rename.test.ts and adopt-installer.test.ts to pin the bound. */
export const TRANSIENT_RENAME_ATTEMPTS = 10
const TRANSIENT_RENAME_PAUSE_MS = 25

function pauseSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function transientRetryOptions(options) {
  const merged = { rename: fs.renameSync, pause: pauseSync, attempts: TRANSIENT_RENAME_ATTEMPTS, pauseMs: TRANSIENT_RENAME_PAUSE_MS,
    beforeRetry: () => undefined, platform: adoptRefreshHost.platform, ...options }
  return merged.platform === 'win32' ? merged : { ...merged, attempts: 1 }
}

/**
 * Rename `from` to `to`, retrying a transient refusal with a linear back-off — on Windows only
 * (`options.platform`, default `adoptRefreshHost.platform`); elsewhere the first refusal is rethrown. After each pause,
 * and before the next attempt, `beforeRetry(error)` returns `undefined` to retry or any other
 * value to stop without renaming: the target may have changed while the rename waited. Returns
 * `{ renamed: true }` or `{ renamed: false, value }`; rethrows a non-transient error at once,
 * and the last transient one when the attempts are spent.
 */
export function renameRetryingTransient(from, to, options = {}) {
  const { rename, pause, attempts, pauseMs, beforeRetry } = transientRetryOptions(options)
  for (let attempt = 1; ; attempt += 1) {
    try {
      rename(from, to)
      return { renamed: true }
    } catch (error) {
      if (!TRANSIENT_RENAME_CODES.has(error?.code) || attempt >= attempts) throw error
      pause(pauseMs * attempt)
      const value = beforeRetry(error)
      if (value !== undefined) return { renamed: false, value }
    }
  }
}

const PILOT_SUITE_FILES = ['pilot.md', 'pilot-watchdog.md', 'pilot-orchestrator.md', 'pilot-orchestrator-watchdog.md']

/** The `.claude/agents` directories Claude Code reads for a session started in `cwd`, closest first:
 *  `cwd` with its links resolved, then each parent up to the repository root. Outside a repository, up to
 *  the home folder, which is not read. Measured on disposable sessions (Claude Code, 2026-12-24). */
function projectAgentDirs(cwd, home) {
  const dirs = []
  const stop = realDir(home)
  for (let current = realDir(cwd); current !== stop; current = path.dirname(current)) {
    dirs.push(path.join(current, '.claude', 'agents'))
    if (fs.existsSync(path.join(current, '.git')) || path.dirname(current) === current) break
  }
  return dirs
}

function realDir(dir) {
  try {
    return fs.realpathSync(dir)
  } catch {
    return path.resolve(dir)
  }
}

function agentCopy(file) {
  try {
    const text = readRegularFileText(file)
    const version = /installed from workflow-toolbox v(\d+\.\d+\.\d+)/.exec(text)?.[1]
    return { file, real: fs.realpathSync(file), text, label: version ? `v${version}` : 'no version line' }
  } catch {
    return null
  }
}

/** The pilot-suite copies of a project that Claude Code starts INSTEAD of the profile's copy of the
 *  same name, when the two differ. Matches by file name only: a copy renamed or kept in a subfolder of
 *  `.claude/agents` also hides the profile's one and is not reported. */
export function hiddenAgentCopies({ cwd, configDir, home = os.homedir() }) {
  const dirs = projectAgentDirs(cwd, home)
  return PILOT_SUITE_FILES.flatMap((name) => {
    const common = agentCopy(path.join(configDir, 'agents', name))
    const used = common && dirs.map((dir) => agentCopy(path.join(dir, name))).find(Boolean)
    if (!used || used.real === common.real || used.text === common.text) return []
    return [`${used.file} (${used.label}) hides ${common.file} (${common.label})`]
  })
}

/** One message for the session, or null when this project hides nothing. */
export function hiddenAgentCopiesMessage(scope) {
  const hidden = hiddenAgentCopies(scope)
  if (!hidden.length) return null
  return `Agents started in this project come from its OWN copies, not from the profile's: ${hidden.join('; ')}. ` +
    'To use the profile\'s, move the project copies to a backup folder outside `.claude/agents`, then check again: a parent folder can hold another copy. To keep them, change nothing.'
}
