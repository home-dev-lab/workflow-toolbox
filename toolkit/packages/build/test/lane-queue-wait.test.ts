// lane-queue-wait.test.ts — the queue-wait predicate with injected readers, for the proofs the
// real-process test cannot stage cheaply (ticket age at the bound, ambiguous records, a tuple that
// changes between the two passes, a dead holder, another platform).

import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
// @ts-expect-error Standalone differential helper has no declaration surface.
import { assertRootStateEquivalent } from './helpers/lane-queue-equivalence.mjs'
import { permissionDenied } from '../../../test-support/filesystem-errors.mjs'

const LIB = join(fileURLToPath(new URL('../../../..', import.meta.url)), 'plugin/bin/lib')
const { inspectLaneQueueWait } = await import(pathToFileURL(join(LIB, 'host/lane-queue-wait.mjs')).href)
const { countLaneProcessesReal } = await import(pathToFileURL(join(LIB, 'wt-lane-saturation-core.mjs')).href)

const NS = 'pid:[4026531836]'
const LOCK_ROOT = '/lock'
// Roots and record paths are built with the host's join, as the inspector builds them.
const STATIC_ROOT = join(LOCK_ROOT, 'static-lane')
const RECORD = join('/host', 'supervision', 'r1.json')
type Row = { pid: number; ppid: number; startTime: number; comm: string; state: string; argv: string[]; namespace: string; children: number[] }
type Ticket = { number: number; held: boolean; holder: { pid: number; startTime: number; pidNamespace: string }; ageMs: number }

const row = (pid: number, ppid: number, comm: string, argv: string[], children: number[] = []): Row =>
  ({ pid, ppid, startTime: pid * 10, comm, state: 'S', argv, namespace: NS, children })

function processTable(): Map<number, Row> {
  const rows = [
    row(50, 1, 'node', ['node', '/x/gate.mjs']),
    row(80, 1, 'node', ['node', '/x/wt-lane.mjs', '--worker', '--dir', '/work', '--run-id', 'r1'], [81, 90]),
    row(81, 80, 'node', ['node', '/x/lane-suite-lock-broker.mjs', '--root', '/work']),
    row(90, 80, 'sh', ['sh', '-c', 'opencode'], [100]),
    row(100, 90, 'opencode', ['opencode', 'run'], [101]),
    row(101, 100, 'zsh', ['zsh', '-c', 'while :; do sleep 30; done'], [102]),
    row(102, 101, 'sleep', ['sleep', '30']),
  ]
  return new Map(rows.map((entry) => [entry.pid, entry]))
}

const brokerTicket = (overrides: Partial<Ticket> = {}): Ticket =>
  ({ number: 7, held: true, holder: { pid: 81, startTime: 810, pidNamespace: NS }, ageMs: 1_000, ...overrides })

const queuedRecord = (overrides: Record<string, unknown> = {}) => ({ runId: 'r1', state: 'running', workerPid: 80, workerStartTime: 800,
  childPid: 90, childStartTime: 900, queueWait: { runId: 'r1', status: 'queued' }, ...overrides })

function makeDeps(overrides: Record<string, unknown> = {}) {
  const table = processTable()
  const tickets: Record<string, Ticket[]> = { [join(LOCK_ROOT, 'queue.d')]: [brokerTicket()], [join(STATIC_ROOT, 'queue.d')]: [] }
  const holders: Record<string, unknown> = { [LOCK_ROOT]: { pid: 50, startTime: 500, pidNamespace: NS } }
  const records: Record<string, unknown> = { [RECORD]: queuedRecord() }
  const readProcess = (pid: number) => {
    const found = table.get(pid)
    if (!found) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
    return found
  }
  const readLock = ({ root = LOCK_ROOT }: { root?: string }) => ({ root, held: Boolean(holders[root]), holder: holders[root] ?? null })
  const deps = { platform: 'linux', now: () => 1_000_000, readProcess, readLock, hostDir: () => '/host', slots: () => [null],
    readRecord: (file: string) => records[file] ?? null, readQueue: (dir: string) => tickets[dir] ?? [] }
  return { deps: { ...deps, ...overrides }, table, tickets, holders, records }
}

const inspect = (deps: Record<string, unknown>) => inspectLaneQueueWait(100, deps)

