import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { POSIX_STALENESS } from './helpers/suite-lock-platform.js'
import { acquireTestSuiteLock as acquireSuiteLock, suiteLockEnv as isolatedEnv } from './helpers/suite-lock-env.js'
// @ts-expect-error runtime JavaScript under plugin/
import { LIGHT_BYPASS_MAX_GRANTS, formatSuiteLockHolder, lightRunCommand, operatorReleaseSuiteLock, readSuiteLock, releaseSuiteLock } from '../../../../plugin/bin/lib/suite-lock.mjs'
// @ts-expect-error runtime JavaScript under plugin/
import { ensureLightCounter, putLockBack, readLightCounter, recordLightGrant, removeTicket, takeTicket } from '../../../../plugin/bin/lib/host/suite-lock-queue.mjs'
// @ts-expect-error runtime JavaScript under plugin/
import { currentPidNamespace } from '../../../../plugin/bin/lib/host/pid-namespace.mjs'
// @ts-expect-error runtime JavaScript under toolkit/test-support/
import { suiteLeaseArgvForProject, suiteLeaseClassFor, suiteLeaseClassForProject } from '../../../test-support/suite-lease.global-setup.mjs'

// The lock samples its own process tree (`getconf`, on a zero-delay timer) and names the project with git. No case here
// is about either, so both answer from memory; suite-lock-resources and suite-lock-rank tests cover their behaviour.
vi.mock('../../../../plugin/bin/lib/host/suite-lock-resources.mjs', async (original) => ({
  ...await original<object>(), startSuiteResourceSampler: () => undefined,
}))
vi.mock('../../../../plugin/bin/lib/host/suite-lock-project.mjs', () => ({ defaultSuiteLockProject: () => 'fixture' }))

