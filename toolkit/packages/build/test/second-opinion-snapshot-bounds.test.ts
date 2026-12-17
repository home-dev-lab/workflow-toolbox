import { EventEmitter } from 'node:events'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, afterEach, expect, it, vi } from 'vitest'
import { snapshotBoundsFixture } from './helpers/snapshot-bounds-fixture.js'

const sandbox = snapshotBoundsFixture(), { fs } = sandbox
const existsSync = fs.existsSync, lstatSync = fs.lstatSync, mkdirSync = fs.mkdirSync, mkdtempSync = fs.mkdtempSync
const readFileSync = (file: string, encoding: string) => String(fs.readFileSync(file, encoding as BufferEncoding))
const realpathSync = fs.realpathSync, rmSync = fs.rmSync, symlinkSync = fs.symlinkSync, writeFileSync = fs.writeFileSync
const tmpdir = () => sandbox.rootDirectory
afterAll(() => sandbox.dispose())
const process = { platform: globalThis.process.platform }

const withSecondOpinionSnapshot = (options: unknown, run: unknown) => (sandbox.snapshot.withSecondOpinionSnapshot as (options: unknown, run: unknown) => Promise<unknown>)(options, run)
const snapshotBudget = (options: unknown) => (sandbox.budget.snapshotBudget as (options: unknown) => { dispose: () => void; limits: { maxMs: number } })(options)
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'snapshot-bounds-')))
  roots.push(root)
  const repo = join(root, 'repo')
  mkdirSync(repo)
  const request = join(root, 'request.md')
  writeFileSync(request, 'Review ./source.txt')
  writeFileSync(join(repo, 'source.txt'), 'synthetic source')
  return { repo, repoSpelling: repo, request, route: 'opus', out: join(root, 'out.log') }
}

function git(repo: string, ...args: string[]) {
  if (JSON.stringify(args) === '["init","--quiet"]') { sandbox.tracked.set(repo, []); mkdirSync(join(repo, '.git')); return }
  expect(args.slice(0, 2)).toEqual(['add', '--'])
  const names = args.slice(2).flatMap(name => fs.statSync(join(repo, name)).isDirectory()
    ? (fs.readdirSync(join(repo, name)) as string[]).map(child => `${name}/${child}`) : [name])
  sandbox.tracked.get(repo)!.push(...names)
}

function trackedFixture() {
  const f = fixture()
  git(f.repo, 'init', '--quiet')
  writeFileSync(join(f.repo, '.gitignore'), 'bulk/\n')
  git(f.repo, 'add', '--', '.gitignore', 'source.txt')
  mkdirSync(join(f.repo, 'bulk'))
  for (let index = 0; index < 30; index++) writeFileSync(join(f.repo, 'bulk', `${index}.txt`), 'ignored')
  writeFileSync(join(f.repo, 'untracked.txt'), 'not selected')
  writeFileSync(join(f.repo, 'source.txt'), 'working tree edit')
  return f
}

it('skips all untracked bulk and copies tracked working-tree edits within low limits', async () => {
  const f = trackedFixture()
  await withSecondOpinionSnapshot({ ...f, snapshotOptions: { limits: { maxFiles: 3, maxBytes: 50 } } }, async ({ repo }: { repo: string }) => {
    expect(existsSync(join(repo, 'bulk')), 'ignored directory must never enter snapshot').toBe(false)
    expect(existsSync(join(repo, 'untracked.txt'))).toBe(false)
    expect(existsSync(join(repo, '.git'))).toBe(false)
    expect(readFileSync(join(repo, 'source.txt'), 'utf8')).toBe('working tree edit')
  })
  expect(readFileSync(f.out, 'utf8')).toContain('SNAPSHOT_GIT_TRACKED:')
})

it('normalizes git paths for a repository subdirectory including spaces and newlines', async () => {
  const f = trackedFixture()
  const repo = join(f.repo, 'sub directory')
  mkdirSync(repo)
  const name = process.platform === 'win32' ? 'unicode-λ.txt' : 'line\nbreak-λ.txt'
  writeFileSync(join(repo, name), 'nested content')
  git(f.repo, 'add', '--', 'sub directory')
  writeFileSync(f.request, 'Review this repository.')
  await withSecondOpinionSnapshot({ ...f, repo, repoSpelling: repo }, async (options: { repo: string }) => {
    expect(readFileSync(join(options.repo, name), 'utf8')).toBe('nested content')
    expect(existsSync(join(options.repo, 'source.txt'))).toBe(false)
  })
})

