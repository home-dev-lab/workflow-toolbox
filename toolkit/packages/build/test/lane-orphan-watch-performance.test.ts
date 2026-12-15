import { files } from '../../../test-support/virtual-file-operations.mjs'
// @ts-expect-error test-only isolated module adapter
import { fixedDate, importPlugin } from '../../../test-support/in-process-plugin.mjs'
const { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } = files
const tmpdir = () => '/virtual/tmp'
const Date = fixedDate()
const process = { platform: 'linux' }
import { posix, win32 } from 'node:path'
const { join } = posix
import { afterEach, expect, it } from 'vitest'
import { isolatedModule } from './helpers/isolated-module.js'
// @ts-expect-error test-only source adapter
import { sourceFunctions } from '../../../test-support/source-functions.mjs'
const { createWatcherRecordReader } = importPlugin(new URL('../../../../plugin/bin/lib/host/lane-watch-records.mjs', import.meta.url))
const { laneHostDir } = importPlugin(new URL('../../../../plugin/bin/lib/host/lane-host-dir.mjs', import.meta.url))
const { createLaneRecordCache } = importPlugin(new URL('../../../../plugin/bin/lib/host/lane-record-cache.mjs', import.meta.url))
const { createExitNoticeStore } = importPlugin(new URL('../../../../plugin/bin/lib/host/lane-exit-store.mjs', import.meta.url))

const roots: string[] = []
// Virtual file stamps and the reader share one fixed epoch.
const later = () => Date.now() + 60_000
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'lane-watch-cache-')); roots.push(root)
  const stateRoot = join(root, 'state'), worktree = join(root, 'work')
  mkdirSync(stateRoot, { mode: 0o700 }); mkdirSync(worktree)
  const hostDir = (work: string) => laneHostDir(work, { env: { WT_LANE_HOST_STATE: stateRoot }, insideSandbox: false, home: root })
  const dir = join(hostDir(worktree), 'supervision'); mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, '10-20.json')
  writeFileSync(file, JSON.stringify({ runId: '10-20', state: 'exited', worktree, childPid: 99 }))
  writeFileSync(join(dir, 'current.json'), JSON.stringify({ runId: '10-20' }))
  return { root, stateRoot, worktree, hostDir, dir, file }
}

function census(hostCount: number) {
  const f = fixture(), calls: string[] = []
  for (let i = 0; i < hostCount; i++) mkdirSync(join(f.stateRoot, i.toString(16).padStart(32, '0')), { recursive: true })
  const readdir = (dir: string, options?: Parameters<typeof readdirSync>[1]) => {
    calls.push(dir)
    return readdirSync(dir, options as undefined)
  }
  const reader = createWatcherRecordReader({ hostDir: f.hostDir, readdir })
  expect(reader.read([f.worktree])).toHaveLength(1)
  expect(calls.filter((dir) => dir === f.stateRoot), 'a sweep lists the state root once, never per pair').toHaveLength(1)
  return calls.length
}

it('keeps sweep listings independent of host-history growth at N and 2N', () => {
  const small = census(20), large = census(40)
  expect(small, 'the injected listing seam observes actual work').toBeGreaterThan(0)
  expect(large, 'doubling historical host dirs must not multiply pair work').toBe(small)
})

it('reads slots without creating host markers or directories, including deleted worktrees', () => {
  const f = fixture(); rmSync(f.worktree, { recursive: true })
  const reader = createWatcherRecordReader({ hostDir: f.hostDir })
  expect(reader.read([f.worktree]), 'deleted registered worktree must not abort record discovery').toHaveLength(1)
  expect(readdirSync(f.hostDir(f.worktree))).toEqual(['supervision'])
  expect(reader.read([join(f.root, 'missing')])).toEqual([])
})

it('reuses parsed records, skips only proven terminal children, and invalidates in-place writes', () => {
  const f = fixture(); let reads = 0
  const readFile = (file: string, encoding: BufferEncoding) => { reads++; return readFileSync(file, encoding) }
  const reader = createWatcherRecordReader({ hostDir: f.hostDir, readFile, now: later })
  const [record] = reader.read([f.worktree]); const firstReads = reads
  reader.settle(record, { child: 'running' })
  expect(reader.read([f.worktree])).toEqual([record])
  reader.settle(record, { child: 'gone' })
  expect(reader.read([f.worktree]), 'settled terminal records leave the warm sweep').toEqual([])
  expect(reads, 'unchanged JSON is not read or parsed again').toBe(firstReads)
  expect(reader.read([f.worktree], { includeSettled: true })).toEqual([record])
  writeFileSync(f.file, JSON.stringify({ ...record, state: 'running' }))
  const rewritten = new Date(2_000_000_000_000); utimesSync(f.file, rewritten, rewritten)
  expect(reader.read([f.worktree])[0].state).toBe('running')
})