// The in-process cases of suite-lock priority: light, release and older-client ordering, counters, reclaim and the
// package-script classification, each against a private temporary root. Every case runs on a fake clock (Date and
// timers), and every wait advances it; no case starts a process or opens a socket. The cases that run the lock CLI,
// the suite-lease wrapper, a broker socket or a git-archived older client are in suite-lock-priority.integration.test.ts.
// The fake clock starts at Vitest's own start (the current instant), never at a fixture literal: the kernel stamps
// lock.d and queue mtimes with real time, and the lock compares those stamps with Date. No outcome depends on the value.
// The bounded-spawn timeout (30 s) the budgets below were always computed from, kept as a literal here.
const HOOK_SPAWN_TIMEOUT_MS = 30_000
// Two sequential status commands, plus cleanup after containment.
const CONTAINMENT_TEST_BUDGET_MS = HOOK_SPAWN_TIMEOUT_MS * 2 + 5000
const MIXED_CROWD_WAIT_S = 60
const MIXED_CROWD_TEST_BUDGET_MS = MIXED_CROWD_WAIT_S * 1000 + 5000
// Each queue publication may consume a full witness ceiling; allow one more for draining waiters.
function priorityFixtureBudget(witnesses: number) {
  return HOOK_SPAWN_TIMEOUT_MS * (witnesses + 1) + 5000
}

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
it('rejects invalid declared size and project before queueing', async () => {
  const moduleUrl = new URL('../../../../plugin/bin/lib/suite-lock-priority.mjs', import.meta.url).href
  const { suiteLockRankOptions } = await import(moduleUrl)
  expect(() => suiteLockRankOptions({ size: 'XS' }, {})).toThrow('size must be S, M or L')
  expect(() => suiteLockRankOptions({ project: 'forged\nline' }, {})).toThrow('without controls')
})
const roots: string[] = []

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] }) })
afterEach(() => {
  vi.useRealTimers()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
// The fake clock's current reading, for fixture timestamps.
const fakeNow = () => vi.getMockedSystemTime()!.getTime()
const fakeIso = () => new Date(fakeNow()).toISOString()

const tempRoot = () => { const root = mkdtempSync(join(tmpdir(), 'wt-lock-priority-')); roots.push(root); return root }
const records = (root: string) => (existsSync(join(root, 'queue.d')) ? readdirSync(join(root, 'queue.d')).filter((name) => name.endsWith('.json')).sort() : [])
const readRecord = (root: string, name: string) => JSON.parse(readFileSync(join(root, 'queue.d', name), 'utf8')) as { light?: boolean }

// Advances the fake clock in 20 ms steps until `predicate` holds; the bound is fake time, as the real-time bound was.
async function waitFor(predicate: () => boolean, timeoutMs = 15_000) {
  for (let elapsed = 0; !predicate(); elapsed += 20) {
    if (elapsed >= timeoutMs) throw new Error('timed out waiting for fixture state')
    await vi.advanceTimersByTimeAsync(20)
  }
}
// Advances the fake clock until `pending` settles, then returns it (60 s fake-time bound, the longest waitS here).
async function settle<T>(pending: T): Promise<Awaited<T>> {
  let settled = false
  void Promise.resolve(pending).then(() => { settled = true }, () => { settled = true })
  await waitFor(() => settled, 60_000)
  return await pending
}

const yieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

// One in-process acquirer on a temp root: records its name when it acquires, then releases.
function waiter(root: string, name: string, order: string[], options: Record<string, unknown> = {}) {
  return acquireSuiteLock({ root, env: isolatedEnv(root), pollMs: 20, waitS: 30, argv: [name], ...options }).then((lease: { holder: unknown }) => {
    order.push(name)
    releaseSuiteLock(lease, { served: true })
  })
}

describe('suite lock priority for light runs: order only, one holder at a time', () => {
  registerLightOrderingBasics()
  registerLightBypassBound()
  registerMixedCrowdAndTickets()
  registerLightClassification()
  registerVitestClassification()
})

function registerLightOrderingBasics() {
  it('T1 gives a light waiter the lock before exclusive waiters queued earlier', async () => {
    const root = tempRoot()
    const holder = await acquireSuiteLock({ root, argv: ['H'] })
    const order: string[] = []
    const all: Array<Promise<void>> = []
    all.push(waiter(root, 'E1', order)); await waitFor(() => records(root).length === 1)
    all.push(waiter(root, 'E2', order)); await waitFor(() => records(root).length === 2)
    all.push(waiter(root, 'L', order, { light: true })); await waitFor(() => records(root).length === 3)
    releaseSuiteLock(holder)
    await settle(Promise.all(all))
    expect(order).toEqual(['L', 'E1', 'E2'])
  }, priorityFixtureBudget(3))

  it('T2 serves an exclusive waiter once it has been passed by the bound of light leases, before the next light', async () => {
    const root = tempRoot()
    const holder = await acquireSuiteLock({ root, argv: ['H'] })
    const order: string[] = []
    const all: Array<Promise<void>> = []
    all.push(waiter(root, 'E1', order)); await waitFor(() => records(root).length === 1)
    for (let index = 1; index <= LIGHT_BYPASS_MAX_GRANTS + 1; index += 1) {
      all.push(waiter(root, `L${index}`, order, { light: true })); await waitFor(() => records(root).length === index + 1)
    }
    releaseSuiteLock(holder)
    await settle(Promise.all(all))
    const lights = Array.from({ length: LIGHT_BYPASS_MAX_GRANTS }, (_, index) => `L${index + 1}`)
    expect(order).toEqual([...lights, 'E1', `L${LIGHT_BYPASS_MAX_GRANTS + 1}`])
    const onDisk = readFileSync(join(root, 'light-grants'), 'utf8').trim()
    expect(onDisk.startsWith('{') ? (JSON.parse(onDisk) as { grants: number }).grants : Number(onDisk), 'every light grant is counted').toBe(LIGHT_BYPASS_MAX_GRANTS + 1)
  }, priorityFixtureBudget(LIGHT_BYPASS_MAX_GRANTS + 2))

  // Fence, not a lock: it pins the constant's value, it does not exercise the bound (T2 does).
}

function registerLightBypassBound() {
  it('T2b bounds the bypass at eight light leases', () => {
    expect(LIGHT_BYPASS_MAX_GRANTS).toBe(8)
  })

  it('T2c never lets a light run pass an exclusive ticket that carries no grant count (an older client)', async () => {
    const seed = (root: string, record: Record<string, unknown>) => {
      mkdirSync(join(root, 'queue.d'), { recursive: true })
      const queue = join(root, 'queue.d'); const name = String(1).padStart(16, '0')
      writeFileSync(join(queue, `${name}.ticket`), '')
      writeFileSync(join(queue, `${name}.json`), JSON.stringify({ pid: process.pid, argv: ['old'], cwd: '/', startedAt: fakeIso(), platform: process.platform, pidNamespace: null, startTime: null, ...record }))
    }
    const outcome = (root: string) => acquireSuiteLock({ root, light: true, waitS: 0.3, pollMs: 10 }).then(
      (lease: { holder: unknown }) => { releaseSuiteLock(lease); return 'acquired' },
      (error: { code?: string }) => error.code,
    )
    const old = tempRoot(); seed(old, {})
    expect(await settle(outcome(old)), 'no lightGrantsAtQueue: never passed').toBe('WT_SUITE_LOCK_TIMEOUT')
    const current = tempRoot(); mkdirSync(current, { recursive: true }); seed(current, { lightGrantsAtQueue: 0, lightGrantsGeneration: ensureLightCounter(current).generation })
    expect(await settle(outcome(current)), 'control: a ticket that carries the count is passed').toBe('acquired')
  }, 10_000)
}

function registerMixedCrowdAndTickets() {
  it('T3 never runs a mixed crowd of light and exclusive acquirers at once, and all of them acquire', async () => {
    const root = tempRoot()
    let inside = 0
    let peak = 0
    const finished: string[] = []
    const run = async (name: string, light: boolean) => {
      const lease = await acquireSuiteLock({ root, pollMs: 20, waitS: MIXED_CROWD_WAIT_S, argv: [name], ...(light ? { light: true } : {}) })
      inside += 1; peak = Math.max(peak, inside)
      expect(readSuiteLock({ root }).holder.leaseId, `${name} must be the recorded holder while inside`).toBe(lease.holder.leaseId)
      for (let turn = 0; turn < 5; turn += 1) await yieldTurn()
      inside -= 1
      finished.push(name)
      releaseSuiteLock(lease)
    }
    const names = ['L1', 'E1', 'L2', 'E2', 'L3', 'E3']
    await settle(Promise.all(names.map((name) => run(name, name.startsWith('L')))))
    expect(peak).toBe(1)
    expect([...finished].sort()).toEqual([...names].sort())
  }, MIXED_CROWD_TEST_BUDGET_MS)


  // A lane `vitest run <file>` is exclusive on purpose: Vitest filters by substring (a.test.ts selects pkg1/a.test.ts ... pkgN/a.test.ts)
  // and the resolved config can enable coverage, so argv cannot bound the selection.
}

function registerLightClassification() {
  it('T5a classifies the small explicit table of light commands for lane runners', () => {
    for (const argv of [['pnpm', 'typecheck'], ['pnpm', 'run', 'typecheck'], ['pnpm', 'lint'], ['npm', 'run', 'quality'], ['pnpm', 'quality'], ['pnpm', '-r', 'typecheck'], ['npm', 'typecheck']]) {
      expect(lightRunCommand(argv), argv.join(' ')).toBe(true)
    }
    for (const argv of [['pnpm', 'test'], ['pnpm', 'run', 'test'], ['pnpm', 'typecheck', '--force'], ['node', 'x.mjs'], ['pnpm', '-r', 'test'], [], ['pnpm', 'quality:coverage'], ['pnpm', 'vitest', 'run', 'a.test.ts'], ['pnpm', 'exec', 'vitest', 'run', 'a.test.ts', 'b/c.spec.mts'], ['npx', 'vitest', 'run', 'packages/build/test/x.test.ts'], ['pnpm', 'vitest', 'run'], ['pnpm', 'vitest', 'run', 'packages/build/test'], ['pnpm', 'vitest', 'run', '--coverage', 'a.test.ts'], ['pnpm', 'vitest', 'run', 'a.test.ts', '--coverage'], ['pnpm', 'vitest', 'run', '*.test.ts'], ['pnpm', 'vitest', 'run', ...Array.from({ length: 9 }, (_, i) => `${i}.test.ts`)], ['pnpm', 'vitest', 'a.test.ts'], ['pnpm', 'vitest', 'run', 'a.test.ts', '-t', 'x']]) {
      expect(lightRunCommand(argv), argv.join(' ')).toBe(false)
    }
  })


  it('T6 classifies a Vitest run as light only for one to eight selected files without coverage', () => {
    expect(suiteLeaseClassFor({ paths: ['a.test.ts'], coverageEnabled: false })).toBe('light')
    expect(suiteLeaseClassFor({ paths: Array.from({ length: 8 }, (_, i) => `${i}.test.ts`), coverageEnabled: false })).toBe('light')
    expect(suiteLeaseClassFor({ paths: [], coverageEnabled: false })).toBe('exclusive')
    expect(suiteLeaseClassFor({ paths: Array.from({ length: 9 }, (_, i) => `${i}.test.ts`), coverageEnabled: false })).toBe('exclusive')
    expect(suiteLeaseClassFor({ paths: ['a.test.ts'], coverageEnabled: true })).toBe('exclusive')
    expect(suiteLeaseClassFor({ paths: undefined, coverageEnabled: false })).toBe('exclusive')
    expect(suiteLeaseClassFor({ paths: ['a.test.ts'], coverageEnabled: undefined }), 'unknown coverage state fails closed').toBe('exclusive')
  })
}

function registerVitestClassification() {
  it('T6b classifies a project object fail-closed: missing getPaths, unknown coverage, a throwing reader', () => {
    const project = (state: unknown, coverage: unknown) => ({ vitest: { state, config: { coverage } } })
    expect(suiteLeaseClassForProject(project({ getPaths: () => ['a.test.ts'] }, { enabled: false }))).toBe('light')
    expect(suiteLeaseClassForProject(project({}, { enabled: false })), 'missing getPaths').toBe('exclusive')
    expect(suiteLeaseClassForProject(project({ getPaths: () => ['a.test.ts'] }, undefined)), 'unknown coverage').toBe('exclusive')
    expect(suiteLeaseClassForProject(project({ getPaths: () => { throw new Error('boom') } }, { enabled: false })), 'a throwing reader').toBe('exclusive')
    expect(suiteLeaseClassForProject(undefined)).toBe('exclusive')
  })

  it('T6c labels the holder with the resolved files, or their count past eight, never a bare vitest run', () => {
    const project = (paths: unknown, root = '/r') => ({ vitest: { state: { getPaths: () => paths }, config: { root } } })
    expect(suiteLeaseArgvForProject(project(['/r/a.test.ts', '/r/pkg/b.test.ts']))).toEqual(['vitest', 'run', 'a.test.ts', 'pkg/b.test.ts'])
    expect(suiteLeaseArgvForProject(project(Array.from({ length: 9 }, (_, i) => `/r/${i}.test.ts`)))).toEqual(['vitest', 'run', '(9 files)'])
    expect(suiteLeaseArgvForProject(project(['/elsewhere/x.test.ts'])), 'a path outside the root stays absolute').toEqual(['vitest', 'run', '/elsewhere/x.test.ts'])
    expect(suiteLeaseArgvForProject(project([])), 'nothing resolved').toEqual(['vitest', 'run'])
    expect(suiteLeaseArgvForProject({ vitest: { state: { getPaths: () => { throw new Error('boom') } } } }), 'a throwing reader').toEqual(['vitest', 'run'])
    expect(suiteLeaseArgvForProject(undefined)).toEqual(['vitest', 'run'])
  })
}





describe('release priority', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  registerReleaseOrdering()
  registerReleaseTicketFields()
  registerReleaseAcquisitionSeam()
  registerReleaseHeadProgress()
  registerReleaseHolderHandover()
  registerReleaseArrivalBudget()
  registerReleaseValidation()
  registerReleaseDisplay()
})


function registerReleaseOrdering() {
  it('A6b serves every queued release before ordinary tickets without creating release state', async () => {
    const root = tempRoot(); const holder = await acquireSuiteLock({ root, env: isolatedEnv(root) })
    const order: string[] = []; const all = [waiter(root, 'E', order), waiter(root, 'L', order, { light: true })]
    await waitFor(() => records(root).length === 2)
    for (let index = 1; index <= 5; index += 1) {
      all.push(waiter(root, `R${index}`, order, { priority: 'release' }))
      await waitFor(() => records(root).length === index + 2)
    }
    releaseSuiteLock(holder); await settle(Promise.all(all))
    expect(order, 'release priority has no per-waiter bypass bound').toEqual(['R1', 'R2', 'R3', 'R4', 'R5', 'L', 'E'])
    expect(readdirSync(root).sort(), 'release admissions add no release-specific state; ordinary tickets record counters and completed exclusive project turns').toEqual(['admissions', 'journal.jsonl', 'light-grants', 'p0-grants', 'project-turns', 'queue.d', 'turn-seq'])
    expect(readLightCounter(root).grants).toBe(1)
  }, priorityFixtureBudget(6))

  it('R1 serves a later release before light and exclusive tickets without counting a light grant', async () => {
    const root = tempRoot(); const holder = await acquireSuiteLock({ root })
    const order: string[] = []; const all: Promise<void>[] = []
    all.push(waiter(root, 'E1', order)); await waitFor(() => records(root).length === 1)
    all.push(waiter(root, 'E2', order)); await waitFor(() => records(root).length === 2)
    all.push(waiter(root, 'L1', order, { light: true })); await waitFor(() => records(root).length === 3)
    all.push(waiter(root, 'R', order, { priority: 'release' })); await waitFor(() => records(root).length === 4)
    releaseSuiteLock(holder); await settle(Promise.all(all))
    expect(order).toEqual(['R', 'L1', 'E1', 'E2'])
    expect(readLightCounter(root).grants).toBe(1)
  }, priorityFixtureBudget(4))

  it('R2 orders releases by ticket number before an earlier exclusive', async () => {
    const root = tempRoot(); const holder = await acquireSuiteLock({ root })
    const order: string[] = []; const all: Promise<void>[] = []
    all.push(waiter(root, 'E', order)); await waitFor(() => records(root).length === 1)
    all.push(waiter(root, 'R1', order, { priority: 'release' })); await waitFor(() => records(root).length === 2)
    all.push(waiter(root, 'R2', order, { priority: 'release' })); await waitFor(() => records(root).length === 3)
    releaseSuiteLock(holder); await settle(Promise.all(all))
    expect(order).toEqual(['R1', 'R2', 'E'])
  }, priorityFixtureBudget(3))

}

function registerReleaseTicketFields() {
  it('R3 records both counter fields and defers to a live older-client ticket', async () => {
    const root = tempRoot(); const holder = await acquireSuiteLock({ root })
    mkdirSync(join(root, 'queue.d'), { recursive: true })
    const queue = join(root, 'queue.d')
    writeFileSync(join(queue, '0000000000000001.ticket'), '')
    writeFileSync(join(queue, '0000000000000001.json'), JSON.stringify({ pid: process.pid, argv: ['old'], startedAt: fakeIso(), pidNamespace: null, startTime: null }))
    const order: string[] = []
    const release = waiter(root, 'R', order, { priority: 'release', waitS: 0.5 })
    await waitFor(() => records(root).length === 2)
    const ticket = readRecord(root, records(root)[1]!) as { priority?: string; lightGrantsAtQueue?: number; lightGrantsGeneration?: string }
    expect(ticket).toMatchObject({ priority: 'release', lightGrantsAtQueue: 0, lightGrantsGeneration: readLightCounter(root).generation })
    releaseSuiteLock(holder)
    await expect(settle(release)).rejects.toThrow(/timed out waiting/)
    rmSync(join(queue, '0000000000000001.json'))
  }, priorityFixtureBudget(1))

}

function registerReleaseAcquisitionSeam() {
  it('R4 hands back a light win when a release joins at the acquisition seam', async () => {
    const root = tempRoot(); let releaseTicket: number | undefined; let handedBack = 0
    const order: string[] = []
    await settle(waiter(root, 'L', order, { light: true, beforeAcquire: () => {
      if (releaseTicket !== undefined) return
      const counter = readLightCounter(root)
      releaseTicket = takeTicket(join(root, 'queue.d'), { pid: process.pid, argv: ['R'], startedAt: fakeIso(), priority: 'release', lightGrantsAtQueue: counter.grants, lightGrantsGeneration: counter.generation, pidNamespace: null, startTime: null })
    }, afterHandBack: () => { handedBack += 1; order.push('R'); removeTicket(join(root, 'queue.d'), releaseTicket!) } }))
    expect(handedBack).toBe(1)
    expect(order).toEqual(['R', 'L'])
  }, priorityFixtureBudget(0))

}

function registerReleaseHeadProgress() {
  it('R5 excludes overtaking releases from progress while retaining the head budget', async () => {
    const root = tempRoot(); const holder = await acquireSuiteLock({ root })
    const blocker = new AbortController()
    const first = acquireSuiteLock({ root, signal: blocker.signal, pollMs: 10, waitS: 3 })
    await waitFor(() => records(root).length === 1)
    const progress: Array<{ ahead: number; aheadExcludingRelease: number }> = []
    const mine = acquireSuiteLock({ root, argv: ['E'], pollMs: 10, waitS: 0.4, staleS: 2, onProgress: (place: { ahead: number; aheadExcludingRelease: number }) => progress.push(place) })
    // Attach handlers immediately: a failed expectation must never leave a rejected waiter unobserved.
    const mineResult = mine.then((lease: { holder: unknown }) => { releaseSuiteLock(lease); return { lease } }, (error: Error) => ({ error }))
    await waitFor(() => records(root).length === 2)
    const releases = Array.from({ length: 3 }, (_, index) => waiter(root, `R${index}`, [], { priority: 'release', waitS: 3 }))
    await waitFor(() => records(root).length === 5)
    await vi.advanceTimersByTimeAsync(150)
    blocker.abort(); await expect(settle(first)).rejects.toMatchObject({ code: 'ABORT_ERR' })
    let progressError: Error | undefined
    try {
      await waitFor(() => progress.some((place) => place.aheadExcludingRelease === 0))
      await vi.advanceTimersByTimeAsync(1_250) // more than three ordinary wait windows; still inside the 2 s head budget
    } catch (error) { progressError = error as Error
    } finally { releaseSuiteLock(holder) }
    await settle(Promise.allSettled(releases))
    const result = await settle(mineResult)
    if (progressError) throw progressError
    if ('error' in result) throw result.error
    releaseSuiteLock(result.lease)
    expect(progress[0]).toMatchObject({ ahead: 1, aheadExcludingRelease: 1 })
    expect(progress.some((place) => place.aheadExcludingRelease === 0 && place.ahead > 0)).toBe(true)
  }, priorityFixtureBudget(4))

}

function registerReleaseHolderHandover() {
  it('R5b renews a second exclusive waiter when a release holder takes over, without changing its non-release place', async () => {
    const root = tempRoot(); const holder = await acquireSuiteLock({ root })
    const first = acquireSuiteLock({ root, argv: ['E0'], waitS: 4, pollMs: 10 })
    await waitFor(() => records(root).length === 1)
    const progress: Array<{ ahead: number; aheadExcludingRelease: number }> = []
    const second = acquireSuiteLock({ root, argv: ['E1'], waitS: 2, staleS: 2, pollMs: 10, onProgress: (place: { ahead: number; aheadExcludingRelease: number }) => progress.push(place) })
    const result = second.then((lease: { holder: unknown }) => ({ lease }), (error: Error) => ({ error }))
    await waitFor(() => progress.some((place) => place.aheadExcludingRelease === 1))
    const release = acquireSuiteLock({ root, env: isolatedEnv(root), priority: 'release', waitS: 4, pollMs: 10 })
    await waitFor(() => records(root).length === 3)
    await vi.advanceTimersByTimeAsync(1_400)
    releaseSuiteLock(holder)
    const releaseLease = await settle(release)
    await vi.advanceTimersByTimeAsync(1_000) // total exceeds 2 s; only a handover timestamp renewal survives
    releaseSuiteLock(releaseLease)
    const firstLease = await settle(first); releaseSuiteLock(firstLease)
    const outcome = await settle(result)
    if ('error' in outcome) throw outcome.error
    releaseSuiteLock(outcome.lease)
    expect(progress.filter((place) => place.aheadExcludingRelease === 1).length, 'holder handover reports progress at the same non-release place').toBeGreaterThan(1)
  }, priorityFixtureBudget(3))

}

function registerReleaseArrivalBudget() {
  it('R5c a release merely arriving does not renew the non-release waiter window', async () => {
    const root = tempRoot(); const holder = await acquireSuiteLock({ root })
    const firstAbort = new AbortController(); const releaseAbort = new AbortController()
    const pending: Promise<unknown>[] = []
    vi.useFakeTimers()
    try {
      const first = acquireSuiteLock({ root, signal: firstAbort.signal, waitS: 3, pollMs: 10 })
      pending.push(first.catch(() => {}))
      await vi.advanceTimersByTimeAsync(0)
      const second = acquireSuiteLock({ root, signal: firstAbort.signal, waitS: 1.5, pollMs: 10 })
      let settled = false
      const secondResult = second.then((lease: { holder: unknown }) => { settled = true; return { lease } }, (error: { code?: string }) => { settled = true; return { error } })
      pending.push(secondResult)
      await vi.advanceTimersByTimeAsync(800)
      expect(records(root)).toHaveLength(2)
      const release = acquireSuiteLock({ root, env: isolatedEnv(root), priority: 'release', signal: releaseAbort.signal, waitS: 3, pollMs: 10 })
      const releaseResult = release.catch(() => {})
      pending.push(releaseResult)
      await vi.advanceTimersByTimeAsync(0)
      expect(records(root)).toHaveLength(3)
      await vi.advanceTimersByTimeAsync(700)
      expect(settled, 'release arrival must not move the original deadline').toBe(true)
      expect(await secondResult).toMatchObject({ error: { code: 'WT_SUITE_LOCK_TIMEOUT' } })
      expect(records(root).map((name) => JSON.parse(readFileSync(join(root, 'queue.d', name), 'utf8')).priority), 'the overtaking release is still queued at the original deadline').toContain('release')
    }
    finally {
      try {
        releaseAbort.abort(); firstAbort.abort(); releaseSuiteLock(holder)
        await Promise.allSettled(pending)
      } finally { vi.useRealTimers() }
    }
  }, HOOK_SPAWN_TIMEOUT_MS)

}

function registerReleaseValidation() {
  it('R6 validates priority before an inherited lease and rejects light release', async () => {
    const root = tempRoot(); const lease = await acquireSuiteLock({ root })
    const env = isolatedEnv(root, { WT_SUITE_LEASE: `${root}|${lease.holder.leaseId}` })
    try {
      await expect(acquireSuiteLock({ root, env, priority: 'foo' })).rejects.toThrow('unknown suite lock priority: foo')
      await expect(acquireSuiteLock({ root, env, priority: 'release', light: true })).rejects.toThrow(/release priority.*light|light.*release priority/)
    } finally { releaseSuiteLock(lease) }
  })

  it('R7 refuses release priority in the broker domain with a named code', async () => {
    await expect(acquireSuiteLock({ priority: 'release', env: { WT_SUITE_LOCK_BROKER: '/not-connected' } })).rejects.toMatchObject({
      code: 'WT_SUITE_LOCK_PRIORITY_REFUSED', message: 'release priority is not available inside a lane sandbox',
    })
    await expect(acquireSuiteLock({ root: tempRoot(), priority: 'release', env: { WT_SUITE_LOCK_BROKER: '/not-connected' } })).rejects.toMatchObject({
      code: 'WT_SUITE_LOCK_PRIORITY_REFUSED',
    })
  })


}



function registerReleaseDisplay() {
  it('shows release priority on a holder and in wait notices', async () => {
    const root = tempRoot(); const lease = await acquireSuiteLock({ root, env: isolatedEnv(root), priority: 'release', argv: ['gate'] })
    try {
      expect(readSuiteLock({ root }).holder.priority).toBe('release')
      expect(formatSuiteLockHolder(lease.holder)).toContain('(release priority)')
    } finally { releaseSuiteLock(lease) }
    // POSIX_STALENESS: this test is about the wait notice, not Windows staleness. On win32 a live holder older than the
    // waiter's staleS is judged by a real process-table read, and with staleS 0.1 that raced the 0.1 s timeout. The
    // waiter starts once the holder is older than staleS, so the timeout must hold whatever the holder's age.
    const holder = await acquireSuiteLock({ root }); const notices: string[] = []; await waitFor(() => (readSuiteLock({ root }).ageMs ?? 0) > 150)
    const pending = acquireSuiteLock({ root, env: isolatedEnv(root), priority: 'release', waitS: 0.1, staleS: 0.1, pollMs: 10, onWait: (line: string) => notices.push(line), ...POSIX_STALENESS })
    await expect(settle(pending)).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_TIMEOUT' })
    releaseSuiteLock(holder)
    expect(notices.join(' ')).toContain('(release priority)')
  })
}

// Suspended ordinary waiter: its real ticket stays live, but it never attempts the mutex.
function suspendedOrdinary(root: string, options: Record<string, unknown> = {}) {
  const counter = ensureLightCounter(root)
  const record = { pid: process.pid, startedAt: fakeIso(), pidNamespace: null, startTime: null,
    lightGrantsAtQueue: counter.grants, lightGrantsGeneration: counter.generation, ...options }
  return takeTicket(join(root, 'queue.d'), record) as number
}

describe('direct release-holder watchdog renewal', () => {
  it.each([{ label: 'timestamp', waitS: 2, staleS: 2, beforeMs: 1_400, holdMs: 1_000 },
    { label: 'holder priority budget', waitS: 0.4, staleS: 2, beforeMs: 150, holdMs: 800 }])('A5g renews the first observed release holder: $label', async ({ waitS, staleS, beforeMs, holdMs }) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] })
    const root = tempRoot(); const ticket = suspendedOrdinary(root)
    const progress: Array<{ aheadExcludingRelease: number }> = []; const handovers: string[] = []
    const pending = acquireSuiteLock({ root, waitS, staleS, pollMs: 10,
      onProgress: (place: { aheadExcludingRelease: number }) => progress.push(place),
      onHandover: (id: string) => handovers.push(id),
    }).then((lease: { holder: unknown }) => { releaseSuiteLock(lease); return { acquired: true } }, (error: { code?: string }) => ({ error }))
    try {
      await waitFor(() => progress.some((place) => place.aheadExcludingRelease === 1))
      await vi.advanceTimersByTimeAsync(beforeMs)
      const release = await acquireSuiteLock({ root, env: isolatedEnv(root), priority: 'release', pollMs: 10 })
      await waitFor(() => handovers.includes(release.holder.leaseId))
      await vi.advanceTimersByTimeAsync(holdMs)
      releaseSuiteLock(release); removeTicket(join(root, 'queue.d'), ticket)
      await vi.advanceTimersByTimeAsync(20)
      expect(await pending, 'first observed release must renew the timestamp and preserve its hold budget').toEqual({ acquired: true })
      expect(handovers).toEqual([release.holder.leaseId])
    } finally { vi.useRealTimers() }
  }, 10_000)

})


