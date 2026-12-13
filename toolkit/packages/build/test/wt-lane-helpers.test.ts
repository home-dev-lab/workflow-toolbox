import { join, resolve } from 'node:path'
import { constants } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { memoryFiles } from './helpers/memory-files.js'
import { fakeGit } from './helpers/fake-git.js'
import { moduleSandbox } from './helpers/module-sandbox.js'

const memory = memoryFiles(), files = memory.fs
files.mkdirSync('/fixture')
const roots: string[] = []
const repos = new Set<string>()
const process = { argv: ['node', '/fixture/caller.mjs'], env: { PATH: '/fixture/bin' }, platform: 'linux',
  pid: 42, execPath: '/runtime/node', uptime: () => 0, cwd: () => '/fixture', stderr: { on: () => {}, write: (...chunks: [string | Uint8Array]) => chunks.length > 0 } }
const tmpdir = () => '/fixture'
const mkdtempSync = files.mkdtempSync
const rmSync = (path: string, options: Parameters<typeof files.rmSync>[1] & { maxRetries?: number; retryDelay?: number }) => files.rmSync(path, options)
const readFileSync = files.readFileSync
const writeFileSync = files.writeFileSync
class Clock extends globalThis.Date {
  constructor(value: string | number = '2026-06-02T12:00:00.000Z') { super(value) }
  static now() { return 1780401600000 }
}
function run(command: string, args: string[], options: Record<string, unknown>) {
  const root = args[5]!
  const git = fakeGit({ [JSON.stringify(['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', root, 'rev-parse', '--is-inside-work-tree'])]: {
    status: repos.has(root) ? 0 : 128, stdout: repos.has(root) ? 'true\n' : '',
  } })
  const result = git.run(command, args, options)
  expect(options).toEqual({ encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })
  return process.env.PATH === '' ? { ...result, error: { code: 'ENOENT' } } : result
}
function helpers() {
  const manifest = resolve(import.meta.dirname, '../../../../plugin/.claude-plugin/plugin.json')
  files.mkdirSync(resolve(manifest, '..'), { recursive: true })
  files.writeFileSync(manifest, '{"name":"workflow-toolbox","version":"0.1.0"}')
  return moduleSandbox({ 'node:fs': files, 'node:child_process': { spawnSync: run },
    'node:os': { constants, homedir: () => '/fixture/home', tmpdir, userInfo: () => ({ homedir: '/fixture/home' }) } },
  { process, Date: Clock, performance: { now: () => 0 }, console }).load(resolve(import.meta.dirname, '../../../../plugin/bin/wt-lane.mjs'))
}
const windowsImage = (text: string) => (helpers().windowsImage as (text: string) => unknown)(text)
const briefEvidenceLines = (receipt: unknown, upper?: boolean) => (helpers().briefEvidenceLines as (receipt: unknown, upper?: boolean) => unknown)(receipt, upper)
const checkGitWorktree = (root: string) => (helpers().checkGitWorktree as (root: string) => boolean)(root)
const writeLaneStage = (file: string, stage: string, options = {}) => (helpers().writeLaneStage as (file: string, stage: string, options: unknown) => void)(file, stage, options)
const fallbackLauncherIdentity = () => (helpers().fallbackLauncherIdentity as () => unknown)()
const sealedPluginCliEnv = (_root: string, env: Record<string, string>) => env
function spawnSync(command: string, args: string[], options: Record<string, unknown>) {
  expect(command).toBe('git'); expect(args).toEqual(['init', '-q'])
  repos.add(String(options.cwd))
  return { status: 0, stderr: '', stdout: '' }
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

function fixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), 'wt-lane-helpers-'))
  roots.push(root)
  return root
}

function git(cwd: string, ...args: string[]) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: sealedPluginCliEnv(cwd, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }),
  })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}

function captureStderr() {
  const lines: string[] = []
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    lines.push(String(chunk))
    return true
  })
  return lines
}

