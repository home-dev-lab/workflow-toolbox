import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
vi.mock('node:os', async (original) => ({ ...await original<typeof import('node:os')>(), tmpdir: (await import('../../../test-support/host-volume.mjs')).hostTmpdir, homedir: () => '/fixture/home' }))
vi.mock('node:fs', async (original) => {
  const { lotSevenFiles } = await import('./helpers/lot-seven-files.js')
  return lotSevenFiles(await original<typeof import('node:fs')>())
})
// @ts-expect-error runtime module
import { fingerprint, sweepModule } from '../../../test-support/worktree-sweep-fixture.mjs'
// @ts-expect-error runtime module
import { createProcfs } from '../../../../plugin/bin/lib/host/procfs.mjs'
// @ts-expect-error runtime module
import * as scanner from '../../../../plugin/bin/lib/worktree-sweep/scan.mjs'
const url = sweepModule('bin/lib/worktree-sweep/trigger.mjs')
const hooks = await import(/* @vite-ignore */ url).catch(() => null)
const workerUrl = sweepModule('bin/lib/worktree-sweep/worker.mjs')
const worker = await import(/* @vite-ignore */ workerUrl).catch(() => null)
const stateUrl = sweepModule('bin/lib/worktree-sweep/state.mjs')
const state = await import(/* @vite-ignore */ stateUrl).catch(() => null)
const roots: string[] = []
beforeEach(() => { vi.useFakeTimers({ now: Date.UTC(2035, 0, 1), toFake: ['Date'] }) })
afterEach(() => {
  vi.restoreAllMocks(); vi.useRealTimers()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'sweep-hooks-')); roots.push(root)
  const project = join(root, 'project'); const procRoot = join(root, 'proc')
  mkdirSync(join(project, '.claude', 'worktrees'), { recursive: true }); mkdirSync(join(procRoot, 'self'), { recursive: true })
  const now = Date.UTC(2035, 0, 1)
  const env = { HOME: root, XDG_STATE_HOME: join(root, 'state'), WT_SWEEP_PROC_ROOT: procRoot }
  return { root, project, env, now, procfs: createProcfs({ root: procRoot, platform: 'linux' }) }
}
function repository(f: ReturnType<typeof setup>) {
  mkdirSync(join(f.project, '.claude', 'worktrees', 'clean'))
}

// Keep the real public worker and native private-directory IO; replace only its scanner and clock.
function reportWorker(project: string, stateDir: string, env: Record<string, string>) {
  const scanProject = vi.spyOn(scanner, 'scanProject').mockImplementation(({ project: selected, env: received }: { project: string; env: Record<string, string> }) => {
    expect(selected).toBe(project); expect(received).toBe(env)
    return { mode: 'report', entries: [{ name: 'clean', verdict: 'KEEP' }] }
  })
  try { worker!.reportWorker(project, stateDir, env); return scanProject.mock.calls.length }
  finally { scanProject.mockRestore() }
}

  it('ships report-mode triggers', () => { expect(hooks).not.toBeNull() })
  it('G24 old report spawns one detached report within a 50ms injected budget', () => {
    const f = setup(); const unref = vi.fn(); const spawn = vi.fn(() => ({ unref, once: vi.fn() }))
    const stat = vi.fn(() => ({ mtimeMs: f.now - 7 * 3600_000 }))
    let elapsed = 0
    const clock = vi.fn(() => f.now + (elapsed += 10))
    const before = clock()
    const result = hooks!.tick({ project: f.project, env: f.env, now: clock(), stat, spawn, claim: () => true, stateDir: f.root })
    expect(result).toBe(true) // An async/await-child implementation returns a Promise here.
    expect(clock() - before).toBeLessThan(50)
    expect(stat).toHaveBeenCalledTimes(1); expect(spawn).toHaveBeenCalledTimes(1)
    expect(spawn.mock.calls[0]).toEqual([process.execPath, [fileURLToPath(new URL('../../../../plugin/bin/lib/worktree-sweep/worker.mjs', import.meta.url)),
      'run', '--mode', 'report', '--project', f.project, '--state', f.root],
    { env: f.env, detached: true, stdio: 'ignore', windowsHide: true }])
    expect(unref).toHaveBeenCalledTimes(1)
  })
  it('G24 recent report or failed exclusive claim spawns nothing', () => {
    const f = setup(); const spawn = vi.fn(() => ({ once: vi.fn(), unref: vi.fn() }))
    hooks!.tick({ project: f.project, env: f.env, now: f.now, stat: () => ({ mtimeMs: f.now }), spawn, stateDir: f.root })
    hooks!.tick({ project: f.project, env: f.env, now: f.now, stat: () => ({ mtimeMs: 0 }), spawn, claim: () => false, stateDir: f.root })
    expect(spawn).not.toHaveBeenCalled()
  })
  it('G21 apply option is refused by the trigger too', () => {
    const f = setup(); const spawn = vi.fn()
    expect(() => hooks!.tick({ project: f.project, env: { ...f.env, WT_WORKTREE_SWEEP_MODE: 'apply' }, now: f.now, spawn, stateDir: f.root })).toThrow('apply is not available')
    expect(spawn).not.toHaveBeenCalled()
  })
  it('refuses trigger state inside the project before spawning', () => {
    const f = setup(); const spawn = vi.fn()
    expect(() => hooks!.tick({ project: f.project, env: f.env, now: f.now, spawn, stateDir: f.project })).toThrow('outside the project')
    expect(spawn).not.toHaveBeenCalled()
  })
  it('G26 the complete background report worker preserves the project too', () => {
    const f = setup(); repository(f); const before = fingerprint(f.project)
    expect(worker).not.toBeNull()
    expect(reportWorker(f.project, f.root, f.env)).toBe(1)
    expect(fingerprint(f.project)).toEqual(before)
    expect(state!.lockHeld(f.root)).toBe(false)
    expect(existsSync(join(f.root, 'last.json')), 'worker must publish last.json').toBe(true)
    const report = JSON.parse(readFileSync(join(f.root, 'last.json'), 'utf8'))
    expect(report).toEqual({ mode: 'report', entries: [{ name: 'clean', verdict: 'KEEP' }] })
  })
  it('the direct worker refuses apply before producing any report or claim', () => {
    const f = setup(); repository(f); const before = fingerprint(f.project)
    expect(() => reportWorker(f.project, f.root, { ...f.env, WT_WORKTREE_SWEEP_MODE: 'apply' })).toThrow('apply is not available')
    expect(existsSync(join(f.root, 'last.json'))).toBe(false)
    expect(state!.lockHeld(f.root)).toBe(false)
    expect(fingerprint(f.project)).toEqual(before)
  })
  it('an existing external claim cannot be stolen by another report worker', () => {
    const f = setup(); const release = state!.claimState(f.project, f.root, f.procfs)
    expect(state!.claimState(f.project, f.root, f.procfs)).toBeNull()
    expect(state!.lockHeld(f.root)).toBe(true)
    release()
    expect(state!.lockHeld(f.root)).toBe(false)
  })
  it('a crashed external claim is retained and named even without a completed report', () => {
    const f = setup(); const dir = state!.externalState(f.project, f.env)
    mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'lock'), JSON.stringify({ pid: 2147483647 }))
    expect(state!.claimState(f.project, dir, f.procfs)).toBeNull()
    expect(hooks!.sessionSummary(f.project, f.env)).toContain('external claim present')
  })