describe('regressions found in review: mixed clients, reclaim, stale counter, counter loss', () => {
  registerMixedClientCycles()
  registerRestoredPriority()
  registerReclaimExpiry()
  registerHandBackDeadline()
  registerOperatorReclaim()
  registerPutLockBack()
  registerMovedCounter()
  registerLostCounter()
})

const OLD_CLIENT_RECORD = { pid: process.pid, argv: ['old'], cwd: '/', platform: process.platform, pidNamespace: currentPidNamespace(), startTime: null }
// Seeds a ticket in the format of a client from before priority (no light, no grant count), under the next free number.
function seedOldClientTicket(root: string) {
  const queue = join(root, 'queue.d')
  mkdirSync(queue, { recursive: true })
  const taken = readdirSync(queue).map((entry) => Number.parseInt(entry, 10)).filter(Number.isFinite)
  const name = String(Math.max(0, ...taken) + 1).padStart(16, '0')
  writeFileSync(join(queue, `${name}.ticket`), '')
  writeFileSync(join(queue, `${name}.json`), JSON.stringify({ ...OLD_CLIENT_RECORD, startedAt: fakeIso() }))
  return join(queue, `${name}.json`)
}
const outcome = (root: string, options: Record<string, unknown>) => acquireSuiteLock({ root, waitS: 1.5, staleS: 1.5, pollMs: 10, insideSandbox: false, ...options }).then(
  (lease: { holder: unknown }) => { releaseSuiteLock(lease); return 'acquired' },
  (error: { code?: string }) => error.code,
)