it.each([
  ['maxBytes', 1, 'SNAPSHOT_BYTE_LIMIT'],
  ['maxFiles', 1, 'SNAPSHOT_FILE_LIMIT'],
] as const)('refuses a bounded non-git walk exceeding %s', async (bound, limit, reason) => {
  const f = fixture()
  writeFileSync(join(f.repo, 'second.txt'), 'second')
  let ran = false
  await expect(withSecondOpinionSnapshot({ ...f, snapshotOptions: { limits: { [bound]: limit } } }, () => { ran = true })).rejects.toThrow(reason)
  expect(ran).toBe(false)
  expect(readFileSync(f.out, 'utf8')).not.toContain('SNAPSHOT_READY:')
})

it('uses the injected monotonic clock to refuse elapsed-time exhaustion', async () => {
  const f = fixture()
  let ticks = 0
  const snapshotOptions = { now: () => ticks++, limits: { maxMs: 4 } }
  await expect(withSecondOpinionSnapshot({ ...f, snapshotOptions }, () => {})).rejects.toThrow('SNAPSHOT_TIME_LIMIT: 4 ms')
})

it('stops a walk on an injected abort signal and permits a clean retry', async () => {
  const f = fixture()
  const controller = new AbortController()
  let checks = 0
  let walking = false
  const snapshotOptions = {
    git: join(f.repo, 'absent-git'),
    onProgress: (line: string) => { if (line.startsWith('SNAPSHOT_FALLBACK:')) walking = true },
    now: () => { if (walking && ++checks === 5) controller.abort('SIGTERM'); return 0 },
  }
  await expect(withSecondOpinionSnapshot({ ...f, signal: controller.signal, snapshotOptions }, () => {})).rejects.toThrow('SNAPSHOT_ABORTED:')
  await withSecondOpinionSnapshot(f, async ({ repo }: { repo: string }) => {
    expect(readFileSync(join(repo, 'source.txt'), 'utf8')).toBe('synthetic source')
  })
})

it('names the git-unavailable fallback and still enforces its copy limits', async () => {
  const f = fixture()
  const snapshotOptions = { git: join(f.repo, 'absent-git'), limits: { maxBytes: 1 } }
  await expect(withSecondOpinionSnapshot({ ...f, snapshotOptions }, () => {})).rejects.toThrow('SNAPSHOT_BYTE_LIMIT:')
  expect(readFileSync(f.out, 'utf8')).toContain('SNAPSHOT_FALLBACK: git unavailable; bounded filesystem walk')
})

it('uses a bounded fallback successfully when git is absent', async () => {
  const f = fixture()
  await withSecondOpinionSnapshot({ ...f, snapshotOptions: { git: join(f.repo, 'absent-git') } }, async ({ repo }: { repo: string }) => {
    expect(readFileSync(join(repo, 'source.txt'), 'utf8')).toBe('synthetic source')
  })
  expect(readFileSync(f.out, 'utf8')).toContain('SNAPSHOT_FALLBACK: git unavailable')
})

it('applies the byte bound to git-tracked input too', async () => {
  const f = trackedFixture()
  await expect(withSecondOpinionSnapshot({ ...f, snapshotOptions: { limits: { maxBytes: 1 } } }, () => {})).rejects.toThrow('SNAPSHOT_BYTE_LIMIT:')
})

it('omits working-tree deletions and excludes .git at every fallback depth', async () => {
  const f = trackedFixture()
  rmSync(join(f.repo, 'source.txt'))
  writeFileSync(f.request, 'Review this repository.')
  await withSecondOpinionSnapshot(f, async ({ repo }: { repo: string }) => {
    expect(existsSync(join(repo, 'source.txt'))).toBe(false)
  })
  const nonGit = fixture()
  mkdirSync(join(nonGit.repo, 'nested'))
  writeFileSync(join(nonGit.repo, 'nested', '.git'), 'synthetic git pointer')
  await withSecondOpinionSnapshot({ ...nonGit, snapshotOptions: { git: join(nonGit.repo, 'absent-git') } }, async ({ repo }: { repo: string }) => {
    expect(existsSync(join(repo, 'nested', '.git'))).toBe(false)
    expect(existsSync(join(repo, '.git'))).toBe(false)
  })
})

it('rejects an already-aborted snapshot before dispatch', async () => {
  const f = fixture()
  const controller = new AbortController()
  controller.abort('SIGTERM')
  await expect(withSecondOpinionSnapshot({ ...f, signal: controller.signal }, () => {})).rejects.toThrow('SNAPSHOT_ABORTED:')
})

