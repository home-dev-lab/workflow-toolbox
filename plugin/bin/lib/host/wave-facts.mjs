import { execFileSync } from 'node:child_process'
import { constants, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

// Git object paths use protocol separators, independent of the host filesystem.
export const GIT_PATH_SEPARATOR = '/'
export const GIT_BACKSLASH = '\\'
export const readWaveExport = (path) => readFileSync(path, 'utf8')

// Inherited GIT_* variables (GIT_DIR, GIT_WORK_TREE, GIT_TRACE*, GIT_CONFIG_*) could point git at another
// repository or make it write files, so the child sees none of them; key case is ignored for Windows.
const INHERITED = Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))
const GIT_ENV = { ...Object.fromEntries(INHERITED), GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }

export function git(repo, args, allowed = [], encoding = 'utf8') {
  try {
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- git is the repository interface being inspected.
    return execFileSync('git', ['-C', repo.path, ...args], { encoding, timeout: 20_000,
      maxBuffer: 8 * 1024 * 1024, env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    if (allowed.includes(error.status) && !error.signal && !error.code) return null
    throw new Error(`${repo.name}: git ${args[0]}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}

function rejectSymlink(path) {
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error(`refusing output symlink: ${path}`)
  } catch (error) { if (error.code !== 'ENOENT') throw error }
}

export function writeOutput(out, path, content) {
  const root = resolve(out)
  const file = resolve(root, path)
  const suffix = relative(root, file)
  if (!suffix || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) throw new Error(`unsafe output path: ${path}`)
  rejectSymlink(root)
  mkdirSync(root, { recursive: true })
  let parent = root
  for (const part of relative(root, dirname(file)).split(sep).filter(Boolean)) {
    parent = resolve(parent, part)
    rejectSymlink(parent)
    mkdirSync(parent, { recursive: true })
  }
  rejectSymlink(file)
  // Unlink first: a hard link at the destination would otherwise be written through to its other name.
  try { unlinkSync(file) } catch (error) { if (error.code !== 'ENOENT') throw error }
  writeFileSync(file, content, { flag: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW })
}