function seedLightTicket(root: string) {
  const queue = join(root, 'queue.d')
  mkdirSync(queue, { recursive: true })
  const taken = readdirSync(queue).map((entry) => Number.parseInt(entry, 10)).filter(Number.isFinite)
  const name = String(Math.max(0, ...taken) + 1).padStart(16, '0')
  writeFileSync(join(queue, `${name}.ticket`), '')
  writeFileSync(join(queue, `${name}.json`), JSON.stringify({ ...OLD_CLIENT_RECORD, light: true, startedAt: fakeIso() }))
  return join(queue, `${name}.json`)
}

// R2-2a: operator release uses the same reclaim critical section as a waiter.
const deadHolderIn = (root: string) => {
  mkdirSync(join(root, 'lock.d'), { recursive: true })
  writeFileSync(join(root, 'lock.d', 'holder.json'), JSON.stringify({ ...OLD_CLIENT_RECORD, pid: 2147483647, argv: ['dead'], startedAt: fakeIso(), leaseId: 'dead-lease' }))
}

function registerMixedClientCycles() {
  it('F1a lets a new exclusive waiter go before an older-client ticket queued after it (numeric order, both views agree)', async () => {
    const root = tempRoot()
    const holder = await acquireSuiteLock({ root, argv: ['H'] })
    const e1 = outcome(root, { argv: ['E1'] })
    await waitFor(() => records(root).length === 1)
    seedOldClientTicket(root)
    releaseSuiteLock(holder)
    expect(await settle(e1), 'a waiter that waits for a ticket that waits for it never acquires').toBe('acquired')
  }, priorityFixtureBudget(1))

  it('F1b breaks the three-ticket cycle: new exclusive, older client, new light', async () => {
    const root = tempRoot()
    const holder = await acquireSuiteLock({ root, argv: ['H'] })
    const e1 = outcome(root, { argv: ['E1'] })
    await waitFor(() => records(root).length === 1)
    seedOldClientTicket(root)
    const light = outcome(root, { argv: ['L'], light: true, waitS: 0.6 })
    await waitFor(() => records(root).length === 3)
    releaseSuiteLock(holder)
    expect(await settle(e1)).toBe('acquired')
    expect(await settle(light), 'while an older-client ticket is queued the light run keeps its number order behind it').toBe('WT_SUITE_LOCK_TIMEOUT')
  }, priorityFixtureBudget(2))

}