it.skipIf(process.platform === 'win32')('keeps internal relative links and refuses external links', async () => {
  const f = fixture()
  symlinkSync('source.txt', join(f.repo, 'relative-link'))
  await withSecondOpinionSnapshot(f, async ({ repo }: { repo: string }) => {
    expect(readFileSync(join(repo, 'relative-link'), 'utf8')).toBe('synthetic source')
  })
  symlinkSync(f.request, join(f.repo, 'external-link'))
  await expect(withSecondOpinionSnapshot(f, () => {})).rejects.toThrow('symlink escapes snapshot:')
})

it('copies the review input privately and disposes it after the callback', async () => {
  const f = fixture()
  let copied = ''
  await withSecondOpinionSnapshot(f, async (options: { repo: string }) => {
    copied = options.repo
    expect(copied).not.toBe(f.repo)
    expect(readFileSync(join(copied, 'source.txt'), 'utf8')).toBe('synthetic source')
  })
  expect(existsSync(copied)).toBe(false)
})

it.each(['root', 'ancestor'] as const)('refuses missing Git with a .git entry at the %s', async (location) => {
  const f = trackedFixture()
  let repo = f.repo
  if (location === 'ancestor') { repo = join(repo, 'sub'); mkdirSync(repo) }
  let ran = false
  await expect(withSecondOpinionSnapshot({ ...f, repo, repoSpelling: repo, snapshotOptions: { git: join(f.repo, 'absent-git') } }, () => { ran = true })).rejects.toThrow('SNAPSHOT_GIT_UNAVAILABLE:')
  expect(ran).toBe(false)
  expect(readFileSync(f.out, 'utf8')).not.toContain('SNAPSHOT_FALLBACK:')
})

it('refuses a failed Git discovery with an existing gitfile marker', async () => {
  const f = fixture()
  writeFileSync(join(f.repo, '.git'), 'gitdir: missing-private-worktree')
  await expect(withSecondOpinionSnapshot(f, () => {})).rejects.toThrow('SNAPSHOT_GIT_FAILED:')
  expect(readFileSync(f.out, 'utf8')).not.toContain('SNAPSHOT_FALLBACK:')
})

// Exercise private validation and deterministic syscall races without production test hooks.
async function instrumentedModule(name: string, transform: (source: string) => string) {
  return sandbox.instrument(name, transform) as {
    normalizeTrackedPath: (...args: unknown[]) => unknown;
    decodeTrackedPaths: (...args: unknown[]) => unknown;
    copyBoundedSnapshot: (...args: unknown[]) => Promise<unknown>;
    setSpawn: (...args: unknown[]) => void;
    gitCommand: (...args: unknown[]) => Promise<unknown>;
  }
}

it.each(['safe\\..\\..\\secret', 'safe\\..\\.git\\config', 'a\0b', 'a//b', 'a/./b', 'a/../b', 'a/.GiT/config', '/absolute', 'C:/absolute'])('rejects hostile index spelling %j without disclosing it', async (entry) => {
  const { normalizeTrackedPath } = await instrumentedModule('admission-snapshot-git.mjs', source => source + '\nexport { normalizeTrackedPath };')
  expect(() => normalizeTrackedPath(entry, '', 2)).toThrow('SNAPSHOT_GIT_PATH: invalid tracked path (2 entries)')
  try { normalizeTrackedPath(entry, '', 2) } catch (error) { expect((error as Error).message).not.toContain(entry) }
})

it('rejects empty index records instead of silently removing them', async () => {
  const { decodeTrackedPaths } = await instrumentedModule('admission-snapshot-git.mjs', source => source + '\nexport { decodeTrackedPaths };')
  expect(() => decodeTrackedPaths(Buffer.from('source.txt\0\0'))).toThrow('SNAPSHOT_GIT_PATH: invalid tracked path (2 entries)')
})

it.skipIf(process.platform === 'win32')('refuses a native Git index backslash entry before copying', async () => {
  const f = trackedFixture()
  const entry = 'safe\\..\\..\\secret'
  writeFileSync(join(f.repo, entry), 'tracked invalid spelling')
  git(f.repo, 'add', '--', entry)
  let ran = false
  await expect(withSecondOpinionSnapshot(f, () => { ran = true })).rejects.toThrow('SNAPSHOT_GIT_PATH: invalid tracked path (3 entries)')
  expect(ran).toBe(false)
  expect(readFileSync(f.out, 'utf8')).not.toContain(entry)
})

