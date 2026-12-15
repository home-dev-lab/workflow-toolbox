import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

function indexFile(root: string) {
  const git = join(root, '.git')
  if (statSync(git).isDirectory()) return join(git, 'index')
  const pointer = /^gitdir: (.+)\s*$/.exec(readFileSync(git, 'utf8'))
  if (!pointer) throw new Error('invalid worktree Git directory pointer')
  return join(resolve(root, pointer[1]!), 'index')
}

function pathPrefix(index: Buffer, offset: number) {
  let value = index[offset++]!
  let length = value & 0x7f
  while (value & 0x80) {
    value = index[offset++]!
    length = ((length + 1) << 7) + (value & 0x7f)
  }
  return { length, offset }
}

// Static surface guards inspect checkout bytes, without starting Git or reading global config.
// Tracked surfaces are the default; callers can explicitly include untracked checkout bytes.
function indexPaths(root: string) {
  const index = readFileSync(indexFile(root))
  if (index.toString('ascii', 0, 4) !== 'DIRC') throw new Error('invalid repository index')
  const version = index.readUInt32BE(4)
  if (![2, 3, 4].includes(version)) throw new Error(`unsupported index version: ${version}`)
  const paths: string[] = []
  let offset = 12
  for (let i = 0; i < index.readUInt32BE(8); i++) {
    const start = offset
    const flags = index.readUInt16BE(offset + 60)
    offset += 62 + ((flags & 0x4000) ? 2 : 0)
    const prefix = version === 4 ? pathPrefix(index, offset) : { length: 0, offset }
    offset = prefix.offset
    const end = index.indexOf(0, offset)
    if (end < offset) throw new Error('unterminated repository index path')
    const previous = paths.at(-1) ?? ''
    paths.push((version === 4 ? previous.slice(0, previous.length - prefix.length) : '') + index.toString('utf8', offset, end))
    offset = version === 4 ? end + 1 : start + Math.ceil((end + 1 - start) / 8) * 8
  }
  return paths
}

function matchesGlob(value: string, pattern: string) {
  const escaped = pattern.replace(/[.+^${}()|\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')
    .replace(/\u0000/g, '.*')
  return new RegExp(`^${escaped}$`).test(value)
}

function ignored(path: string, directory: boolean, rules: string[]) {
  let excluded = false
  for (const raw of rules) {
    const negate = raw.startsWith('!')
    const rule = negate ? raw.slice(1) : raw
    const pattern = rule.replace(/^\//, '').replace(/\/$/, '')
    if (rule.endsWith('/') && !directory) continue
    const candidates = pattern.includes('/') || rule.startsWith('/') ? [path] : path.split('/')
    if (candidates.some((candidate) => matchesGlob(candidate, pattern))) excluded = !negate
  }
  return excluded
}

function untrackedPaths(root: string, directory = '', inherited: string[] = []): string[] {
  const ignoreFile = join(root, directory, '.gitignore')
  const local = existsSync(ignoreFile) ? readFileSync(ignoreFile, 'utf8').split('\n').filter((line) => line && !line.startsWith('#')) : []
  const rules = [...inherited, ...local]
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === '.git') return []
    const path = directory ? `${directory}/${entry.name}` : entry.name
    if (ignored(path, entry.isDirectory(), rules)) return []
    if (entry.isDirectory()) return untrackedPaths(root, path, rules)
    return entry.isFile() ? [path] : []
  })
}

export function repositoryFiles(root: string, includeUntracked = false) {
  const tracked = indexPaths(root)
  const files = includeUntracked ? [...new Set([...tracked, ...untrackedPaths(root)])] : tracked
  return files.filter((path) => existsSync(join(root, path))).sort()
}