it('does not cache active or uncertain terminal verdicts and notices new and removed runs', () => {
  const f = fixture(), reader = createWatcherRecordReader({ hostDir: f.hostDir })
  const [record] = reader.read([f.worktree])
  reader.settle(record, { child: 'unknown' })
  expect(reader.read([f.worktree])).toHaveLength(1)
  const next = join(f.dir, '30-40.json'); writeFileSync(next, JSON.stringify({ runId: '30-40', state: 'running' }))
  expect(reader.read([f.worktree])).toHaveLength(2)
  rmSync(f.file)
  expect(reader.read([f.worktree]).map((entry: { runId: string }) => entry.runId)).toEqual(['30-40'])
})

it('checks child record stamps even when the parent directory stamp has not changed', () => {
  const f = fixture(), cache = createLaneRecordCache({ now: later })
  const before = statSync(f.dir).mtimeMs
  cache.entries(f.dir); cache.read(f.file)
  writeFileSync(f.file, JSON.stringify({ runId: '10-20', state: 'running' }))
  expect(statSync(f.dir).mtimeMs).toBe(before)
  expect(cache.read(f.file).record.state, 'in-place completion updates cannot hide behind directory mtime').toBe('running')
})

it('skips unchanged host listings and JSON while still yielding records for fresh liveness checks', () => {
  const f = fixture(); let listings = 0, reads = 0
  const store = createExitNoticeStore({ now: later,
    readdir: (dir: string, options: undefined) => { listings++; return readdirSync(dir, options) },
    readFile: (file: string, encoding: BufferEncoding) => { reads++; return readFileSync(file, encoding) },
  })
  const report = (file: string, error: Error) => { throw new Error(`${file}: ${error.message}`) }
  expect([...store.records(f.stateRoot, 0, report)]).toHaveLength(1)
  const cold = { listings, reads }
  expect([...store.records(f.stateRoot, 0, report)], 'active records remain available for reclassification').toHaveLength(1)
  expect({ listings, reads }, 'warm exit scan reuses unchanged directory names and parsed JSON').toEqual(cold)
  writeFileSync(f.file, JSON.stringify({ runId: '10-20', state: 'running' }))
  expect([...store.records(f.stateRoot, 0, report)][0].record.state).toBe('running')
})

it('never opens a record whose modification time is older than the cutoff', () => {
  const f = fixture(); let opened = 0
  const cache = createLaneRecordCache({ readFile: (file: string, encoding: BufferEncoding) => { opened++; return readFileSync(file, encoding) } })
  writeFileSync(f.file, JSON.stringify({ runId: '10-20', state: 'exited' }))
  const old = new Date(Date.now() - 60_000); utimesSync(f.file, old, old)
  expect(cache.read(f.file, Date.now() - 1000), 'an expired record is skipped').toBeNull()
  expect(opened, 'an expired record may be unreadable, so it is never opened').toBe(0)
  expect(cache.read(f.file, 0).record.runId).toBe('10-20')
  expect(opened).toBe(1)
})

it('re-lists a directory and re-reads a record whose stamps are inside the racy window', () => {
  let lists = 0, reads = 0, clock = 10_000
  const info = { dev: 1, ino: 2, size: 3, mtimeMs: 9_000, ctimeMs: 9_000 }
  const cache = createLaneRecordCache({ now: () => clock, stat: () => info,
    readdir: () => { lists++; return ['1-2.json'] }, readFile: () => { reads++; return '{"runId":"1-2"}' } })
  cache.entries('/d'); cache.entries('/d'); cache.read('/d/1-2.json'); cache.read('/d/1-2.json')
  expect({ lists, reads }, 'a stamp one second old may hide a change made in the same tick').toEqual({ lists: 2, reads: 2 })
  clock = 12_000; cache.entries('/d'); cache.read('/d/1-2.json'); cache.entries('/d'); cache.read('/d/1-2.json')
  expect({ lists, reads }, 'a stamp older than the window is read once more, then reused').toEqual({ lists: 3, reads: 3 })
})