it.skipIf(process.platform === 'win32').each(['leaf', 'parent', 'cached-parent', 'regular'] as const)('refuses %s replacement between inspection and source open', async (race) => {
  const f = trackedFixture()
  const outside = join(f.repo, '..', 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'a'), 'OUTSIDE SECRET')
  writeFileSync(join(outside, 'b'), 'OUTSIDE SECRET')
  const directory = join(f.repo, 'd')
  mkdirSync(directory)
  writeFileSync(join(directory, 'a'), 'inside a')
  writeFileSync(join(directory, 'b'), 'inside b')
  git(f.repo, 'add', '--', 'd')
  const victim = join(directory, race === 'cached-parent' ? 'b' : 'a')
  const action = race === 'parent' || race === 'cached-parent'
    ? `fs.renameSync(${JSON.stringify(directory)}, ${JSON.stringify(directory + '-old')}); fs.symlinkSync(${JSON.stringify(outside)}, ${JSON.stringify(directory)});`
    : `fs.renameSync(file, file + '-old'); ${race === 'regular' ? 'fs.writeFileSync(file, "replaced regular file");' : `fs.symlinkSync(${JSON.stringify(join(outside, 'a'))}, file);`}`
  const { copyBoundedSnapshot } = await instrumentedModule('admission-snapshot-copy.mjs', source =>
    source.replace('mkdir, open,', 'mkdir, open as nativeOpen,') + `
      import fs from 'node:fs';
      async function open(file, ...args) {
        if (file === ${JSON.stringify(victim)}) { ${action} }
        return nativeOpen(file, ...args);
      }`)
  const target = join(f.repo, '..', 'copy'); mkdirSync(target)
  await expect(copyBoundedSnapshot(f.repo, target)).rejects.toThrow('SNAPSHOT_SOURCE_CHANGED:')
  expect(existsSync(join(target, 'd', race === 'cached-parent' ? 'b' : 'a'))).toBe(false)
}, 10_000)

it('refuses when the ready progress callback exhausts the clock budget', async () => {
  const f = fixture()
  let clock = 0
  let ran = false
  const snapshotOptions = { now: () => clock, limits: { maxMs: 10000 }, onProgress: (line: string) => {
    if (line.startsWith('SNAPSHOT_READY:')) clock = 10001
  } }
  await expect(withSecondOpinionSnapshot({ ...f, snapshotOptions }, () => { ran = true })).rejects.toThrow('SNAPSHOT_TIME_LIMIT:')
  expect(ran).toBe(false)
})

async function controlledGit() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => true),
  })
  const module = await instrumentedModule('admission-snapshot-git.mjs', source =>
    source.replace("import { spawn } from 'node:child_process'", 'let spawn; export function setSpawn(value) { spawn = value }') + '\nexport { gitCommand };')
  const spawn = vi.fn(() => child)
  module.setSpawn(spawn)
  return { child, spawn, gitCommand: module.gitCommand }
}

it.each([0, 128])('uses an ordinary private Git config and removes it after exit %i', async code => {
  const { child, spawn, gitCommand } = await controlledGit()
  const budget = snapshotBudget({ now: () => 0 })
  try {
    const operation = gitCommand('synthetic-repo', ['rev-parse'], budget, 'synthetic-git')
    const options = (spawn.mock.calls as unknown as [string, string[], { env: NodeJS.ProcessEnv }][])[0]![2]
    const config = options.env.GIT_CONFIG_GLOBAL!
    expect(lstatSync(config).isFile(), 'Git requires an ordinary file, not a null device').toBe(true)
    expect(readFileSync(config, 'utf8')).toBe('')
    expect(options.env.GIT_CONFIG_NOSYSTEM).toBe('1')
    child.emit('close', code)
    await expect(operation).resolves.toEqual({ code, stdout: Buffer.alloc(0), stderr: '' })
    expect(existsSync(dirname(config)), 'the private config directory must be removed').toBe(false)
  } finally {
    budget.dispose()
    child.stdout.destroy(); child.stderr.destroy()
  }
})

it('removes the private Git config when spawning throws', async () => {
  const { child, spawn, gitCommand } = await controlledGit()
  const budget = snapshotBudget({ now: () => 0 })
  let config = ''
  spawn.mockImplementationOnce((...args: unknown[]) => {
    config = (args[2] as { env: NodeJS.ProcessEnv }).env.GIT_CONFIG_GLOBAL!
    expect(lstatSync(config).isFile()).toBe(true)
    throw new Error('synthetic spawn denied')
  })
  try {
    await expect(gitCommand('synthetic-repo', ['rev-parse'], budget, 'synthetic-git')).rejects.toThrow('synthetic spawn denied')
    expect(existsSync(dirname(config))).toBe(false)
  } finally {
    budget.dispose()
    child.stdout.destroy(); child.stderr.destroy()
  }
})