function registerRestoredPriority() {
  // Fence, not a lock: passes with or without the restore; F1a/F1b carry the invariant.
  it('F1c restores priority once the older-client ticket is gone', async () => {
    const root = tempRoot()
    const holder = await acquireSuiteLock({ root, argv: ['H'] })
    const order: string[] = []
    const all = [waiter(root, 'E1', order)]
    await waitFor(() => records(root).length === 1)
    const oldTicket = seedOldClientTicket(root)
    all.push(waiter(root, 'L', order, { light: true })); await waitFor(() => records(root).length === 3)
    rmSync(oldTicket)
    releaseSuiteLock(holder)
    await settle(Promise.all(all))
    expect(order).toEqual(['L', 'E1'])
  }, priorityFixtureBudget(2))

}


function registerReclaimExpiry() {
  it('F2b enforces reclaim.d while it is fresh and stops honouring it after its one-minute bound', async () => {
    const root = tempRoot()
    mkdirSync(join(root, 'reclaim.d'), { recursive: true })
    expect(await settle(outcome(root, { argv: ['X'], waitS: 0.6 })), 'a fresh reclaim.d blocks acquisition').toBe('WT_SUITE_LOCK_TIMEOUT')
    const longAgo = new Date(fakeNow() - 120_000)
    utimesSync(join(root, 'reclaim.d'), longAgo, longAgo)
    expect(await settle(outcome(root, { argv: ['X'], waitS: 5 })), 'an abandoned one does not').toBe('acquired')
  }, 20_000)

}

