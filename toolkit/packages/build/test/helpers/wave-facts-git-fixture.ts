import { expect } from 'vitest'
import { dirname, join } from 'node:path'
import { memoryFiles } from './memory-files.js'
import { assertWaveGitCall } from './wave-facts-git-contract.js'
import { fixtureKey } from './fixture-path.js'
import { fileURLToPath } from 'node:url'

type Commit = { sha: string; message: string; files: Map<string, Buffer>; parent?: string }
type Repo = { head: string; branch: string; branches: Map<string, string>; commits: Map<string, Commit>; shallow: boolean; remote?: string }
class WaveGit {
  repos = new Map<string, Repo>()
  calls: unknown[][] = []
  sequence = 0
  constructor(private fs: ReturnType<typeof memoryFiles>['fs'], private entries: ReturnType<typeof memoryFiles>['entries']) {}
  put(repo: string, name: string, bytes: Buffer) {
    const { fs } = this
    fs.mkdirSync(dirname(join(repo, name)), { recursive: true }); fs.writeFileSync(join(repo, name), bytes)
  }
  snapshot(root: string) {
    root = fixtureKey(root)
    return new Map([...this.entries].filter(([file, value]) => file.startsWith(`${root}/`) && !value.directory && !file.includes('/.git/'))
      .map(([file, value]) => [file.slice(root.length + 1), Buffer.from(value.content)]))
  }
  initialize(root: string) {
    const { fs, repos } = this
    fs.mkdirSync(join(root, '.git/info'), { recursive: true })
    const repo: Repo = { head: '', branch: 'main', branches: new Map(), commits: new Map(), shallow: false }
    repos.set(fixtureKey(root), repo); return repo
  }
  commit(root: string, repo: Repo, args: string[]) {
    const sha = (++this.sequence).toString(16).padStart(40, '0')
    const value = { sha, message: args[args.indexOf('-m') + 1] ?? 'fixture', files: this.snapshot(root), parent: repo.head }
    repo.commits.set(sha, value); repo.head = sha; repo.branches.set(repo.branch, sha)
    return ''
  }
  clone(args: string[]) {
    const target = args.at(-1)!, location = args.at(-2)!
    const source = location.startsWith('file:') ? fileURLToPath(location) : location
    const original = this.repos.get(fixtureKey(source))!, repo = this.initialize(target)
    Object.assign(repo, { head: original.branches.get('main') ?? original.head, branches: new Map(original.branches), commits: new Map(original.commits), shallow: args.includes('--depth'), remote: source })
    repo.branches.set('origin/HEAD', repo.head)
    for (const [name, bytes] of repo.commits.get(repo.head)!.files) this.put(target, name, bytes)
    return ''
  }
  find = (repo: Repo, ref: string) => repo.branches.get(ref) ?? (ref === 'HEAD' ? repo.head : [...repo.commits.keys()].find(sha => sha.startsWith(ref)))
  reads(repo: Repo, root: string, args: string[]): string | Buffer | null {
    const { find } = this
    const [command] = args
    if (command === 'rev-parse') return args.includes('--is-shallow-repository') ? `${repo.shallow}\n` : resolveRef(repo, args.at(-1)!.replace(/\^\{commit\}$/, ''), find)
    if (command === 'remote') return args.length === 1 ? (repo.remote ? 'origin\n' : '') : `${repo.remote}\n`
    if (command === 'ls-tree') return [...repo.commits.get(find(repo, args.at(-1)!)!)!.files.keys()].sort().join('\0') + '\0'
    if (command === 'cat-file') return `${blob(repo, args.at(-1)!, find).length}\n`
    if (command === 'show') return args.includes('--format=%cI') ? '2026-11-19T14:00:00+00:00\n' : blob(repo, args.at(-1)!, find)
    return this.evidence(repo, root, args)
  }
  evidence(repo: Repo, root: string, args: string[]) {
    const [command] = args, { find } = this
    if (command === 'for-each-ref') return [...repo.branches].map(([name, sha]) => `refs/heads/${name} ${sha} 2026-11-19T14:00:00+00:00`).join('\n') + '\n'
    if (command === 'worktree') return `worktree ${root}\0HEAD ${repo.head}\0branch refs/heads/${repo.branch}\0\0`
    if (command === 'merge-base') return ancestor(repo, args[2]!, args[3]!) ? '' : null
    if (command === 'grep') return grep(repo, args, find)
    if (command === 'log') return history(repo, args)
    if (command === 'showenv') return '1\n0\n0\n'
    throw new Error(`unscripted git read ${JSON.stringify(args)}`)
  }
  execute(root: string, args: string[]) {
    if (args[0] === 'clone') return this.clone(args)
    if (args[0] === 'init') { this.initialize(root); return '' }
    const repo = this.repos.get(fixtureKey(root))
    if (!repo) throw new Error(`not a git repository: ${root}`)
    while (args[0] === '-c') args = args.slice(2)
    if (args[0] === 'add' || args[0] === 'config') return ''
    if (args[0] === 'commit') return this.commit(root, repo, args)
    return this.mutations(root, repo, args)
  }
  mutations(root: string, repo: Repo, args: string[]) {
    if (args[0] === 'remote' && args[1] === 'add') { repo.remote = args[3]!; return '' }
    if (args[0] === 'push') return this.push(repo)
    if (args[0] === 'branch') { repo.branches.set(args[1]!, repo.head); return '' }
    if (args[0] === 'checkout') return checkout(repo, args, this.find, (name, bytes) => this.put(root, name, bytes))
    return this.reads(repo, root, args)
  }
  push(repo: Repo) {
    const remote = this.repos.get(fixtureKey(repo.remote!))!
    remote.commits = new Map(repo.commits); remote.head = repo.head
    remote.branches.set('main', repo.head); repo.branches.set('origin/HEAD', repo.head)
    return ''
  }
  execFileSync = (binary: string, argv: string[], options: { cwd?: string; encoding?: string | null; env?: Record<string, string>; stdio?: unknown; timeout?: number; maxBuffer?: number } = {}) => {
    expect(binary).toBe('git'); this.calls.push([binary, argv, options])
    const { args, root } = gitLocation(argv, options.cwd)
    if (options.env?.GIT_NO_LAZY_FETCH === '1') assertWaveGitCall(args, options)
    const value = this.execute(root, args)
    if (value === null) throw Object.assign(new Error('git exit 1'), { status: 1 })
    return options.encoding === null ? Buffer.from(value) : String(value)
  }
}