it('counts a lane whose supervision record says running', () => {
  const f = makeDeps()
  expect(inspect(f.deps).state).toBe('waiting')
  f.records[RECORD] = queuedRecord({ queueWait: { runId: 'r1', status: 'running' } })
  expect(inspect(f.deps)).toEqual({ state: 'unknown', reason: 'supervision record not queued' })
})
it('counts a lane with no supervision record', () => {
  const f = makeDeps()
  expect(inspect(f.deps).state).toBe('waiting')
  delete f.records[RECORD]
  expect(inspect(f.deps)).toEqual({ state: 'unknown', reason: 'no supervision record' })
})
it('counts a lane whose record names a worker start time off by one', () => {
  const f = makeDeps()
  f.records[RECORD] = queuedRecord({ workerStartTime: 801 })
  expect(inspect(f.deps)).toEqual({ state: 'unknown', reason: 'supervision record names another worker' })
})
it('counts a lane whose record child is not an ancestor of it', () => {
  const f = makeDeps()
  f.records[RECORD] = queuedRecord({ childPid: 81, childStartTime: 810 })
  expect(inspect(f.deps)).toEqual({ state: 'unknown', reason: 'record child is not an ancestor of the lane' })
})
it('counts a lane whose broker ticket is gone', () => {
  const f = makeDeps()
  f.tickets[join(LOCK_ROOT, 'queue.d')] = []
  expect(inspect(f.deps)).toEqual({ state: 'unknown', reason: 'no fresh broker ticket' })
})
it('counts a lane whose broker ticket stopped being refreshed', () => {
  const f = makeDeps()
  f.tickets[join(LOCK_ROOT, 'queue.d')] = [brokerTicket({ ageMs: 120_000 })]
  expect(inspect(f.deps)).toEqual({ state: 'unknown', reason: 'no fresh broker ticket' })
})
it('counts a lane once the root lock holder is the broker itself', () => {
  const f = makeDeps()
  f.holders[LOCK_ROOT] = { pid: 81, startTime: 810, pidNamespace: NS }
  expect(inspect(f.deps)).toEqual({ state: 'unknown', reason: 'broker holds the suite lock' })
})
it('discounts only one of two lanes that share a run', () => {
  const result = countLaneProcessesReal(['opencode'], null, {
    pgrep: () => ({ status: 0, stdout: '100\n200\n' }),
    inspectLockWait: () => ({ state: 'waiting', reason: 'queued behind another holder', waiterKey: 'r1' }),
  })
  expect(result).toMatchObject({ state: 'ok', count: 1, liveCount: 2, excludedCount: 1, pids: [200] })
})

function registerTicketTests() {
  it('proves a lane waiting when every source agrees', () => {
    expect(assertRootStateEquivalent()).toBe(200)
    expect(inspect(makeDeps().deps)).toMatchObject({ state: 'waiting', waiterKey: 'r1', reason: expect.stringContaining('ticket 7') })
  })

  it('counts a lane whose broker ticket is exactly at the freshness bound', () => {
    const fixture = makeDeps()
    fixture.tickets[join(LOCK_ROOT, 'queue.d')] = [brokerTicket({ ageMs: 30_000 })]
    expect(inspect(fixture.deps)).toEqual({ state: 'unknown', reason: 'no fresh broker ticket' })
  })

  it('counts a lane whose ticket names another process as its holder', () => {
    const fixture = makeDeps()
    fixture.tickets[join(LOCK_ROOT, 'queue.d')] = [brokerTicket({ holder: { pid: 81, startTime: 811, pidNamespace: NS } })]
    expect(inspect(fixture.deps)).toEqual({ state: 'unknown', reason: 'no fresh broker ticket' })
  })

  it('counts a lane when nobody holds the lock', () => {
    const fixture = makeDeps()
    delete fixture.holders[LOCK_ROOT]
    expect(inspect(fixture.deps)).toEqual({ state: 'unknown', reason: 'no live lock holder ahead of the broker ticket' })
  })

  it('counts a lane when the lock holder has exited', () => {
    const fixture = makeDeps()
    fixture.table.delete(50)
    expect(inspect(fixture.deps)).toEqual({ state: 'unknown', reason: 'no live lock holder ahead of the broker ticket' })
  })

  it('counts a lane when the holder pid was reused by another process', () => {
    const fixture = makeDeps()
    fixture.holders[LOCK_ROOT] = { pid: 50, startTime: 499, pidNamespace: NS }
    expect(inspect(fixture.deps)).toEqual({ state: 'unknown', reason: 'no live lock holder ahead of the broker ticket' })
  })

}

