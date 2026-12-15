import { quoteRemedyWord } from '../remedy-quote.mjs'
import { laneSandboxReadRemedyAllowed } from './lane-sandbox.mjs'
import { existsSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'

// `~/x` becomes `<home>/x` by concatenation: path.join would fold a `..` that the kernel resolves
// through a symlink, and so check a different file than the one the reviewer would open.
function expandHome(value, home) {
  if (!value.startsWith('~/')) return value
  const base = home.endsWith('/') ? home.slice(0, -1) : home
  return `${base}${value.slice(1)}`
}
// Windows also names drive roots, UNC shares and backslash-separated paths. Keep POSIX
// backslashes literal; only the native Windows path implementation treats them as separators.
const WINDOWS_PATHS = path.sep === '\\'
const START = WINDOWS_PATHS ? /(?:~\/|[a-zA-Z]:[\\/]|\\\\|[\\/])/g : /(?:~\/|\/)/g
const REPO_START = WINDOWS_PATHS
  ? /(?:~\/|[a-zA-Z]:[\\/]|\\\\|\.{1,2}[\\/]|[\\/]|[\w.-]+[\\/]|(?<=[`'"])[\w-]+\.[a-zA-Z][\w.-]*)/g
  : /(?:~\/|\.{1,2}\/|\/|[\w.-]+\/|(?<=[`'"])[\w-]+\.[a-zA-Z][\w.-]*)/g
const NOT_A_START_AFTER = WINDOWS_PATHS ? /[\w:\\/.~]/ : /[\w:/.~]/
// A candidate may end wherever the text could end a filename: end of line, or before any character
// that is not a word character, `-` or `/` (so `/outside/typo.md` never shrinks to `/outside`).
const INSIDE_A_NAME = WINDOWS_PATHS ? /[\w/\\-]/ : /[\w/-]/

// Every spelling a request line could mean from one start, LONGEST first. The host keeps the first
// spelling that exists, so the longest real file wins over its punctuation-stripped prefixes, over a
// shorter existing prefix, and over whatever quoting surrounds it; no grammar of quotes or markup
// decides it.
// Linux limits: a name component is at most 255 bytes and a path at most 4096, so no spelling runs
// past the first over-long component; this bounds the work per start on a long line.
const NAME_MAX = 255
const PATH_MAX = 4096
function longestPossibleEnd(line, start) {
  let component = 0
  for (let end = start; end < line.length && end - start < PATH_MAX; end += 1) {
    component = line[end] === '/' || (WINDOWS_PATHS && line[end] === '\\') ? 0 : component + 1
    if (component > NAME_MAX) return end
  }
  return Math.min(line.length, start + PATH_MAX)
}

function spellingsFrom(line, start, home) {
  const spellings = []
  const limit = longestPossibleEnd(line, start)
  for (let end = limit; end > start + 1; end -= 1) {
    if (end < line.length && INSIDE_A_NAME.test(line[end]) && end !== limit) continue
    const raw = line.slice(start, end)
    if (raw === '~/') continue
    for (const spelling of [raw, raw.replaceAll('\\ ', ' ')]) spellings.push(expandHome(spelling, home))
  }
  return [...new Set(spellings)].filter((value) => value !== '/')
}

export function requestNamedPaths(text, home, repo) {
  const candidates = []
  const starts = repo ? REPO_START : START
  for (const line of text.split(/\r?\n/)) {
    for (const match of line.matchAll(starts)) {
      if (NOT_A_START_AFTER.test(line[match.index - 1] ?? '')) continue
      if (match[0] === '/' && line[match.index - 1] === '~') continue
      const spellings = spellingsFrom(line, match.index, home)
      if (spellings.length) candidates.push(spellings.map((value) => repo && !path.isAbsolute(value) ? `${repo}${path.sep}${value}` : value))
    }
  }
  return [...new Map(candidates.map((entry) => [entry.join('\0'), entry])).values()]
}

// Resolve longest existing spellings against the source before rewriting: an untracked source file
// still exists there, even though the snapshot deliberately omitted it. Relative paths use --repo.
function nativeSnapshotPath(named) {
  // Match native snapshot aliases without folding symlink/.. spelling.
  return WINDOWS_PATHS ? named.replaceAll('/', '\\') : named
}

function requestPathSpellings(named) {
  if (!WINDOWS_PATHS) return [named]
  // Native realpath expands Windows short names to the spelling used by originalRepo.
  // Keep the lexical spelling too: resolving a junction must not hide its omitted path.
  try { return [named, realpathSync.native(named)] } catch { return [named] }
}

export function snapshotRequestPathRefusal(snapshot, text, home = '') {
  const missing = []
  for (const variants of requestNamedPaths(text, home, snapshot.originalRepo)) {
    const named = variants.find((value) => existsSync(value))
    if (!named) continue
    if (requestPathSpellings(named).some((spelling) => missingSnapshotSpelling(snapshot, named, spelling))) missing.push(named)
  }
  if (!missing.length) return null
  return `SNAPSHOT_REQUEST_PATH: the request names ${[...new Set(missing)].join(', ')} absent from snapshot. Only Git-tracked files travel; add the required files with git add -- <path> and re-run, or change the request to name tracked inputs.`
}

function missingSnapshotSpelling(snapshot, named, spelling) {
  const relative = path.relative(snapshot.originalRepo, spelling)
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false
  return statSync(named).isFile() && !existsSync(snapshot.rewrite(nativeSnapshotPath(spelling)))
}

export function unreadEscape(value, home) {
  let paths
  try { paths = value?.startsWith('[') ? JSON.parse(value) : String(value ?? '').split(':') } catch { paths = [] }
  return Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && p.length > 0).map((p) => expandHome(p, home)) : []
}

// Like the refusal below, a READ entry is offered only for a directory the sandbox would accept: never $HOME,
// an ancestor of it, root or host lane state.
export function requestDirectoryNote(directories, home, env) {
  if (!directories.length) return null
  const entries = [...new Set(directories)].filter((named) => laneSandboxReadRemedyAllowed(named, { ...env, HOME: home }))
  const read = entries.length ? ` or re-run with WT_LANE_SANDBOX_READ=${quoteRemedyWord(entries.join(':'), true)}` : ''
  return `NOTE: the request names ${directories.join(', ')}, a directory the reviewer cannot read inside the sandbox; the review runs without it. If its contents are needed, copy them under --repo${read}.`
}

export function requestPathRefusal(missing, repo, home, env) {
  const paths = missing.map((item) => typeof item === 'string' ? item : item.path)
  const reasons = missing.filter((item) => item.reason).map(({ path: named, reason }) => `${named}: ${reason}`)
  // The exact named path, never its directory: a parent can be the suite root or all of ~/.ssh, and a
  // file is a valid READ entry.
  const entries = [...new Set(paths)].filter((named) => laneSandboxReadRemedyAllowed(named, { ...env, HOME: home }))
  const read = entries.length ? `; or re-run with WT_LANE_SANDBOX_READ=${quoteRemedyWord(entries.join(':'), true)} (may make them readable; the check re-runs)` : ''
  const reasonNote = reasons.length ? ` (${reasons.join(', ')})` : ''
  return `REFUSED: the request names ${paths.join(', ')} outside the sandbox's readable set${reasonNote}. Copy them under --repo (${repo}) and change the request to name the copy${read}; or, if a path is only mentioned and not needed, WT_SECOND_OPINION_UNREAD=${quoteRemedyWord(JSON.stringify(paths))}.\n`
}
