import { posix, win32 } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { fixtureKey } from './helpers/fixture-path.js'
// @ts-expect-error ESM fixture module
import { memoryFiles } from './helpers/memory-files.mjs'
import { activityFixture, activityResult } from './helpers/activity-unit-fixture.mjs'
import { fixtureProcess, probeProcesses, probeResult } from './helpers/probe-unit-fixture.mjs'
import { ownedLaneFixture } from './helpers/owned-lane-unit-fixture.js'
import { lifecycleSandbox } from './helpers/lifecycle-sandbox.js'

afterEach(() => probeProcesses.clear())

it.each([['posix', posix], ['win32', win32]] as const)('%s: memory files share keys across path spellings', (_name, paths) => {
  const files = memoryFiles(paths)
  files.mkdirSync('/fixture/data', { recursive: true })
  files.writeFileSync(paths.join('/fixture/data', 'entry'), 'value')
  expect(files.readFileSync(win32.resolve('/fixture/data/entry'), 'utf8')).toBe('value')
  expect(files.readFileSync(posix.resolve('/fixture/data/entry'), 'utf8')).toBe('value')
})

it.each([['posix', posix], ['win32', win32]] as const)('%s: activity store and log use the resolved worktree identity', (_name, paths) => {
  const f = activityFixture(paths), tree = f.directory(), data = f.dataDir({ worktreePath: tree })
  const entry = activityResult(f, ['--worktree', tree, '--data-dir', data]).json.worktrees![0]!
  expect(entry.storeReadable).toBe(true)
  expect(entry.session?.tokensInput).toBe(4016)
  expect(entry.currentSubTask).toBe('project copy refresh done')
})

it.each([['posix', posix], ['win32', win32]] as const)('%s: probe cwd matches the resolved worktree', (_name, paths) => {
  const { marker } = fixtureProcess('/fixture/worktree/toolkit', paths)
  const entry = probeResult(['--worktree', '/fixture/worktree', '--pattern', marker], false, { paths }).json.worktrees![0]!
  expect(entry.status).toBe('active')
})

it.each([['posix', posix], ['win32', win32]] as const)('%s: owned executable probes retain their full call trace', (_name, paths) => {
  const f = ownedLaneFixture([{ status: 0 }], paths)
  expect(f.prepare('/fixture').executable).toBe('/fixture/opencode')
  expect(f.calls.map(call => call[0])).toEqual(['copy', 'chmod', 'probe'])
})

it.each([['posix', posix], ['win32', win32]] as const)('%s: lifecycle git accepts the virtual cwd identity', (_name, paths) => {
  const f = lifecycleSandbox()
  expect(f.git('git', ['rev-parse', 'HEAD'], { cwd: paths.resolve('/fixture/work') }))
    .toBe('0123456789abcdef0123456789abcdef01234567\n')
})

it.each([['posix', posix], ['win32', win32]] as const)('%s: sweep records have portable suffixes and resolved host keys', (_name, paths) => {
  expect(fixtureKey(paths.resolve('/fixture/work'))).toMatch(/^\/fixture\//)
  expect(fixtureKey(paths.join('/fixture', '10-20.json'))).toBe('/fixture/10-20.json')
  expect(fixtureKey(paths.join('/fixture', 'worktree'))).toBe('/fixture/worktree')
})
