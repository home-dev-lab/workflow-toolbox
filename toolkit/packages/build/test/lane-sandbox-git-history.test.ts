import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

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
const scripted = vi.hoisted(() => ({ error: false }))
vi.mock('node:child_process', () => ({ spawn: () => { throw new Error('unexpected child') }, spawnSync: (bin: string, args: string[], options: { env: Record<string, string>, encoding: string, timeout: number, maxBuffer: number }) => {
  expect(bin.endsWith('/git')).toBe(true)
  expect(args.slice(0, 1)).toEqual(['-C'])
  expect(args.slice(2)).toEqual(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'])
  expect(options).toMatchObject({ encoding: 'utf8', timeout: 10000, maxBuffer: 65536, env: { LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } })
  expect(Object.keys(options.env).filter(key => key.startsWith('GIT_')).sort()).toEqual(['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'])
  if (scripted.error) return { error: new Error('synthetic git unavailable') }
  const directory = args[1]!, pointer = join(directory, '.git')
  if (!existsSync(pointer)) return { status: 128, stderr: 'fatal: not a git repository' }
  const linked = statSync(pointer).isFile()
  const gitdir = linked ? readFileSync(pointer, 'utf8').slice(8).trim() : pointer
  const common = linked ? join(directory, '../repo/.git') : pointer
  return { status: 0, stdout: `${gitdir}\n${common}\n`, stderr: '' }
} }))
vi.resetModules()
// @ts-expect-error ESM runtime module
const { resolveLaneSandbox } = await import('../../../../plugin/bin/lib/host/lane-sandbox.mjs')
const roots: string[] = []
class PlanDate extends Date {
  constructor(value: string | number = 1_700_000_000_000) { super(value) }
  static now() { return 1_700_000_000_000 }
}
beforeEach(() => { vi.stubGlobal('Date', PlanDate) })
afterEach(() => { vi.unstubAllGlobals() })
afterEach(() => { scripted.error = false; vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
// Git discovery is scripted; mount-plan fixtures use only this test's temporary tree.

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'review-tree-')))
  roots.push(root)
  const repo = join(root, 'repo'); mkdirSync(repo)
  const home = join(root, 'home'); mkdirSync(home)
  return { root, repo, home }
}
function plan(f: ReturnType<typeof fixture>, cwd = f.repo, extra = {}) {
  const fs = {
    exists: (file: string) => file.endsWith('broker.sock') || existsSync(file),
    realpath: (file: string) => { try { return realpathSync(file) } catch { return null } },
    isFile: (file: string) => { try { return statSync(file).isFile() } catch { return false } },
    isExecutable: () => true,
    isDir: (file: string) => { try { return statSync(file).isDirectory() } catch { return false } },
    readText: (file: string) => { try { return file.startsWith(f.root) ? readFileSync(file, 'utf8') : null } catch { return null } },
    ensureDir: (directory: string) => { mkdirSync(directory, { recursive: true }) }, ensureFile: () => {}, copy: () => {},
    identity: (file: string) => { const info = statSync(file); return `${info.dev}:${info.ino}` },
  }
  return resolveLaneSandbox({ profile: 'opencode', bin: process.execPath, cwd, readonlyCwd: true, hideGitHistory: true,
    platform: 'linux', bwrap: '/usr/bin/bwrap', socat: null, probe: () => ({ ok: true }),
    fs: { ...fs, exists: (file: string) => file === '/usr/bin/bwrap' || fs.exists(file) },
    env: { HOME: f.home, PATH: '/usr/bin:/bin' }, optionEnv: {}, runtimeParent: f.root,
    spawnFn: () => ({ kill: () => {}, once: () => {} }), ...extra })
}
function initialize(f: ReturnType<typeof fixture>) {
  mkdirSync(join(f.repo, '.git/objects'), { recursive: true })
  const object = join(f.repo, '.git/objects/placeholder')
  writeFileSync(object, 'placeholder history')
  return object
}
function masked(p: Plan, target: string) {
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
it('late caller binds through an alias cannot reopen history', () => {
  const f = fixture(); initialize(f)
  const alias = join(f.root, 'history-alias'); symlinkSync(join(f.repo, '.git'), alias, 'dir')
  const p = plan(f, f.repo, { paths: { readable: [alias] } })
  try {
    expect(masked(p, join(alias, 'objects/placeholder'))).toBe(true)
  } finally { p.dispose() }
})