export function waveGitFixture(fs: ReturnType<typeof memoryFiles>['fs'], entries: ReturnType<typeof memoryFiles>['entries']) {
  return new WaveGit(fs, entries)
}

function gitLocation(argv: string[], cwd?: string) {
  let args = [...argv], root = cwd ?? '/fixture'
  if (args[0] === '-C') { root = args[1]!; args = args.slice(2) }
  if (args[0] === 'init' && /^[\\/]|^[A-Za-z]:/.test(args.at(-1)!)) root = args.at(-1)!
  return { args, root }
}

function resolveRef(repo: Repo, ref: string, find: (repo: Repo, ref: string) => string | undefined) {
  const sha = find(repo, ref)
  if (!sha) return null
  return `${sha}\n`
}
function blob(repo: Repo, reference: string, find: (repo: Repo, ref: string) => string | undefined) {
  const at = reference.indexOf(':'), sha = find(repo, reference.slice(0, at))
  const bytes = repo.commits.get(sha!)?.files.get(reference.slice(at + 1))
  if (!bytes) throw new Error(`missing blob ${reference}`)
  return bytes
}
function ancestor(repo: Repo, parent: string, child: string): boolean {
  for (let sha: string | undefined = child; sha; sha = repo.commits.get(sha)?.parent) if (sha === parent) return true
  return false
}
function checkout(repo: Repo, args: string[], find: (repo: Repo, ref: string) => string | undefined, put: (name: string, bytes: Buffer) => void) {
  const name = args.at(-1)!
  if (args.includes('-b')) repo.branches.set(name, repo.head)
  repo.branch = name; repo.head = find(repo, name)!
  for (const [name, bytes] of repo.commits.get(repo.head)!.files) put(name, bytes)
  return ''
}
function grep(repo: Repo, args: string[], find: (repo: Repo, ref: string) => string | undefined) {
  const token = args[args.indexOf('-e') + 1]!, ref = args[args.indexOf('-e') + 2]!
  const matches = [...repo.commits.get(find(repo, ref)!)!.files].flatMap(([name, bytes]) => {
    const count = bytes.toString().split('\n').filter(line => line.includes(token)).length
    return count ? [`${ref}:${name}${args.includes('-c') ? `:${count}` : ''}`] : []
  })
  return matches.length ? matches.join('\n') + '\n' : null
}
function history(repo: Repo, args: string[]) {
  const grep = args.find(value => value.startsWith('--grep='))?.slice(7)
  const symbol = args.find(value => value.startsWith('-S'))?.slice(2)
  const commits = [...repo.commits.values()].filter(commit => grep ? commit.message.includes(grep) : symbol ? [...commit.files.values()].some(bytes => bytes.includes(symbol)) : true)
  return commits.map(commit => args.includes('--format=%H') ? commit.sha : `${commit.sha.slice(0, 7)} ${commit.message}`).join('\n') + (commits.length ? '\n' : '')
}