describe('wt-lane helpers', () => {
  it('normalizes a quoted Windows executable with trailing arguments', () => {
    expect(windowsImage(String.raw`"C:\Program Files\node.exe" --foo`)).toEqual({
      name: 'node',
      path: String.raw`C:\Program Files\node.exe`,
    })
  })

  it('normalizes a bare Windows executable without claiming an absolute path', () => {
    expect(windowsImage('node')).toEqual({ name: 'node', path: null })
  })

  it('accepts a real git worktree without writing to stderr', () => {
    const root = fixtureRoot()
    git(root, 'init', '-q')
    const stderr = captureStderr()

    expect(checkGitWorktree(root)).toBe(true)
    expect(stderr).toEqual([])
  })

  it('rejects a plain directory with the exact remedy', () => {
    const root = fixtureRoot()
    const stderr = captureStderr()

    expect(checkGitWorktree(root)).toBe(false)
    expect(stderr).toEqual([
      `wt-lane: --dir is not inside a git work tree: ${root}\n`,
      'wt-lane: expected a directory inside a git work tree.\n',
      `wt-lane: remedy: git worktree add ${root} <branch>, or pass --allow-no-git for a deliberate non-repo lane.\n`,
    ])
  })

  it('reports when git is unavailable', () => {
    const root = fixtureRoot()
    const stderr = captureStderr()
    const originalPath = process.env.PATH
    process.env.PATH = ''
    try {
      expect(checkGitWorktree(root)).toBe(false)
    } finally {
      process.env.PATH = originalPath
    }
    expect(stderr).toEqual([`wt-lane: git is unavailable; cannot verify --dir: ${root}\n`])
  })

  it('formats lowercase brief evidence in fixed order', () => {
    const receipt = { path: '/tmp/brief.md', age: '3s', heading: '# Brief', sha256: 'abc123' }
    expect(briefEvidenceLines(receipt)).toEqual([
      'brief=/tmp/brief.md',
      'brief_age=3s',
      'brief_heading=# Brief',
      'brief_sha256=abc123',
    ])
  })

  it('formats uppercase brief evidence in fixed order', () => {
    const receipt = { path: '/tmp/brief.md', age: '3s', heading: '# Brief', sha256: 'abc123' }
    expect(briefEvidenceLines(receipt, true)).toEqual([
      'BRIEF_PATH=/tmp/brief.md',
      'BRIEF_AGE=3s',
      'BRIEF_HEADING=# Brief',
      'BRIEF_SHA256=abc123',
    ])
  })

  it('appends a timestamped stage and creates parent directories', () => {
    const file = join(fixtureRoot(), 'nested', 'lane.log')
    writeLaneStage(file, 'running')
    expect(readFileSync(file, 'utf8')).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z stage=running\n$/)
  })

  it('preserves nonce when resetting a lane stage', () => {
    const file = join(fixtureRoot(), 'lane.log')
    writeFileSync(file, 'LANE_NONCE=fixture-nonce\nstale=true\n')
    writeLaneStage(file, 'starting', { reset: true, runId: 'run-123', header: ['owner=pilot'] })

    expect(readFileSync(file, 'utf8')).toMatch(/^LANE_NONCE=fixture-nonce\nLANE_RUN_ID=run-123\nowner=pilot\n\d{4}-\d{2}-\d{2}T.*Z stage=starting\n$/)
  })

  it('drops a non-nonce prefix when resetting a lane stage', () => {
    const file = join(fixtureRoot(), 'lane.log')
    writeFileSync(file, 'stale=true\n')
    writeLaneStage(file, 'starting', { reset: true })

    expect(readFileSync(file, 'utf8')).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z stage=starting\n$/)
  })

  it('starts fresh when resetting a missing lane stage file', () => {
    const file = join(fixtureRoot(), 'missing', 'lane.log')
    writeLaneStage(file, 'starting', { reset: true })

    expect(readFileSync(file, 'utf8')).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z stage=starting\n$/)
  })

  it.skipIf(process.platform === 'win32')('uses the current non-Windows launcher fallback; Windows returns an approximate start time and executable image', () => {
    // The win32 branch cannot be forced without widening the production seam.
    expect(fallbackLauncherIdentity()).toEqual({ argv: process.argv, startTime: null })
  })
})