function registerRecordTests() {
  it('counts a lane whose broker holds the lock', () => {
    const fixture = makeDeps()
    fixture.holders[STATIC_ROOT] = { pid: 81, startTime: 810, pidNamespace: NS }
    expect(inspect(fixture.deps)).toEqual({ state: 'unknown', reason: 'broker holds the suite lock' })
  })

  it('proves a lane waiting on the static semaphore root', () => {
    const fixture = makeDeps()
    delete fixture.holders[LOCK_ROOT]
    fixture.holders[STATIC_ROOT] = { pid: 50, startTime: 500, pidNamespace: NS }
    fixture.tickets[join(LOCK_ROOT, 'queue.d')] = []
    fixture.tickets[join(STATIC_ROOT, 'queue.d')] = [brokerTicket({ number: 3 })]
    expect(inspect(fixture.deps)).toMatchObject({ state: 'waiting', reason: expect.stringContaining('ticket 3') })
  })

  it('counts a lane whose run has records in two slots', () => {
    const fixture = makeDeps({ slots: () => [null, 'b'] })
    fixture.records[join('/host', 'supervision-b', 'r1.json')] = queuedRecord()
    expect(inspect(fixture.deps)).toEqual({ state: 'unknown', reason: 'supervision records are ambiguous' })
  })

  it('counts a lane whose record is not active', () => {
    const fixture = makeDeps()
    fixture.records[RECORD] = queuedRecord({ state: 'exited' })
    expect(inspect(fixture.deps)).toEqual({ state: 'unknown', reason: 'supervision record is not active' })
  })

  it('counts a lane whose evidence changes between the two passes', () => {
    let number = 7
    const fixture = makeDeps({ readQueue: (dir: string) => (dir.endsWith(join('static-lane', 'queue.d')) ? [] : [brokerTicket({ number: number++ })]) })
    expect(inspect(fixture.deps)).toEqual({ state: 'unknown', reason: 'queue-wait evidence changed during inspection' })
  })

}

function registerPollingTests() {
  it('counts a lane started by another lane', () => {
    const fixture = makeDeps()
    fixture.table.set(90, { ...fixture.table.get(90)!, comm: 'codex' })
    expect(inspect(fixture.deps)).toEqual({ state: 'unknown', reason: 'another lane sits between this lane and the record child' })
  })

  it('counts a lane whose shell waits on a tail rather than a sleep', () => {
    const fixture = makeDeps()
    fixture.table.set(101, { ...fixture.table.get(101)!, children: [103] })
    fixture.table.set(103, row(103, 101, 'tail', ['tail', '-f', 'gate.log']))
    expect(inspect(fixture.deps)).toEqual({ state: 'unknown', reason: 'lane has no sleeping descendant' })
  })

  // A shell running a builtin loop (`while :; do printf x > out; done` beside `sleep 600 &`) has
  // only accepted names; its run state is what tells it from a shell waiting on its sleep.
  it('counts a lane whose polling shell is running rather than waiting', () => {
    const fixture = makeDeps()
    fixture.table.set(101, { ...fixture.table.get(101)!, state: 'R' })
    expect(inspect(fixture.deps)).toEqual({ state: 'unknown', reason: 'lane descendant zsh is not asleep' })
  })

  it('counts a lane whose shell sleeps without waiting on a child', () => {
    const fixture = makeDeps()
    fixture.table.set(101, { ...fixture.table.get(101)!, children: [] })
    fixture.table.get(100)!.children.push(102)
    expect(inspect(fixture.deps)).toEqual({ state: 'unknown', reason: 'lane shell zsh is not waiting on a child' })
  })

}

function registerUnreadableTests() {
  it('counts a lane when a held root names no readable holder', () => {
    const fixture = makeDeps()
    fixture.holders[STATIC_ROOT] = null
    const readLock = ({ root = LOCK_ROOT }: { root?: string }) =>
      ({ root, held: root in fixture.holders, holder: fixture.holders[root] ?? null })
    expect(inspect({ ...fixture.deps, readLock })).toEqual({ state: 'unknown', reason: 'suite lock holder unreadable' })
  })

  it('counts a lane whose process cannot be read', () => {
    const readProcess = permissionDenied
    expect(inspect(makeDeps({ readProcess }).deps)).toEqual({ state: 'unknown', reason: 'lane queue evidence unreadable (denied)' })
  })

  it('counts every lane on a platform other than Linux', () => {
    expect(inspect(makeDeps({ platform: 'darwin' }).deps)).toEqual({ state: 'unknown', reason: 'queue-wait evidence unavailable on darwin' })
  })
}

describe('inspectLaneQueueWait with injected readers', () => {
  registerTicketTests()
  registerRecordTests()
  registerPollingTests()
  registerUnreadableTests()
})
