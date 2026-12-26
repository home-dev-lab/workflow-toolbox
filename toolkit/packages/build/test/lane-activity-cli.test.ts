import { beforeEach, expect, it } from 'vitest'
import { activityFixture, activityResult } from './helpers/activity-unit-fixture.mjs'
import { inProcessCli } from './helpers/in-process-cli.mjs'
// @ts-expect-error Runtime ESM module.
import * as core from '../../../../plugin/bin/lib/lane-activity-core.mjs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

let fixture: ReturnType<typeof activityFixture>
beforeEach(() => { fixture = activityFixture() })
function run(options: { withStore?: boolean, withLog?: boolean, empty?: boolean } = {}) {
  const worktree = fixture.directory()
  const dataDir = fixture.dataDir({ ...options, worktreePath: options.empty ? fixture.directory() : worktree })
  return activityResult(fixture, ['--worktree', worktree, '--data-dir', dataDir, '--pattern', 'fixture'])
}

it('exits 2 when no --worktree is given', () => {
  expect(activityResult(fixture, ['--pattern', 'anything']).exitCode).toBe(2)
})

it('reports missing worktrees with the exact usage protocol', () => {
  const unavailable = () => { throw Error('usage must not touch a dependency') }
  const result = inProcessCli(new URL('../../../../plugin/bin/wt-lane-activity.mjs', import.meta.url), {
    args: ['--pattern', 'fixture'], modules: { 'node:path': path, 'node:url': { fileURLToPath },
      'node:fs': {}, 'node:os': { homedir: unavailable, platform: () => 'linux' },
      'node:module': { createRequire: () => unavailable }, 'node:child_process': { execFileSync: unavailable },
      './lib/lane-activity-core.mjs': core, './lib/cli-help.mjs': { handleHelpFlag() {} } },
  })
  expect(result.status).toBe(2)
  expect(result.stdout).toBe('')
  expect(result.stderr).toBe('wt-lane-activity: at least one --worktree <abs-path> is required\n')
})

it('names the current sub-task from the log AND reports tokens/model from the store, for a worktree with no live process', () => {
  const result = run(), entry = result.json.worktrees![0]!
  expect(result.exitCode).toBe(0)
  expect(entry).toBeDefined()
  expect(entry.storeReadable).toBe(true)
  expect(entry.session?.tokensInput).toBe(4016)
  expect(entry.session?.tokensTotal).toBe(4039)
  expect(entry.logReadable).toBe(true)
  expect(entry.currentSubTask).toBe('project copy refresh done')
  expect(entry.process.alive).toBe(false)
  expect(entry.stall.verdict).toBe('gone')
})

it('ABSENT store: storeReadable:false with a stated reason, session:null — never a fabricated zero-token session', () => {
  const entry = run({ withStore: false }).json.worktrees?.[0]
  expect(entry?.storeReadable).toBe(false)
  expect(entry?.storeUnreadableReason).toBeTruthy()
  expect(entry?.session).toBeNull()
})

it('UNREADABLE store (present but corrupt): storeReadable:false with a stated reason, never a crash', () => {
  const worktree = fixture.directory(), dataDir = fixture.directory()
  fixture.files.writeFileSync(`${dataDir}/opencode.db`, 'this is not a sqlite file')
  const result = activityResult(fixture, ['--worktree', worktree, '--data-dir', dataDir, '--pattern', 'fixture'])
  expect(result.exitCode).toBe(0)
  expect(result.json.worktrees?.[0]?.storeReadable).toBe(false)
  expect(result.json.worktrees?.[0]?.storeUnreadableReason).toBeTruthy()
  expect(result.json.worktrees?.[0]?.session).toBeNull()
})

it('store present but LOG missing: logReadable:false, currentSubTask:null — store fields still populate independently', () => {
  const entry = run({ withLog: false }).json.worktrees?.[0]
  expect(entry?.logReadable).toBe(false)
  expect(entry?.currentSubTask).toBeNull()
  expect(entry?.storeReadable).toBe(true)
  expect(entry?.session?.tokensInput).toBe(4016)
})

it('BOTH store and log present but EMPTY: readable:true, but session/activity are null, never fabricated', () => {
  const entry = run({ empty: true }).json.worktrees?.[0]
  expect(entry?.storeReadable).toBe(true)
  expect(entry?.session).toBeNull()
  expect(entry?.logReadable).toBe(true)
  expect(entry?.currentSubTask).toBeNull()
  expect(entry?.stall.verdict === 'unknown' || entry?.stall.verdict === 'gone').toBe(true)
})

it('missing explicit data dir: both sources report unreadable with reasons, never silence', () => {
  const result = activityResult(fixture, ['--worktree', fixture.directory(), '--data-dir', '/fixture/missing', '--pattern', 'fixture'])
  const entry = result.json.worktrees?.[0]
  expect(result.exitCode).toBe(0)
  expect(entry?.storeReadable).toBe(false)
  expect(entry?.storeUnreadableReason).toBeTruthy()
  expect(entry?.logReadable).toBe(false)
  expect(entry?.logUnreadableReason).toBeTruthy()
})

it('reports process.alive:true and a non-"gone" stall verdict when a matching process is running in the worktree', () => {
  fixture.alive = true
  const entry = run().json.worktrees?.[0]
  expect(entry?.process.alive).toBe(true)
  expect(entry?.stall.verdict).not.toBe('gone')
})

it('non-linux without --data-dir/OPENCODE_DATA_DIR: dataDirSupported:false with a stated reason, never a guessed path', () => {
  const result = activityResult(fixture, ['--worktree', fixture.directory(), '--pattern', 'fixture'], 'darwin')
  expect(result.json.dataDirSupported).toBe(false)
  expect(result.json.dataDirReason).toBeTruthy()
})
