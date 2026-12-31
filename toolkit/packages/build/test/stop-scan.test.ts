import { appendTo } from '../../../test-support/captured-output.mjs'
import { permissionDenied } from '../../../test-support/filesystem-errors.mjs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
const disk = vi.hoisted(() => new Map<string, string>())
vi.mock('node:fs', async (original) => ({
  ...await original<typeof import('node:fs')>(),
  readFileSync: (file: string) => disk.get(file) || '{}',
  writeFileSync: (file: string, text: string) => disk.set(file, text),
  renameSync: (from: string, to: string) => { disk.set(to, disk.get(from)!); disk.delete(from) },
  mkdirSync: () => {}, readdirSync: () => [], statSync: () => ({ mtimeMs: 0 }),
  existsSync: () => false, realpathSync: (file: string) => file,
}))
// @ts-expect-error shipped JavaScript module
import * as scan from '../../../../plugin/bin/lib/stop-scan.mjs'
// @ts-expect-error shipped JavaScript module
import { stopActivityScan } from '../../../../plugin/bin/lib/stop-activity-scan.mjs'
// @ts-expect-error shipped JavaScript module
import { suiteUmbrellaWorktrees } from '../../../../plugin/bin/lib/lane-live-scan.mjs'

const entry = (name: string) => ({ name, isDirectory: () => false, isFile: () => true })
const now = () => 100
const quiet = { now, readdir: () => [entry('file')], visit: () => {} }
beforeEach(() => disk.clear())

describe('Stop scan regressions', () => {
  it('never calls a multi-turn look idle after an already examined file changes', () => {
    let changed = false
    const options = { now, maxSteps: 2000, readdir: () => Array.from({ length: 2001 }, (_, i) => entry(String(i))) }
    const trees = { status: 'known', worktrees: ['/project'] }
    expect(stopActivityScan(trees, 50, '/state', options)).toBe('bounded')
    changed = true
    const stat = (file: string) => ({ mtimeMs: changed && file === join('/project', '0') ? 100 : 0 })
    expect(stopActivityScan(trees, 50, '/state', { ...options, stat })).toBe('bounded')
  })

  it('reaches a persistent worktree while transient roots change each turn', () => {
    let state = {}, reached = false
    for (let turn = 0; turn < 5; turn++) {
      const result = scan.scanTurn({ ...quiet, roots: ['/first', '/persistent', `/new-${turn}`], state,
        maxSteps: 2, readdir: (dir: string) => dir === '/first' ? [entry('a'), entry('b')] : [entry('file')],
        visit: (file: string) => { if (file === join('/persistent', 'file')) reached = true } })
      state = result.state
    }
    expect(reached).toBe(true)
  })

  it('checks a live log on every turn even when its root is outside the sweep', () => {
    let live = false
    const laneCheck = vi.fn(() => live)
    const trees = { status: 'known', worktrees: ['/first', '/second'] }
    const options = { ...quiet, maxSteps: 1, laneCheck }
    stopActivityScan(trees, 50, '/state', options)
    live = true
    expect(stopActivityScan(trees, 50, '/state', options)).toBe('recent')
    expect(laneCheck).toHaveBeenLastCalledWith(trees, 50)
  })
})

describe('Stop scan session sharing', () => {
  it('finds a late report across short sessions sharing project progress', () => {
    const paths: string[] = []
    for (let session = 0; session < 5; session++) {
      scan.projectScan('/project.scan', { ...quiet, roots: ['/a', '/b', '/reports'], maxSteps: 2,
        visit: appendTo(paths) })
    }
    expect(paths).toContain(join('/reports', 'file'))
  })

  it('preserves a shown report another session recorded before publication', () => {
    disk.set('/seen', JSON.stringify({ '/other.md': { mtime: 20 } }))
    scan.mergeShownReports('/seen', { '/ours.md': { mtime: 10 } })
    expect(JSON.parse(disk.get('/seen')!)).toEqual({ '/ours.md': { mtime: 10 }, '/other.md': { mtime: 20 } })
  })

  it('records an examined report even when its file is older than the one it replaced', () => {
    disk.set('/seen', JSON.stringify({ '/report.md': { mtime: 100, fingerprint: 'first' } }))
    scan.mergeShownReports('/seen', { '/report.md': { mtime: 50, fingerprint: 'moved into place' } })
    expect(JSON.parse(disk.get('/seen')!)).toEqual({ '/report.md': { mtime: 50, fingerprint: 'moved into place' } })
  })

  it('suppresses repeated quiet-project messages across bounded and idle turns', () => {
    expect(scan.decisionActivity('bounded')).toBe(scan.decisionActivity('idle'))
    expect(scan.lessonNotice({ complete: false, fresh: false, session: 'one', file: '/notice' })).toBe(true)
    expect(scan.lessonNotice({ complete: false, fresh: false, session: 'one', file: '/notice' })).toBe(false)
    expect(scan.lessonNotice({ complete: false, fresh: true, session: 'one', file: '/notice' })).toBe(true)
  })

})

describe('Stop scan budget and publication', () => {
  it('counts umbrella enumeration in the budget without an entry cap', () => {
    let tick = 0
    const entries = Array.from({ length: 300 }, (_, i) => ({ ...entry(String(i)), isDirectory: () => true }))
    const readdir = () => { tick = 100; return entries }
    expect(suiteUmbrellaWorktrees('/suite', { readdir, now: () => tick, deadline: 50 }).status).toBe('bounded')
    expect(suiteUmbrellaWorktrees('/suite', { readdir, now, exists: () => true }).worktrees).toHaveLength(300)
  })

  it('skips unreadable directories without calling a completed look bounded', () => {
    const readdir = permissionDenied
    expect(scan.scanTurn({ ...quiet, roots: ['/denied'], readdir }).complete).toBe(true)
  })

  it('starts equally old roots with the newest folder and persists atomic project state', () => {
    const visited: string[] = []
    stopActivityScan({ status: 'known', worktrees: ['/old', '/new'] }, 500, '/state', {
      ...quiet, maxSteps: 1, laneCheck: () => false,
      stat: (file: string) => ({ mtimeMs: file === '/new' ? 10 : 0 }),
      readdir: (file: string) => { visited.push(file); return [entry('file')] },
    })
    expect(visited).toEqual(['/new'])
    expect([...disk.keys()]).toEqual(['/state'])
  })
})