function registerHandBackDeadline() {
  // R2-5: every loop iteration honours the deadline, a retry included. A light ticket appears before each
  // attempt (so the post-win revalidation hands the lock back) and is gone again after the hand-back: the queue order flips forever.
  it('F5 times out while the post-win revalidation keeps handing the lock back', async () => {
    const root = tempRoot()
    let flips = 0
    let ticket = ''
    // Each hand-back advances the subject clock, not the host. A broken deadline
    // gets ten opportunities before the fixture admits, producing the wrong result.
    let now = fakeNow()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    const beforeAcquire = () => {
      if (flips === 10) return
      flips += 1
      ticket = seedLightTicket(root)
    }
    const afterHandBack = () => {
      if (ticket) { rmSync(join(root, inRoot(root, ticket)), { force: true }); rmSync(join(root, inRoot(root, ticket.replace(/\.json$/, '.ticket'))), { force: true }) }
      ticket = ''
      now += 600
    }
    try {
      expect(await settle(outcome(root, { argv: ['E'], waitS: 1, staleS: 1, beforeAcquire, afterHandBack }))).toBe('WT_SUITE_LOCK_TIMEOUT')
      expect(flips, 'the deadline must be checked after each immediate hand-back').toBe(3)
    } finally { clock.mockRestore() }
  }, HOOK_SPAWN_TIMEOUT_MS)

}

