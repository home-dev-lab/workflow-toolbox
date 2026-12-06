import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { lstat } from 'node:fs/promises'

function gitEnvironment(globalConfig) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))
  return { ...env, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
}

async function gitCommand(repo, args, budget, executable) {
  budget.check()
  let child
  let stdout = Buffer.alloc(0)
  let stderr = ''
  let configRoot
  try {
    // Git for Windows cannot read Node's \\.\nul device as a config file.
    configRoot = mkdtempSync(path.join(tmpdir(), 'wt-snapshot-git-'))
    const globalConfig = path.join(configRoot, 'config')
    writeFileSync(globalConfig, '', { flag: 'wx', mode: 0o600 })
    child = spawn(executable, ['-C', repo, ...args], { env: gitEnvironment(globalConfig), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    return await collectGit(child, budget, {
      stdout(bytes) {
        if (stdout.length + bytes.length > 8 * 1024 * 1024) throw new Error('SNAPSHOT_GIT_LIST_LIMIT: git listing exceeds 8388608 bytes')
        stdout = Buffer.concat([stdout, bytes])
      },
      stderr(bytes) { stderr = (stderr + bytes.toString()).slice(0, 4096) },
      result: (code) => ({ code, stdout, stderr }),
    })
  } catch (error) {
    budget.check()
    throw error
  } finally {
    if (configRoot) rmSync(configRoot, { recursive: true, force: true })
  }
}

async function collectGit(child, budget, output) {
  let abort
  try {
    return await new Promise((resolve, reject) => {
      const fail = (error) => {
        child.kill('SIGKILL')
        // Descendants may inherit these pipes: local failure must not await close.
        child.stdout.destroy(); child.stderr.destroy()
        reject(error)
      }
      abort = () => {
        try { budget.check() } catch (error) { fail(error) }
      }
      child.stdout.on('data', (bytes) => {
        try { output.stdout(bytes) } catch (error) { fail(error) }
      })
      child.stderr.on('data', output.stderr)
      child.once('error', fail)
      child.once('close', (code) => {
        try { budget.check(); resolve(output.result(code)) } catch (error) { fail(error) }
      })
      budget.signal.addEventListener('abort', abort, { once: true })
      if (budget.signal.aborted) abort()
    })
  } finally { budget.signal.removeEventListener('abort', abort) }
}

async function hasGitMarker(repo, budget) {
  for (let directory = repo; ; directory = path.dirname(directory)) {
    budget.check()
    try { await lstat(path.join(directory, '.git')); return true } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('SNAPSHOT_GIT_FAILED: cannot inspect Git worktree marker', { cause: error })
    }
    if (path.dirname(directory) === directory) return false
  }
}

async function discoverWorktree(repo, budget, git, options) {
  const marked = await hasGitMarker(repo, budget)
  let discovered
  try { discovered = await gitCommand(repo, ['rev-parse', '--is-inside-work-tree'], budget, git) } catch (error) {
    budget.check()
    if (error.message.startsWith('SNAPSHOT_')) throw error
    if (error.code !== 'ENOENT') throw new Error('SNAPSHOT_GIT_FAILED: Git discovery failed', { cause: error })
    if (marked) throw new Error('SNAPSHOT_GIT_UNAVAILABLE: Git worktree requires tracked-only selection', { cause: error })
    options.onProgress('SNAPSHOT_FALLBACK: git unavailable; bounded filesystem walk')
    return false
  }
  if (discovered.code === 0 && discovered.stdout.toString().trim() === 'true') return true
  if (marked || (discovered.code !== 0 && !/not a git repository/.test(discovered.stderr))) {
    throw new Error('SNAPSHOT_GIT_FAILED: cannot discover Git worktree')
  }
  options.onProgress('SNAPSHOT_FALLBACK: not a git work tree; bounded filesystem walk')
  return false
}

export async function trackedSnapshotPaths(repo, budget, options) {
  const git = options.git ?? 'git'
  if (!await discoverWorktree(repo, budget, git, options)) return null
  options.onProgress('SNAPSHOT_GIT_TRACKED: listing tracked files only; untracked directories are not walked')
  const result = await gitCommand(repo, ['ls-files', '--cached', '--deduplicate', '--full-name', '-z', '--', '.'], budget, git)
  if (result.code !== 0) throw new Error(`SNAPSHOT_GIT_FAILED: ${result.stderr}`)
  // --full-name is relative to the Git root, so obtain paths relative to --repo instead.
  const prefix = await gitCommand(repo, ['rev-parse', '--show-prefix'], budget, git)
  if (prefix.code !== 0) throw new Error(`SNAPSHOT_GIT_FAILED: ${prefix.stderr}`)
  const base = prefix.stdout.toString().replace(/\r?\n$/, '')
  const names = decodeTrackedPaths(result.stdout)
  return [...new Set(names)].map((name) => normalizeTrackedPath(name, base, names.length))
}

function decodeTrackedPaths(bytes) {
  const text = bytes.toString('utf8')
  if (!Buffer.from(text).equals(bytes)) throw new Error('SNAPSHOT_GIT_PATH: filenames must be valid UTF-8')
  if (!text) return []
  const names = text.split('\0')
  if (names.pop() !== '' || names.some((name) => !name)) throw new Error(`SNAPSHOT_GIT_PATH: invalid tracked path (${names.length} entries)`)
  return names
}

function normalizeTrackedPath(name, prefix, count) {
  const invalid = () => { throw new Error(`SNAPSHOT_GIT_PATH: invalid tracked path (${count} entries)`) }
  if (!name.startsWith(prefix)) invalid()
  if (name.includes('\\') || name.includes('\0')) invalid()
  if (name.split('/').some((part) => !part || part === '..' || part === '.' || part.toLowerCase() === '.git')) invalid()
  const relative = name.slice(prefix.length)
  const parts = relative.split('/')
  if (path.posix.isAbsolute(relative) || path.win32.isAbsolute(relative) || !relative) invalid()
  return parts
}
