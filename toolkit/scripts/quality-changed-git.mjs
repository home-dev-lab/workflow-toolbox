import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, copyFileSync, existsSync, rmSync, readFileSync, lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, extname } from 'node:path'

export function git(root, args, env = process.env, execute = execFileSync) {
  return execute('git', ['-C', root, ...args], { env: { ...env, GIT_NO_LAZY_FETCH: '1' },
    timeout: 120000, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] })
}
export function resolveCommit(root, ref) {
  if (ref.startsWith('-')) throw new Error('revision must not start with a dash')
  return git(root, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).trim()
}
export function resolveBase(root, ref) {
  try {
    if (ref) return resolveCommit(root, ref)
    const head = resolveCommit(root, 'HEAD')
    const branch = git(root, ['branch', '--show-current']).trim()
    if (['develop', 'main', 'master'].includes(branch)) {
      const parents = git(root, ['rev-list', '--parents', '-n', '1', head, '--']).trim().split(' ')
      if (parents.length > 1) return parents[1]
      if (branch === 'develop') return head
    }
    return git(root, ['merge-base', head, resolveCommit(root, 'develop')]).trim()
  } catch { throw new Error('cannot resolve base; pass --base <ref> or WT_QUALITY_BASE (fetch develop history)') }
}
export function inScope(file) {
  return /\.(mjs|cjs|jsx|js|tsx|ts|mts|cts)$/iu.test(file) || !extname(file)
}
function parseDiff(text, includeDeleted = false) {
  const fields = text.split('\0').filter(Boolean), files = []
  for (let i = 0; i < fields.length;) {
    const status = fields[i++], old = fields[i++]
    const file = status.startsWith('R') ? fields[i++] : old
    if (!'DAMRT'.includes(status[0])) throw new Error(`unsupported diff status ${status}`)
    if ((status[0] !== 'D' || includeDeleted) && inScope(file)) files.push(diffEntry(file, old, status, includeDeleted))
  }
  return files
}
function diffEntry(file, old, status, includeDeleted) {
  return { path: file, source: old, ...(status[0] === 'R' ? { moved: true } : {}),
    added: (includeDeleted ? 'AT' : 'ART').includes(status[0]) || !inScope(old), ...(status[0] === 'D' ? { deleted: true } : {}) }
}
function clearIndexStatCache(root, env) {
  // Copying an index changes its timestamp, invalidating Git's racy-stat safeguard.
  // Round-trip only its tree: keep staged paths, discard stat data and index flags.
  const tree = git(root, ['write-tree'], env).trim()
  git(root, ['read-tree', '--empty'], env)
  git(root, ['read-tree', tree], env)
}
export function changedFiles(root, base, subject, includeDeleted = false) {
  if (subject) return classifyMoves(root, base, parseDiff(git(root, ['diff', '-M', '--name-status', '-z', base, subject, '--']), includeDeleted))
  const temp = mkdtempSync(join(tmpdir(), 'wt-quality-index-'))
  try {
    const index = git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index']).trim()
    mkdirSync(join(temp, 'objects'))
    const objects = git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']).trim()
    const env = { ...process.env, GIT_INDEX_FILE: join(temp, 'index'),
      GIT_OBJECT_DIRECTORY: join(temp, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects) }
    if (existsSync(index)) copyFileSync(index, env.GIT_INDEX_FILE)
    else git(root, ['read-tree', 'HEAD'], env)
    clearIndexStatCache(root, env)
    const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z'], env).split('\0')
      .filter((file) => inScope(file) && lstatSync(join(root, file)).isFile() && codeShebang(root, undefined, file))
    if (untracked.length) git(root, ['add', '--intent-to-add', '--', ...untracked], env)
    return classifyMoves(root, base, parseDiff(git(root, ['diff', '-M', '--name-status', '-z', base, '--'], env), includeDeleted))
  } finally { rmSync(temp, { recursive: true, force: true }) }
}
function classifyMoves(root, base, files) {
  return files.map((file) => file.moved && !isCodeSubject(root, base, file.source)
    ? { ...file, moved: false, added: true } : file)
}
export function isCodeSubject(root, ref, file) {
  if (ref) return !git(root, ['ls-tree', '-z', ref, '--', file]).startsWith('120000 ') && codeShebang(root, ref, file)
  const stat = lstatSync(join(root, file))
  if (stat.isSymbolicLink()) return false
  if (!stat.isFile()) throw new Error(`unsupported non-regular code file: ${file}`)
  return codeShebang(root, ref, file)
}
function codeShebang(root, ref, file) {
  if (extname(file)) return true
  return /^#![^\r\n]*(?:\/|\s)node(?:\s|$)/.test(readSubject(root, ref, file).split(/\r?\n/, 1)[0])
}
export const readSubject = (root, ref, file) => ref ? git(root, ['show', `${ref}:${file}`]) : readFileSync(join(root, file), 'utf8')
