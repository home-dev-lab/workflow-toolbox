import { hookSandbox } from './helpers/hook-sandbox.js'
import { join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { fixtureKey, fixtureRoot } from './helpers/fixture-path.js'

let sandbox = hookSandbox()
const process = { execPath: '/runtime/node', env: {}, platform: 'linux' }
const tmpdir = () => fixtureRoot
const mkdirSync = (...args: Parameters<typeof sandbox.fs.mkdirSync>) => sandbox.fs.mkdirSync(...args)
const mkdtempSync = (prefix: string) => sandbox.fs.mkdtempSync(prefix)
const readFileSync = (path: string, encoding: string) => String(sandbox.fs.readFileSync(path, encoding))
const rmSync = (...args: Parameters<typeof sandbox.fs.rmSync>) => sandbox.fs.rmSync(...args)
const writeFileSync = (...args: Parameters<typeof sandbox.fs.writeFileSync>) => sandbox.fs.writeFileSync(...args)
const laneHostDir = (tree: string, options: { insideSandbox: boolean; home: string; env: { WT_LANE_HOST_STATE: string } }) =>
  join(options.env.WT_LANE_HOST_STATE, createHash('sha256').update(resolve(tree)).digest('hex').slice(0, 32))

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); sandbox = hookSandbox() })

function fixture(hostCount: number) {
  const root = mkdtempSync(join(tmpdir(), 'watch-read-path-')); roots.push(root)
  const state = join(root, 'host'), work = join(root, 'work'), proc = join(root, 'proc')
  mkdirSync(work); mkdirSync(state, { mode: 0o700 }); mkdirSync(proc)
  for (let i = 0; i < hostCount; i++) {
    const tree = i === 0 ? work : join(root, 'removed', String(i))
    const host = laneHostDir(tree, { insideSandbox: false, home: root, env: { WT_LANE_HOST_STATE: state } })
    const dir = join(host, 'supervision'); mkdirSync(dir, { recursive: true, mode: 0o700 })
    // Deliberately omit markers: a read-only sweep has no reason to publish one.
    writeFileSync(join(dir, '10-20.json'), JSON.stringify({ runId: '10-20', state: 'launch-failed', worktree: tree }))
  }
  const helpers = join(root, 'helpers.json'); writeFileSync(helpers, '[]')
  return { root, state, work, proc, helpers }
}

function preload(f: ReturnType<typeof fixture>) {
  const file = join(f.root, 'preload.mjs'), counts = join(f.root, 'counts.json')
  return { file, counts }
}

function deletedRegistration(f: ReturnType<typeof fixture>) {
  const env = { ...process.env, HOME: f.root, GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  expect(env.GIT_CONFIG_NOSYSTEM).toBe('1')
  const metadata = join(f.work, '.git', 'worktrees', 'deleted')
  mkdirSync(metadata, { recursive: true })
  writeFileSync(join(metadata, 'gitdir'), `${join(f.root, 'removed', '1', '.git')}\n`)
  writeFileSync(join(metadata, 'commondir'), '../..\n')
  writeFileSync(join(metadata, 'HEAD'), 'ref: refs/heads/fixture\n')
}

async function sweep(hostCount: number, deleted = false) {
  const f = fixture(hostCount), seal = preload(f)
  if (deleted) deletedRegistration(f)
  const child = await sweepInProcess(f, deleted)
  expect(child.status, child.stderr).toBe(0)
  expect(child.stderr).not.toContain('sweep failed')
  const counts = JSON.parse(readFileSync(seal.counts, 'utf8')) as { markers: number, listings: number, writes: number }
  expect(counts.writes, 'watcher discovery must never create host directories').toBe(0)
  return counts
}

it('bounds actual sweep marker work by pairs plus history at N and 2N, without writes', async () => {
  const n = await sweep(12), twice = await sweep(24)
  expect(n.listings, 'a sweep lists the state root once, never per pair').toBe(1)
  expect(twice.listings).toBe(n.listings)
  expect(n.markers, 'marker reads are bounded by host history, once per sweep').toBeLessThanOrEqual(12)
  expect(twice.markers, 'doubling history at most doubles marker reads').toBeLessThanOrEqual(24)
})

it('continues the sweep when a registered worktree with supervision records was deleted', async () => {
  expect((await sweep(2, true)).writes).toBe(0)
})

async function sweepInProcess(f: ReturnType<typeof fixture>, deleted: boolean) {
  const start = sandbox.calls.length
  const fs = { ...sandbox.fs,
    readFileSync: (file: string, encoding: unknown) => file === '/proc/self/uid_map' ? '0 0 4294967295\n' : sandbox.fs.readFileSync(file, encoding),
    readdirSync: (file: string, options?: Parameters<typeof sandbox.fs.readdirSync>[1]) => file === '/proc' ? [] : sandbox.fs.readdirSync(file, options),
    mkdirSync: (...args: Parameters<typeof sandbox.fs.mkdirSync>) => { sandbox.calls.push({ method: 'mkdirSync', args }); return sandbox.fs.mkdirSync(...args) },
  }
  const spawnSync = (command: string, args: string[], options: unknown) => {
    expect(command).toBe('git'); expect(args).toEqual(['-C', f.work, 'worktree', 'list', '--porcelain'])
    expect(options).toEqual({ encoding: 'utf8', timeout: 1000 })
    return { status: 0, stdout: `worktree ${f.work}\nHEAD 0123456789abcdef0123456789abcdef01234567\nbranch refs/heads/main\n\n${deleted ? `worktree ${join(f.root, 'removed', '1')}\nHEAD 0123456789abcdef0123456789abcdef01234567\nbranch refs/heads/fixture\nprunable gitdir file points to non-existent location\n\n` : ''}` }
  }
  const result = sandbox.run('wt-lane-orphan-watch.mjs', {}, { WT_LANE_HOST_STATE: f.state,
    WT_LANE_WATCH_TEST_HELPERS: f.helpers }, ['--project', f.work, '--once'], {
    'node:fs': fs, 'node:child_process': { spawnSync },
    'node:os': { homedir: () => f.root, tmpdir: () => '/fixture', userInfo: () => ({ homedir: f.root }) },
  })
  await Promise.resolve(); await Promise.resolve()
  const calls = sandbox.calls.slice(start)
  expect(calls.filter((call) => call.method === 'readFileSync' && fixtureKey(String(call.args[0])).endsWith('/10-20.json')).length,
    'the actual sweep must read supervision records, not just list the root').toBeGreaterThan(0)
  writeFileSync(join(f.root, 'counts.json'), JSON.stringify({
    markers: calls.filter((c) => c.method === 'statSync' && fixtureKey(String(c.args[0])).endsWith('/worktree')).length,
    listings: calls.filter((c) => c.method === 'readdirSync' && c.args[0] === f.state).length,
    writes: calls.filter((c) => c.method === 'mkdirSync' && String(c.args[0]).startsWith(f.state)).length,
  }))
  return result
}
