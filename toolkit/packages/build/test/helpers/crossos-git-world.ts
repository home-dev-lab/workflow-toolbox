import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// In-memory Git for the cross-OS dispatcher's unit tests: commits, local branches, the public remote and its tracking
// ref. It answers only the argv the dispatcher sends and throws on anything else, so a new Git call fails loudly.
// Files the dispatcher writes (records, cards, authorization) stay on the real filesystem under the fixture directory.
export type GitResult = { status: number; stdout: string; stderr: string }
type Files = Record<string, string>
type Commit = { sha: string; parents: string[]; files: Files; subject: string; order: number }
type Handler = (args: string[]) => GitResult

const ok = (stdout = ''): GitResult => ({ status: 0, stdout, stderr: '' })
const fail = (status: number, stderr: string): GitResult => ({ status, stdout: '', stderr })
const HOOK_RECEIPT = 'wt-push-scope-check: authorized commits match the pushed range — OK\n'

export function gitWorld(dir: string) {
  const commits = new Map<string, Commit>()
  const heads = new Map<string, string>()
  const remote = new Map<string, string>()
  const state = { head: '', tracking: '', receipt: true }
  const calls: string[][] = []
  const pushes: Array<{ args: string[]; auth: string | null }> = []

  function commit(parent: string | null, files: Files, subject: string) {
    const parents = parent ? [parent] : []
    const sha = createHash('sha1').update(JSON.stringify({ parents, files, subject, order: commits.size })).digest('hex')
    commits.set(sha, { sha, parents, files, subject, order: commits.size })
    state.head = sha
    return sha
  }
  const filesOf = (sha: string) => commits.get(sha)!.files
  const resolveRef = (name: string) => resolveName(name.replace(/\^\{commit\}$/, ''))
  function resolveName(name: string): string | undefined {
    if (commits.has(name)) return name
    if (name === 'HEAD') return state.head
    if (name === 'public/main' || name === 'refs/remotes/public/main') return state.tracking || undefined
    return heads.get(name.replace(/^refs\/heads\//, ''))
  }
  function ancestors(sha: string) {
    const seen = new Set<string>(); const stack = [sha]
    while (stack.length) {
      const next = stack.pop()!
      if (seen.has(next)) continue
      seen.add(next); stack.push(...commits.get(next)!.parents)
    }
    return seen
  }
  const newestFirst = (shas: Iterable<string>) => [...shas].sort((a, b) => commits.get(b)!.order - commits.get(a)!.order)
  function range(spec: string) {
    const [from, to] = spec.split('..').map((name) => resolveRef(name!))
    if (!from || !to) return fail(128, `fatal: ambiguous argument '${spec}'`)
    const excluded = ancestors(from)
    return ok(newestFirst([...ancestors(to)].filter((sha) => !excluded.has(sha))).map((sha) => `${sha}\n`).join(''))
  }
  return { dir, commits, heads, remote, state, calls, pushes, commit, filesOf, resolveRef, ancestors, range, newestFirst }
}
export type GitWorld = ReturnType<typeof gitWorld>

function revParse(world: GitWorld): Handler {
  const fixed: Record<string, string> = {
    '--absolute-git-dir': join(world.dir, '.git'), '--git-common-dir': '.git', '--show-toplevel': world.dir,
  }
  return (args) => {
    if (args.length === 2 && fixed[args[1]!] !== undefined) return ok(`${fixed[args[1]!]}\n`)
    if (args[1] === '--git-path') return ok(`.git/${args[2]}\n`)
    const name = args[1] === '--verify' && args[2] === '--end-of-options' ? args[3]! : args.length === 2 ? args[1]! : ''
    if (!name) throw new Error(`unscripted git rev-parse ${JSON.stringify(args)}`)
    const sha = world.resolveRef(name)
    return sha ? ok(`${sha}\n`) : fail(128, 'fatal: Needed a single revision\n')
  }
}

function revList(world: GitWorld): Handler {
  return (args) => {
    if (args[1] === '--parents' && args[2] === '-n' && args[3] === '1') {
      const sha = world.resolveRef(args[4]!)!
      return ok(`${[sha, ...world.commits.get(sha)!.parents].join(' ')}\n`)
    }
    const at = args.indexOf('--end-of-options')
    const shaped = at >= 1 && args.length === at + 3 && args.at(-1) === '--' && args.slice(1, at).every((flag) => flag === '--topo-order')
    if (!shaped) throw new Error(`unscripted git rev-list ${JSON.stringify(args)}`)
    return world.range(args[at + 1]!)
  }
}

function show(world: GitWorld): Handler {
  return (args) => {
    if (args[1] === '-s' && args[2] === '--format=%s') return ok(`${world.commits.get(world.resolveRef(args[3]!)!)!.subject}\n`)
    if (args.length !== 2) throw new Error(`unscripted git show ${JSON.stringify(args)}`)
    const [rev, path] = [args[1]!.slice(0, args[1]!.indexOf(':')), args[1]!.slice(args[1]!.indexOf(':') + 1)]
    const sha = world.resolveRef(rev)
    const text = sha === undefined ? undefined : world.filesOf(sha)[path]
    return text === undefined ? fail(128, `fatal: path '${path}' does not exist in '${rev}'`) : ok(text)
  }
}

function diff(world: GitWorld): Handler {
  return (args) => {
    if (args.slice(1, 4).join(' ') !== '--name-only --no-renames -z') throw new Error(`unscripted git diff ${JSON.stringify(args)}`)
    const [from, to] = [world.filesOf(args[4]!), world.filesOf(args[5]!)]
    const names = [...new Set([...Object.keys(from), ...Object.keys(to)])].filter((name) => from[name] !== to[name]).sort()
    return ok(names.map((name) => `${name}\0`).join(''))
  }
}

function mergeBase(world: GitWorld): Handler {
  return (args) => {
    if (args[1] !== '--is-ancestor') throw new Error(`unscripted git merge-base ${JSON.stringify(args)}`)
    const [ancestor, descendant] = [world.resolveRef(args[2]!), world.resolveRef(args[3]!)]
    if (!ancestor || !descendant) return fail(128, `fatal: Not a valid commit name ${args[ancestor ? 3 : 2]}`)
    return world.ancestors(descendant).has(ancestor) ? ok() : fail(1, '')
  }
}

function lsTree(world: GitWorld): Handler {
  return (args) => {
    if (args.slice(1, 3).join(' ') !== '-z --name-only' || args[4] !== '--') throw new Error(`unscripted git ls-tree ${JSON.stringify(args)}`)
    const prefix = args[5]!
    return ok(Object.keys(world.filesOf(world.resolveRef(args[3]!)!)).filter((name) => name.startsWith(prefix)).sort().map((name) => `${name}\0`).join(''))
  }
}

function lsRemote(world: GitWorld): Handler {
  return (args) => {
    if (args[1] !== '--heads' || args[2] !== 'public') throw new Error(`unscripted git ls-remote ${JSON.stringify(args)}`)
    const sha = world.remote.get(args[3]!)
    return ok(sha ? `${sha}\t${args[3]}\n` : '')
  }
}

function fetch(world: GitWorld): Handler {
  return (args) => {
    if (args.join(' ') === 'fetch public main') { world.state.tracking = world.remote.get('refs/heads/main') ?? ''; return ok() }
    if (args.length === 4 && args[1] === '--no-tags' && args[2] === 'public' && world.commits.has(args[3]!)) return ok()
    throw new Error(`unscripted git fetch ${JSON.stringify(args)}`)
  }
}

function config(): Handler {
  return (args) => {
    if (args.join(' ') !== 'config --get core.hooksPath') throw new Error(`unscripted git config ${JSON.stringify(args)}`)
    return fail(1, '')
  }
}

const handlerFactories: Record<string, (world: GitWorld) => Handler> = {
  'rev-parse': revParse, 'rev-list': revList, show, diff, 'merge-base': mergeBase, 'ls-tree': lsTree,
  'ls-remote': lsRemote, fetch, config,
}

// The runner the dispatcher's io.run reaches for `git`; every call is recorded, and the working directory must be
// the fixture repository.
export function worldRun(world: GitWorld) {
  const handlers = Object.fromEntries(Object.entries(handlerFactories).map(([name, make]) => [name, make(world)]))
  return (args: string[], cwd: string) => {
    if (cwd !== world.dir) throw new Error(`git ran in ${cwd}, expected ${world.dir}`)
    world.calls.push([...args])
    const handler = handlers[args[0]!]
    if (!handler) throw new Error(`unscripted git ${JSON.stringify(args)}`)
    return handler(args)
  }
}

const authPath = (world: GitWorld) => join(world.dir, '.git', 'wt-push-authorized.json')
const readAuth = (world: GitWorld) => (existsSync(authPath(world)) ? readFileSync(authPath(world), 'utf8') : null)

// The pre-push scope guard as the dispatcher sees it: it refuses without an authorization file, refuses a branch push
// whose authorized commits differ from the pushed range, and refuses a deletion not scoped to maxCount 0.
function guardRefusal(world: GitWorld, args: string[], auth: string | null) {
  if (auth === null) return 'wt-push-scope-check: single-use authorization missing\n'
  const scope = JSON.parse(auth) as { commits?: string[]; maxCount?: number }
  if (args[2] === '--delete') return scope.maxCount === 0 ? '' : 'wt-push-scope-check: deletion requires maxCount 0\n'
  const sha = args[2]!.slice(0, args[2]!.indexOf(':'))
  const expected = world.range(`public/main..${sha}`).stdout.split('\n').filter(Boolean)
  return JSON.stringify([...(scope.commits ?? [])].sort()) === JSON.stringify(expected.sort()) ? '' : 'wt-push-scope-check: authorized commits differ from the pushed range\n'
}

function applyPush(world: GitWorld, args: string[]) {
  if (args[2] === '--delete') { world.remote.delete(`refs/heads/${args[3]}`); return }
  const [sha, ref] = args[2]!.split(':') as [string, string]
  world.remote.set(ref, sha)
}

// io.push: records the argv and the authorization content present when the push ran.
export function worldPush(world: GitWorld) {
  return (args: string[], cwd: string): GitResult => {
    const shaped = cwd === world.dir && args[0] === 'push' && args[1] === 'public' && (args.length === 3 || (args.length === 4 && args[2] === '--delete'))
    if (!shaped) throw new Error(`unscripted git push ${JSON.stringify(args)} in ${cwd}`)
    const auth = readAuth(world)
    world.pushes.push({ args: [...args], auth })
    const refusal = guardRefusal(world, args, auth)
    if (refusal) return fail(1, `${refusal}error: failed to push some refs\n`)
    applyPush(world, args)
    return { status: 0, stdout: '', stderr: world.state.receipt ? HOOK_RECEIPT : '' }
  }
}