function registerOperatorReclaim() {

  it('F6b an operator release reports busy, and removes nothing, while another reclaim holds reclaim.d', () => {
    const root = tempRoot()
    deadHolderIn(root)
    mkdirSync(join(root, 'reclaim.d'))
    const result = operatorReleaseSuiteLock({ root })
    expect(result).toMatchObject({ released: false, reason: 'busy' })
    expect(existsSync(join(root, 'lock.d', 'holder.json'))).toBe(true)
  })

}

function registerPutLockBack() {
  // R2-4: where rename onto an existing EMPTY directory fails (not Linux), an acquirer that keeps re-creating an empty lock.d
  // must never cost the judged-live holder its saved directory.
  describe('putLockBack', registerPutLockBackCases)
}

function fixture() {
  const root = tempRoot()
  const aside = join(root, 'lock.d.reclaimed-x')
  const lockDir = join(root, 'lock.d')
  mkdirSync(aside); writeFileSync(join(aside, 'holder.json'), '{"leaseId":"A"}')
  return { root, aside, lockDir }
}

// Injected renames and fixture clean-ups may only touch entries inside the case's private root; any other path is refused.
function inRoot(root: string, path: string): string {
  const rest = relative(root, path)
  if (rest === '' || rest === '..' || rest.startsWith(`..${sep}`) || isAbsolute(rest)) throw new Error(`path outside the private root refused: ${path}`)
  return rest
}

function strictRename(root: string, onCall: () => void) {
  return (from: string, to: string) => {
    onCall()
    const target = join(root, inRoot(root, to))
    if (existsSync(target)) throw Object.assign(new Error('exists'), { code: 'EEXIST' })
    return renameSync(join(root, inRoot(root, from)), target)
  }
}

function registerPutLockBackCases() {
  // Each retry's 5 ms Atomics pause (PUT_BACK_STEP_MS) is stubbed: it moves the fake clock by those 5 ms instead of
  // sleeping, so the put-back bound passes on fake time only.
  let pause: { mockRestore: () => void } | undefined
  beforeEach(() => { pause = vi.spyOn(Atomics, 'wait').mockImplementation(() => { vi.advanceTimersByTime(5); return 'timed-out' }) })
  afterEach(() => { pause?.mockRestore() })
  it('the private-root path guard maps a path under the root to its part below the root and refuses the root, a parent and an outside path', () => {
    const { root } = fixture()
    expect(inRoot(root, join(root, 'lock.d'))).toBe('lock.d')
    expect(inRoot(root, join(root, '..inside'))).toBe('..inside')
    for (const outside of [root, join(root, '..'), join(root, '..', 'other'), join(tmpdir(), 'elsewhere')]) {
      expect(() => inRoot(root, outside)).toThrow('path outside the private root refused')
    }
  })
  it('F7 keeps the aside copy while the obstacle is only an empty lock.d, however often it is re-created', () => {
    const { root, aside, lockDir } = fixture()
    let calls = 0
    const rename = strictRename(root, () => { calls += 1; if (calls <= 6) mkdirSync(lockDir, { recursive: true }) })
    expect(putLockBack(aside, lockDir, { rename })).toBe(true)
    expect(readFileSync(join(lockDir, 'holder.json'), 'utf8')).toContain('"A"')
  })
  it('F7b discards the aside copy only when lock.d holds a published holder', () => {
    const { root, aside, lockDir } = fixture()
    mkdirSync(lockDir); writeFileSync(join(lockDir, 'holder.json'), '{"leaseId":"NEW"}')
    expect(putLockBack(aside, lockDir, { rename: strictRename(root, () => {}) })).toBe(false)
    expect(existsSync(aside), 'the live newer holder wins; the judged copy is dropped').toBe(false)
    expect(readFileSync(join(lockDir, 'holder.json'), 'utf8')).toContain('NEW')
  })
  it('F7c leaves the aside copy in place, and says so, when an empty obstacle outlasts the bound', () => {
    const { root, aside, lockDir } = fixture()
    const notes: string[] = []
    const stderr = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: string | Uint8Array) => { notes.push(String(chunk)); return true }) as typeof process.stderr.write
    try {
      expect(putLockBack(aside, lockDir, { rename: strictRename(root, () => mkdirSync(lockDir, { recursive: true })), maxMs: 100 })).toBe(false)
    } finally { process.stderr.write = stderr }
    expect(existsSync(join(aside, 'holder.json')), 'a live holder is never deleted on an empty-obstacle timeout').toBe(true)
    expect(notes.join('')).toMatch(/left in place/)
  })
}

