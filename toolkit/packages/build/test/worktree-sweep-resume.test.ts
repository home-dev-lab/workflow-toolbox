import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
// @ts-expect-error runtime module
import { fixture, git, repository, sweepModule } from '../../../test-support/worktree-sweep-fixture.mjs'
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from '../../../test-support/bounded-hook-spawn.mjs'
const sweep = await import(/* @vite-ignore */ sweepModule('bin/lib/worktree-sweep/scan.mjs'))
const worker = await import(/* @vite-ignore */ sweepModule('bin/lib/worktree-sweep/worker.mjs'))
const stateModule = await import(/* @vite-ignore */ sweepModule('bin/lib/worktree-sweep/state.mjs'))
const cli = await import(/* @vite-ignore */ sweepModule('bin/wt-worktree-sweep.mjs'))
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function setup() {
  const project = mkdtempSync(path.join(tmpdir(), 'sweep-resume-')); roots.push(project)
  const source = path.join(project, '.claude', 'worktrees')
  for (const name of ['a', 'b', 'c']) mkdirSync(path.join(source, name), { recursive: true })
  const gitRun = () => ({ status: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git' })
  const procfs = { listProcesses: () => [] }
  const options = { project, mounts: [], hostNamespace: { status: 'known' }, procfs, gitRun, now: 1000 }
  return { project, source, options }
}

function partial(f: ReturnType<typeof setup>, previousState?: unknown, now = 1000) {
  let calls = 0
  return sweep.scanProject({ ...f.options, now, previousState, scanBudgetMs: 5, clock: () => ++calls < 5 ? 0 : 6, entryBudgetMs: 100 })
}

it('resumes unclassified entries before the oldest classified and eventually covers the tail', () => {
  const f = setup(); const first = partial(f)
  expect(first.entries.map((row: { reason: string }) => row.reason)).toEqual(['no-git', 'no-git', 'scan-deadline'])
  const second = partial(f, first.scanState, 2000)
  expect(second.entries.map((row: { name: string }) => row.name)).toEqual(['c', 'a', 'b'])
  const third = partial(f, second.scanState, 3000)
  expect(third.entries[0].name).toBe('b')
  expect(second.scanState.entries).toHaveLength(3)
  expect(second.entries[2]).toMatchObject({ verdict: 'KEEP', reason: 'scan-deadline' })
})

it.each([undefined, {}, { version: 0, entries: [] }, { version: 1, entries: [{}] }])('invalid history scans the full inventory: %j', previousState => {
  const f = setup()
  const report = sweep.scanProject({ ...f.options, previousState })
  expect(report.entries.map((row: { name: string }) => row.name)).toEqual(['a', 'b', 'c'])
  expect(report.entries.every((row: { reason: string }) => row.reason === 'no-git')).toBe(true)
})

it('drops removed entries and prioritises changed identities', () => {
  const f = setup(); const first = sweep.scanProject(f.options)
  rmSync(path.join(f.source, 'a'), { recursive: true })
  writeFileSync(path.join(f.source, 'c', 'new'), 'changed')
  const next = partial(f, first.scanState, 2000)
  expect(next.entries.map((row: { name: string }) => row.name)).toEqual(['c', 'b'])
  expect(next.scanState.entries.some((row: { name: string }) => row.name === 'a')).toBe(false)
})

it('never reuses a verdict when files change without changing the entry directory', () => {
  const f = setup(); const file = path.join(f.source, 'a', 'tracked')
  writeFileSync(file, 'short')
  const first = sweep.scanProject(f.options)
  writeFileSync(file, 'a much longer replacement')
  const next = sweep.scanProject({ ...f.options, previousState: first.scanState })
  expect(next.entries.find((row: { name: string }) => row.name === 'a').bytes).toBe(25)
})

function unfinished(f: ReturnType<typeof setup>, previousState?: unknown, onCheck = () => {}) {
  let time = 0
  const clock = () => { if (time === 3) onCheck(); return time++ }
  return sweep.scanProject({ ...f.options, previousState, scanBudgetMs: 2, entryBudgetMs: 0, clock })
}

it('an unfinished inventory is kept, marked incomplete and recorded only as an attempt', () => {
  const f = setup(); writeFileSync(path.join(f.source, 'a', 'file'), 'bytes')
  const report = unfinished(f)
  expect(report.entries[0]).toMatchObject({ verdict: 'KEEP', bytes: null, scanIncomplete: true })
  expect(report.scanState.entries).toEqual([{ name: 'a', identity: expect.any(String), attemptedAt: 1000 }])
})

it('starts the next run with the other entries after a scan that did not finish', () => {
  const f = setup(); writeFileSync(path.join(f.source, 'a', 'file'), 'bytes')
  const first = unfinished(f)
  const next = unfinished(f, first.scanState)
  expect(next.entries.map((row: { name: string }) => row.name)).toEqual(['b', 'c', 'a'])
})

it('records the attempt when the directory changes during an unfinished scan', () => {
  const f = setup(); writeFileSync(path.join(f.source, 'a', 'file'), 'bytes')
  const first = unfinished(f, undefined, () => writeFileSync(path.join(f.source, 'a', 'late'), 'x'))
  expect(unfinished(f, first.scanState).entries[0].name).toBe('b')
})

it.each([null, 7, 'row', {}, { name: 'c' }, { name: 'c', identity: 'i', attemptedAt: -1 }])('ignores a malformed history row and keeps the others: %j', bad => {
  const f = setup(); const first = sweep.scanProject(f.options)
  const previousState = { ...first.scanState, entries: [bad, first.scanState.entries[0]] }
  const next = sweep.scanProject({ ...f.options, previousState })
  expect(next.entries.map((row: { name: string }) => row.name)).toEqual(['b', 'c', 'a'])
})

it('the manual command still reports when an earlier run left its claim behind', () => {
  const f = fixture(); roots.push(f.root); repository(f)
  const claim = stateModule.claimState(f.project, stateModule.externalState(f.project, f.env))
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  try {
    cli.sweepMain(['run', '--project', f.project], f.env)
    // Only Linux can read mount boundaries; elsewhere the same report says so instead of counting entries.
    expect(write.mock.calls.join('')).toContain(process.platform === 'linux'
      ? 'report only; 1 entries' : `report only; KEEP all (mount boundary unavailable on ${process.platform})`)
  } finally { write.mockRestore(); claim() }
})

it('the worker persists progress across explicit runs and tolerates a cut state file', () => {
  const f = setup(); const state = mkdtempSync(path.join(tmpdir(), 'sweep-state-')); roots.push(state)
  const run = (now: number) => {
    let calls = 0
    return worker.reportWorker(f.project, state, {}, { force: true,
      scanOptions: { ...f.options, now, scanBudgetMs: 5, clock: () => ++calls < 5 ? 0 : 6 } })
  }
  run(1000)
  expect(run(2000).entries[0].name).toBe('c')
  writeFileSync(path.join(state, 'last.json'), '{"scanState":')
  expect(run(3000).entries[0].name).toBe('a')
})

it('rereads a new commit between runs even when the directory identity is unchanged', () => {
  const f = fixture(); roots.push(f.root); const dir = repository(f)
  const options = { ...f.options, mounts: [] }
  const first = sweep.scanProject(options)
  expect(first.entries[0].verdict).toBe('ELIGIBLE (report only)')
  writeFileSync(path.join(dir, 'tracked'), 'new unpreserved commit\n')
  git(dir, f.env, 'add', '.')
  git(dir, f.env, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'new commit')
  const next = sweep.scanProject({ ...options, previousState: first.scanState })
  expect(next.entries[0]).toMatchObject({ verdict: 'KEEP', reason: 'commits not preserved elsewhere' })
})

it('reads a shared repository registry and reachable objects once per run', () => {
  const f = fixture(); roots.push(f.root); const main = repository(f)
  git(main, f.env, 'worktree', 'add', '--detach', '-q', path.join(f.source, 'linked'))
  mkdirSync(path.join(f.source, 'copy.base'))
  writeFileSync(path.join(f.source, 'copy.base', 'tracked'), 'committed\n')
  const calls: string[][] = []
  const gitRun = (cmd: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) => {
    calls.push(args); return spawnSync(cmd, args, options)
  }
  const report = sweep.scanProject({ ...f.options, mounts: [], gitRun })
  expect(calls.filter(args => args.includes('worktree'))).toHaveLength(2)
  expect(calls.filter(args => args.includes('--git-common-dir'))).toHaveLength(1)
  expect(calls.filter(args => args.includes('rev-list'))).toHaveLength(1)
  expect(calls.filter(args => args.includes('--absolute-git-dir'))).toHaveLength(2)
  expect(report.entries.find((row: { name: string }) => row.name === 'copy.base').verdict).toBe('ELIGIBLE (report only)')
})