it.each(['deadline', 'abort', 'listing-limit'] as const)('settles Git %s without waiting for descendant-held pipes', async (failure) => {
  const { child, spawn, gitCommand } = await controlledGit()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const controller = new AbortController()
  const budget = snapshotBudget({ signal: controller.signal, now: () => 0 })
  let result = 'PENDING'
  const observed = gitCommand('synthetic-repo', ['ls-files'], budget, 'synthetic-git')
    .then(() => { result = 'RESOLVED' }, (error: Error) => { result = error.message })
  try {
    expect(spawn).toHaveBeenCalledOnce()
    expect(child.listenerCount('close')).toBe(1) // Collector readiness is synchronous, not a pid-file poll.
    child.emit('exit', 0) // The direct child exited; a descendant still holds both pipes open.
    if (failure === 'abort') controller.abort('test')
    if (failure === 'listing-limit') child.stdout.emit('data', Buffer.alloc(8388609))
    if (failure === 'deadline') for (const expire of sandbox.timers.values()) expire()
    await vi.advanceTimersByTimeAsync(failure === 'deadline' ? budget.limits.maxMs : 0)
    const reason = { deadline: 'SNAPSHOT_TIME_LIMIT:', abort: 'SNAPSHOT_ABORTED:', 'listing-limit': 'SNAPSHOT_GIT_LIST_LIMIT:' }[failure]
    expect(result).toContain(reason)
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(child.stdout.destroyed).toBe(true)
    expect(child.stderr.destroyed).toBe(true)
  } finally {
    child.emit('close', 0) // Release even a broken collector, after the pre-close assertion.
    budget.dispose()
    child.stdout.destroy(); child.stderr.destroy()
    vi.useRealTimers()
    await observed
  }
})

it('waits for Git close, rather than exit, on the successful collection path', async () => {
  const { child, gitCommand } = await controlledGit()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const budget = snapshotBudget({ now: () => 0 })
  let settled = false
  const operation = gitCommand('synthetic-repo', ['ls-files'], budget, 'synthetic-git')
  void operation.then(() => { settled = true })
  try {
    child.stdout.emit('data', Buffer.from('source.txt\0'))
    child.emit('exit', 0)
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toBe(false)
    expect(child.kill).not.toHaveBeenCalled()
    child.emit('close', 0)
    await expect(operation).resolves.toEqual({ code: 0, stdout: Buffer.from('source.txt\0'), stderr: '' })
  } finally {
    budget.dispose()
    child.stdout.destroy(); child.stderr.destroy()
    vi.useRealTimers()
  }
})

it.each([19, 20, 21])('counts UTF-8 bytes at the exact private-file limit %i', async maxBytes => {
  const f = fixture()
  writeFileSync(join(f.repo, 'source.txt'), 'λ'.repeat(10))
  const operation = withSecondOpinionSnapshot({ ...f, snapshotOptions: { limits: { maxBytes } } }, async ({ repo }: { repo: string }) => {
    expect(readFileSync(join(repo, 'source.txt'), 'utf8')).toBe('λλλλλλλλλλ')
  })
  if (maxBytes === 19) await expect(operation).rejects.toThrow('SNAPSHOT_BYTE_LIMIT: 19 bytes')
  else await expect(operation).resolves.toBeUndefined()
})

it('uses native filesystem errors rather than inventing a missing-parent write result', () => {
  const f = fixture()
  expect(() => writeFileSync(join(f.repo, 'missing', 'child'), 'data')).toThrow(expect.objectContaining({ code: 'ENOENT' }))
  expect(readFileSync(join(f.repo, 'source.txt'), 'utf8')).toBe('synthetic source')
})

it('refuses ancestor Git-marker reads outside the private fixture before native IO', async () => {
  const f = fixture()
  writeFileSync(join(f.repo, '.git'), 'gitdir: missing-private-worktree')
  await expect(withSecondOpinionSnapshot(f, () => {})).rejects.toThrow('SNAPSHOT_GIT_FAILED:')
  await expect(withSecondOpinionSnapshot(fixture(), () => {})).resolves.toBeUndefined()
})
