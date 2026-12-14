import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { posix, join, relative } from 'node:path'
import { deepStrictEqual } from 'node:assert'
import { fixtureKey } from './fixture-path.js'

type Repository = { root: string; branch: string; head: string; tracked: Set<string>; committed: Map<string, string>; staged: Set<string> }
const repositories = new Map<string, Repository>()
let commitNumber = 0
function names(root: string): string[] {
  return fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .filter((file) => !file.startsWith('.git/') && !file.startsWith('.lane/'))
}
function digest(root: string, file: string) {
  const target = join(root, file), stat = fs.lstatSync(target, { throwIfNoEntry: false })
  if (!stat) return '<deleted>'
  return `${stat.mode & 0o7777}:${stat.isSymbolicLink() ? fs.readlinkSync(target) : fs.readFileSync(target).toString('hex')}`
}
function repoAt(cwd: string) {
  for (let current = repositoryKey(cwd);; current = posix.dirname(current)) {
    const repo = repositories.get(current)
    if (repo) return repo
    if (posix.dirname(current) === current) throw new Error('not a git repository')
  }
}
export function fixtureGit(cwd: string, args: string[]): string {
  if (args[0] === '-C') return fixtureGit(args[1]!, args.slice(2))
  if (args[0] === 'init') {
    repositories.set(repositoryKey(cwd), { root: cwd, branch: 'main', head: '', tracked: new Set(), committed: new Map(), staged: new Set() })
    return ''
  }
  const repo = repoAt(cwd)
  if (args[0] === '-c') return fixtureGit(cwd, args.slice(2))
  if (args[0] === 'config') { deepStrictEqual(args, ['config', 'commit.gpgsign', 'false']); return '' }
  if (args[0] === 'add') {
    for (const file of names(repo.root)) repo.staged.add(file)
    for (const file of repo.tracked) repo.staged.add(file)
    return ''
  }
  if (args[0] === 'commit') return commit(repo)
  return moveOrQuery(repo, cwd, args)
}
function repositoryKey(directory: string) {
  try { return fixtureKey((fs.realpathSync.native ?? fs.realpathSync)(directory)) }
  catch { return fixtureKey(directory) }
}
function moveOrQuery(repo: Repository, cwd: string, args: string[]) {
  if (args[0] === 'checkout') { repo.branch = args.at(-1)!; return '' }
  if (args[0] === 'mv') { fs.renameSync(join(cwd, args[1]!), join(cwd, args[2]!)); repo.staged.delete(args[1]!); repo.staged.add(args[2]!); return '' }
  return query(repo, args)
}
function commit(repo: Repository) {
  repo.head = createHash('sha1').update(`commit-${++commitNumber}`).digest('hex')
  for (const file of repo.staged) {
    if (fs.lstatSync(join(repo.root, file), { throwIfNoEntry: false })) repo.tracked.add(file)
    else repo.tracked.delete(file)
  }
  repo.committed = new Map([...repo.tracked].map((file) => [file, digest(repo.root, file)]))
  repo.staged.clear()
  return ''
}
function query(repo: Repository, args: string[]): string {
  if (args[0] === 'rev-parse') return revision(repo, args)
  if (args[0] === 'symbolic-ref') return repo.branch + '\n'
  if (args[0] === 'status') {
    const dirty = [...repo.tracked].filter((file) => digest(repo.root, file) !== repo.committed.get(file)).map((file) => ` M ${file}`)
    const untracked = args.includes('--untracked-files=no') ? [] : names(repo.root).filter((file) => !repo.tracked.has(file)).map((file) => `?? ${file}`)
    return [...dirty, ...untracked].join('\n')
  }
  if (args[0] === 'ls-tree') { deepStrictEqual(args, ['ls-tree', '-r', '--name-only', 'HEAD', '-z']); return [...repo.committed.keys()].join('\0') }
  if (args[0] === 'ls-files') {
    if (args.includes('--cached')) return [...new Set([...repo.tracked, ...repo.staged])].join('\0')
    deepStrictEqual(args, ['ls-files', '--others', '--exclude-standard', '-z'])
    return names(repo.root).filter((file) => !repo.tracked.has(file)).join('\0')
  }
  throw new Error(`Unscripted git query ${JSON.stringify(args)}`)
}
function revision(repo: Repository, args: string[]) {
  if (args[1] === '--show-toplevel') return repo.root + '\n'
  if (args[1] === '--is-inside-work-tree') return 'true\n'
  if (args.includes('--short')) return repo.head.slice(0, 7) + '\n'
  deepStrictEqual(args, ['rev-parse', 'HEAD'])
  return repo.head + '\n'
}