it('forgets a record whose stat failed, so an identical re-creation is parsed and classified again', () => {
  let present = true, reads = 0
  const info = { dev: 1, ino: 2, size: 3, mtimeMs: 1, ctimeMs: 1 }
  const cache = createLaneRecordCache({ now: () => 60_000, readFile: () => { reads++; return '{"runId":"1-2","state":"exited"}' },
    stat: () => { if (!present) throw Object.assign(new Error('gone'), { code: 'ENOENT' }); return info } })
  cache.read('/d/1-2.json').settled = true
  present = false; expect(() => cache.read('/d/1-2.json')).toThrow('gone')
  present = true; const again = cache.read('/d/1-2.json')
  expect(reads, 'the re-created record is parsed again').toBe(2)
  expect(again.settled, 'the earlier settled verdict does not survive the deletion').toBe(false)
})

it.skipIf(process.platform === 'win32')('refuses host state another user could write, as the writer does', () => {
  const f = fixture(), reader = createWatcherRecordReader({ hostDir: f.hostDir })
  chmodSync(f.hostDir(f.worktree), 0o770)
  expect(() => reader.read([f.worktree]), 'a group-writable host directory').toThrow('not privately owned')
  chmodSync(f.hostDir(f.worktree), 0o700); chmodSync(f.stateRoot, 0o777)
  expect(() => reader.read([f.worktree]), 'a world-writable state root').toThrow('not privately owned')
  chmodSync(f.stateRoot, 0o700)
  expect(reader.read([f.worktree])).toHaveLength(1)
})

it('refuses a state root inside a swept worktree or a marked lane worktree', () => {
  const f = fixture()
  expect(() => createWatcherRecordReader({ hostDir: f.hostDir }).read([f.root]), 'swept worktree').toThrow('inside a lane worktree')
  const own = f.hostDir(f.worktree)
  const marker = (file: string) => (file === join(own, 'worktree') ? f.root : null)
  expect(() => createWatcherRecordReader({ hostDir: f.hostDir, marker }).read([f.worktree]), 'marked worktree').toThrow('inside a lane worktree')
})

async function windowsHostReader() {
  const adapter = new URL('../../../test-support/in-process-plugin.mjs', import.meta.url)
  const { virtualPath } = await import('../../../test-support/virtual-path.mjs')
  const { builtin } = sourceFunctions(adapter, ['builtin', 'contextPath'], {
    virtualPath: (cwd: () => string, root: string) => virtualPath(cwd, root, win32), pluginRoot: '',
  })
  const path = builtin('path', { process: { cwd: () => '/virtual' } })
  const reader = await isolatedModule(new URL('../../../../plugin/bin/lib/host/lane-watch-records.mjs', import.meta.url), {
    'node:path': path, 'node:fs': files,
    './lane-host-dir.mjs': { laneHostDir }, './lane-record-cache.mjs': { createLaneRecordCache },
  }, { process: { platform: 'linux', getuid: () => 1000 } }) as { createWatcherRecordReader: typeof createWatcherRecordReader }
  return { ...reader, path }
}

it('lists the exact virtual state root when the host path module is win32', async () => {
  const f = fixture(), calls: string[] = []
  const { createWatcherRecordReader: create, path } = await windowsHostReader()
  const hostDir = (work: string) => path.join(path.resolve(f.stateRoot), posix.basename(f.hostDir(work)))
  const reader = create({ hostDir, readdir: (dir: string, options: undefined) => {
    calls.push(dir); return readdirSync(dir, options)
  } })
  reader.read([f.worktree])
  expect(calls.filter(dir => dir === f.stateRoot), 'a Windows host must list the POSIX virtual root').toHaveLength(1)
})

it('recognizes virtual worktree markers when the host path module is win32', async () => {
  const f = fixture(), own = f.hostDir(f.worktree)
  const { createWatcherRecordReader: create } = await windowsHostReader()
  const marker = (file: string) => file === join(own, 'worktree') ? f.root : null
  expect(() => create({ hostDir: f.hostDir, marker }).read([f.worktree]), 'Windows host must preserve the virtual marker path')
    .toThrow('inside a lane worktree')
})
