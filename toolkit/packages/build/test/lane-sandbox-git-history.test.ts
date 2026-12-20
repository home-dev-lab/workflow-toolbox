import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as realFs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { moduleSandbox } from './helpers/module-sandbox.js'
import { gitHistoryAliasPlan } from './helpers/git-history-alias-fixture.js'
import { afterEach, expect, it } from 'vitest'

interface Plan {
  kind: string
  line: string
  gitHistoryHidden?: boolean
  withheldPaths?: string[]
  wrap: (command: string, args: string[]) => [string, string[]]
  dispose: () => void
  readable: string[]
  unreadable: (paths: string[][], options?: Record<string, unknown>) => Array<{ path: string }>
}
// Git discovery is scripted per directory: `git rev-parse --git-dir --git-common-dir` answers only for a directory the
// test registered, with the two directories it registered; any other directory is "not a git repository".
const scripted = { error: false, repositories: new Map<string, { gitdir: string, common: string }>() }
const spawnSync = (bin: string, args: string[], options: { env: Record<string, string>, encoding: string, timeout: number, maxBuffer: number }) => {
  expect(bin.endsWith('/git')).toBe(true)
  expect(args.slice(0, 1)).toEqual(['-C'])
  expect(args.slice(2)).toEqual(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'])
  expect(options).toMatchObject({ encoding: 'utf8', timeout: 10000, maxBuffer: 65536, env: { LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } })
  expect(Object.keys(options.env).filter(key => key.startsWith('GIT_')).sort()).toEqual(['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'])
  if (scripted.error) return { error: new Error('synthetic git unavailable') }
  const directory = args[1]!
  expect(roots.some(root => directory.startsWith(`${root}/`))).toBe(true)
  const repository = scripted.repositories.get(directory)
  if (!repository) return { status: 128, stderr: 'fatal: not a git repository' }
  return { status: 0, stdout: `${repository.gitdir}\n${repository.common}\n`, stderr: '' }
}
const roots: string[] = []
const fixtureProcess = { env: { PATH: '' }, execPath: '/fixture/node', platform: 'linux', pid: 42 }
class PlanDate extends Date {
  constructor(value: string | number = 1_700_000_000_000) { super(value) }
  static now() { return 1_700_000_000_000 }
}
const isolated = moduleSandbox({ 'node:fs': realFs,
  'node:child_process': { spawn: () => { throw new Error('unexpected child') }, spawnSync },
  'node:os': { userInfo: () => ({ homedir: '/fixture/home' }) },
  './pid-namespace.mjs': { processStartTime: () => 420 },
  './lane-host-dir.mjs': { laneHostStateRoot: () => '/fixture/state' } },
{ process: fixtureProcess, Date: PlanDate, console })
const { resolveLaneSandbox } = isolated.load(fileURLToPath(new URL('../../../../plugin/bin/lib/host/lane-sandbox.mjs', import.meta.url))) as {
  resolveLaneSandbox: (options: Record<string, unknown>) => Plan
}
afterEach(() => { scripted.error = false; scripted.repositories.clear(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'review-tree-'))
  roots.push(root)
  const repo = join(root, 'repo'); mkdirSync(repo)
  const home = join(root, 'home'); mkdirSync(home)
  mkdirSync(join(root, 'tools/bin'), { recursive: true })
  for (const binary of ['bwrap', 'git', 'node']) writeFileSync(join(root, 'tools/bin', binary), '', { mode: 0o755 })
  fixtureProcess.env.PATH = join(root, 'tools/bin')
  return { root, repo, home }
}
// The sandbox's file-system adapter over an explicitly injected file system: the test hands it the real node:fs,
// rooted in this test's private temporary tree. A path outside that tree answers as absent (ENOENT), as readText
// always did, so the plan never depends on the runner's own system files (/etc, /usr, /lib, ...).
const absent = (file: string) => Object.assign(new Error(`ENOENT: no such file or directory, '${file}'`), { code: 'ENOENT' })
function sandboxFs(io: typeof realFs, root: string) {
  const own = (file: string) => { if (file !== root && !file.startsWith(`${root}/`)) throw absent(file); return file }
  return {
    exists: (file: string) => { try { return io.existsSync(own(file)) } catch { return false } },
    realpath: (file: string) => { try { return io.realpathSync(own(file)) } catch { return null } },
    isFile: (file: string) => { try { return io.statSync(own(file)).isFile() } catch { return false } },
    isExecutable: (file: string) => { try { io.accessSync(own(file), io.constants.X_OK); return true } catch { return false } },
    isDir: (file: string) => { try { return io.statSync(own(file)).isDirectory() } catch { return false } },
    readText: (file: string) => { try { return io.readFileSync(own(file), 'utf8') } catch { return null } },
    ensureDir: (directory: string) => { io.mkdirSync(directory, { recursive: true }) },
    ensureFile: (file: string) => { io.mkdirSync(join(file, '..'), { recursive: true }); if (!io.existsSync(file)) io.writeFileSync(file, '') },
    copy: (from: string, to: string) => { try { io.mkdirSync(join(to, '..'), { recursive: true }); io.copyFileSync(own(from), to) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error } },
    identity: (file: string) => { const info = io.statSync(own(file)); return `${info.dev}:${info.ino}` },
  }
}
// The broker launch creates the socket file it was given, through the same injected file system.
function brokerSpawn(io: typeof realFs) {
  return (_command: string, args: string[]) => { io.writeFileSync(args[args.indexOf('--socket') + 1]!, ''); return { kill: () => {}, once: () => {} } }
}
function plan(f: ReturnType<typeof fixture>, cwd = f.repo, extra = {}) {
  return resolveLaneSandbox({ profile: 'opencode', bin: join(f.root, 'tools/bin/node'), execPath: join(f.root, 'tools/bin/node'), cwd, readonlyCwd: true, hideGitHistory: true,
    platform: 'linux', bwrap: join(f.root, 'tools/bin/bwrap'), socat: null, probe: () => ({ ok: true }),
    fs: sandboxFs(realFs, f.root),
    env: { HOME: f.home, PATH: join(f.root, 'tools/bin') }, optionEnv: {}, runtimeParent: f.root,
    spawnFn: brokerSpawn(realFs), ...extra })
}
function initialize(f: ReturnType<typeof fixture>) {
  mkdirSync(join(f.repo, '.git/objects'), { recursive: true })
  const object = join(f.repo, '.git/objects/placeholder')
  writeFileSync(object, 'placeholder history')
  scripted.repositories.set(f.repo, { gitdir: join(f.repo, '.git'), common: join(f.repo, '.git') })
  return object
}
function masked(p: Pick<Plan, 'wrap'>, target: string) {
  const args = p.wrap('/bin/true', [])[1]
  return args.some((flag, i) => flag === '--tmpfs' && (target === args[i + 1] || target.startsWith(`${args[i + 1]}/`)) && args[i + 2] === '--remount-ro')
}

it.skipIf(process.platform !== 'linux')('holds back a normal checkout git directory and names it in the plan line', () => {
  const f = fixture(); initialize(f)
  const p = plan(f)
  try {
    expect(p.gitHistoryHidden).toBe(true)
    expect(p.withheldPaths).toContain(join(f.repo, '.git'))
    expect(masked(p, join(f.repo, '.git/objects/placeholder'))).toBe(true)
    expect(p.line).toContain(`withheld git history ${join(f.repo, '.git')}`)
  } finally { p.dispose() }
})
it.skipIf(process.platform !== 'linux')('holds back both Git-resolved linked-worktree directories and its pointer file', () => {
  const f = fixture(); initialize(f)
  const worktree = join(f.root, 'linked'); mkdirSync(worktree)
  const gitdir = join(f.repo, '.git/worktrees/linked'); mkdirSync(gitdir, { recursive: true })
  writeFileSync(join(worktree, '.git'), `gitdir: ${gitdir}\n`)
  scripted.repositories.set(worktree, { gitdir, common: join(f.repo, '.git') })
  const p = plan(f, worktree)
  try {
    expect(p.withheldPaths).toEqual(expect.arrayContaining([gitdir, join(f.repo, '.git'), join(worktree, '.git')]))
    expect(masked(p, gitdir)).toBe(true)
    expect(masked(p, join(f.repo, '.git/objects/placeholder'))).toBe(true)
    expect(p.readable).not.toContain(gitdir)
    expect(p.readable).not.toContain(join(f.repo, '.git'))
    expect(p.line).toContain(gitdir)
    expect(p.wrap('/bin/true', [])[1]).toContain('/dev/null')
  } finally { p.dispose() }
})
it.skipIf(process.platform !== 'linux')('keeps a non-git repository plan unchanged apart from the capability acknowledgement', () => {
  const f = fixture()
  const p = plan(f)
  try {
    expect(p.gitHistoryHidden).toBe(true)
    expect(p.withheldPaths).toEqual([])
    expect(p.line).not.toContain('withheld git history')
  } finally { p.dispose() }
})
it.skipIf(process.platform !== 'linux')('refuses when Git cannot resolve the history directories', () => {
  const f = fixture(); initialize(f)
  scripted.error = true
  expect(() => plan(f)).toThrow('cannot resolve repository git history')
})
// Runs on every host: the alias fixture describes the Linux mount plan with virtual POSIX paths and a virtual file system
// (helpers/git-history-alias-fixture.ts), so neither the runner's path spelling nor its symlink rights reach it.
it('late caller binds through an alias cannot reopen history', () => {
  const { plan: p, alias } = gitHistoryAliasPlan()
  try {
    expect(masked(p, `${alias}/objects/placeholder`)).toBe(true)
  } finally { p.dispose() }
})