function registerMovedCounter() {
  it('F3 admits the exclusive waiter before the ninth light grant even when the counter moved after placement', async () => {
    const root = tempRoot()
    const holder = await acquireSuiteLock({ root, argv: ['H'] })
    const order: string[] = []
    const all = [waiter(root, 'E', order)]
    await waitFor(() => records(root).length === 1)
    for (let grant = 0; grant < LIGHT_BYPASS_MAX_GRANTS - 1; grant += 1) recordLightGrant(root)
    let bumped = false
    const bumpWhenFree = () => { if (!bumped && !existsSync(join(root, 'lock.d'))) { bumped = true; recordLightGrant(root) } }
    all.push(waiter(root, 'L9', order, { light: true, beforeAcquire: bumpWhenFree })); await waitFor(() => records(root).length === 2)
    releaseSuiteLock(holder)
    await settle(Promise.all(all))
    expect(bumped, 'the seam ran between placement and acquisition').toBe(true)
    expect(order).toEqual(['E', 'L9'])
  }, priorityFixtureBudget(2))

}

function registerLostCounter() {
  it.each(['deleted', 'corrupt', 'replaced by an older plain-integer file'])('F4 keeps an exclusive ticket promoted after the counter is %s', async (loss) => {
    const root = tempRoot()
    const holder = await acquireSuiteLock({ root, argv: ['H'] })
    const order: string[] = []
    const all = [waiter(root, 'E', order)]
    await waitFor(() => records(root).length === 1)
    for (let grant = 0; grant < LIGHT_BYPASS_MAX_GRANTS; grant += 1) recordLightGrant(root)
    if (loss === 'deleted') rmSync(join(root, 'light-grants'))
    else if (loss === 'corrupt') writeFileSync(join(root, 'light-grants'), '{not json')
    else writeFileSync(join(root, 'light-grants'), '0\n')
    all.push(waiter(root, 'L', order, { light: true })); await waitFor(() => records(root).length === 2)
    releaseSuiteLock(holder)
    await settle(Promise.all(all))
    expect(order, 'E was already passed by the bound before the counter was lost').toEqual(['E', 'L'])
  }, priorityFixtureBudget(2))

  it('F4b starts a new generation when the counter is missing, corrupt or a plain integer, and keeps counting within one', () => {
    const root = tempRoot()
    expect(readLightCounter(root)).toEqual({ generation: null, grants: 0 })
    const first = ensureLightCounter(root)
    expect(typeof first.generation).toBe('string')
    recordLightGrant(root)
    expect(readLightCounter(root)).toEqual({ generation: first.generation, grants: 1 })
    expect(ensureLightCounter(root).generation).toBe(first.generation)
    writeFileSync(join(root, 'light-grants'), '5\n')
    expect(readLightCounter(root).generation).toBeNull()
    const replaced = ensureLightCounter(root)
    expect(replaced.generation).not.toBe(first.generation)
    expect(replaced.grants).toBe(0)
  })
}

describe('package scripts: which ones are light', () => {
  const scripts = (JSON.parse(readFileSync(join(ROOT, 'toolkit/package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts
  const light = (command: string) => /with-suite-lease\.mjs --light --/.test(command)
  const LIGHT_SET = ['test:spawning-files', 'test:ambient-state', 'test:fixed-waits', 'test:cross-repo']

  it('C-L3 marks exactly the intended scripts light', () => {
    for (const name of LIGHT_SET) expect(light(scripts[name] ?? ''), name).toBe(true)
    expect(Object.keys(scripts).filter((name) => light(scripts[name]!)).sort()).toEqual([...LIGHT_SET].sort())
  })

  it('C-L3 never marks a script that runs Vitest without an explicit file list, or coverage, or the whole suite, light', () => {
    for (const [name, command] of Object.entries(scripts)) {
      const runsSuite = /\bvitest\b/.test(command) || /script-gates\.mjs (test|quality:coverage)/.test(command) || /suite-under-load|certify/.test(command) || command === 'pnpm test'
      const explicitFiles = /\bvitest run\b[^&|]*\.(test|spec)\./.test(command)
      if (runsSuite && !explicitFiles) expect(light(command), `${name}: ${command}`).toBe(false)
    }
  })

  it('C-L3 never marks any static script as running Vitest or the suite', () => {
    for (const [name, command] of Object.entries(scripts)) {
      const wrapper = command.split(' -- ')[0] ?? ''
      if (!wrapper.includes('with-suite-lease.mjs') || !wrapper.split(/\s+/).includes('--static')) continue
      const runsSuite = /\bvitest\b|script-gates\.mjs (?:test|quality:coverage)|suite-under-load|certify|\bpnpm (?:run )?test\b/.test(command)
      expect(runsSuite, `${name}: ${command}`).toBe(false)
    }
  })
})
