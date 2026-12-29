import * as fs from 'node:fs'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import nativePath, { join, sep, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import { afterEach, expect, it } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'
import { refusedPrograms } from './helpers/refused-programs.js'

const roots: string[] = []
const programs = refusedPrograms()
// Captured once from a static acquisition: the static family's holder lives under its own lane directory.
const STATIC_LOCK_DIR = ['static-lane', 'lock.d']
const scratch = () => { const root = mkdtempSync(join(tmpdir(), 'wt-journal-')); roots.push(root); return root }
const moduleUrl = new URL('../../../../plugin/bin/lib/suite-lock-journal.mjs', import.meta.url).href
const appendUrl = new URL('../../../../plugin/bin/lib/host/suite-lock-journal-append.mjs', import.meta.url).href
const lockUrl = new URL('../../../../plugin/bin/lib/suite-lock.mjs', import.meta.url).href

function readSuiteLockJournal(root: string, options = {}) {
  const subject = moduleSandbox({ 'node:fs': fs }, {
    process: { env: {}, pid: 4242, platform: 'linux', cwd: () => root,
      stderr: Object.assign(new EventEmitter(), { write: () => true }) },
  }).load(fileURLToPath(moduleUrl))
  return (subject.readSuiteLockJournal as (root: string, options: object) => {
    precedence: object[]; invalidLines: number; tickets: { holdS: number | null; timeout?: object }[];
    censored: number; grantsWithoutRequest: number;
    summary: Record<string, { hold: { count: number; p50: number }; wait: { p90: number } }>;
  })(root, options)
}

// A module loaded with Windows path rules builds backslash paths; the files stay in the case's real directory.
const hostSpelling = (file: string) => file.replaceAll('\\', sep)
const TWO_PATH_CALLS = new Set(['renameSync', 'linkSync', 'copyFileSync'])
const windowsSpelledFs = Object.fromEntries(Object.entries(fs).map(([name, member]) => {
  if (typeof member !== 'function' || !name.endsWith('Sync')) return [name, member]
  const paths = TWO_PATH_CALLS.has(name) ? 2 : 1
  return [name, (...args: unknown[]) => Reflect.apply(member, fs,
    args.map((arg, index) => index < paths && typeof arg === 'string' ? hostSpelling(arg) : arg))]
}))
const PATH_RULES = [{ host: 'this host', paths: nativePath, files: fs }, { host: 'Windows', paths: win32, files: windowsSpelledFs }]

function runtime(root: string, { paths, files }: { paths: typeof nativePath; files: object } = PATH_RULES[0]!) {
  const process = { pid: 4242, platform: 'linux', argv: ['node', 'fixture'], env: {},
    cwd: () => root, stderr: Object.assign(new EventEmitter(), { write: () => true }) }
  const identity = { currentPidNamespace: () => 'fixture-namespace', processStartTime: () => 1,
    pidNamespaceHasProcesses: () => true }
  const hostAdapter = { readProcessLiveness: (pid: number) => ({ status: pid === 4242 ? 'alive' : 'gone' }) }
  const platform = { hostPlatform: 'linux', readHostPlatform: () => 'linux',
    suiteLockBootClock: () => ({ uptimeMs: 1000, bootId: 'fixture-boot' }) }
  const sandbox = moduleSandbox({ 'node:fs': files, 'node:path': paths,
    'node:os': { homedir: () => root, userInfo: () => ({ homedir: root }), tmpdir: () => root },
    './pid-namespace.mjs': identity, './host/pid-namespace.mjs': identity,
    './adapter.mjs': { hostAdapter }, './host/adapter.mjs': { hostAdapter },
    './platform.mjs': platform, './host/platform.mjs': platform,
    './lane-sandbox.mjs': { insideChildUserNamespace: () => false },
    './host/suite-lock-resources.mjs': { startSuiteResourceSampler: () => undefined },
    './host/suite-lock-project.mjs': { defaultSuiteLockProject: () => 'fixture' },
    'node:child_process': programs.childProcess,
  }, { process, AbortController, performance: { now: () => 1000 },
    setTimeout: () => ({ unref() {} }), clearTimeout: () => {}, Date: class extends Date {
    constructor(value: string | number = 1_800_000_000_000) { super(value) }
    static override now() { return 1_800_000_000_000 }
  } })
  return sandbox.load(fileURLToPath(lockUrl)) as {
    acquireSuiteLock: (options: object) => Promise<{ holder: { leaseId: string }; lockDir: string }>;
    releaseSuiteLock: (lease: unknown, outcome?: object) => void;
  }
}
it('keeps precedence changes as replay events without counting them as leases', async () => {
  const root = scratch()
  writeFileSync(join(root, 'journal.jsonl'), JSON.stringify({ event: 'precedence', action: 'set', project: 'alpha', until: '2027-01-01T00:00:00Z', source: 'operator', ts: '2026-01-01T00:00:00Z' }) + '\n')
  const result = readSuiteLockJournal(root)
  expect(result.precedence).toHaveLength(1)
  expect(result.invalidLines).toBe(0)
  expect(result.tickets).toHaveLength(0)
})
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  expect(programs.refused.splice(0), 'no case starts a program').toEqual([])
})

it('journals request grant release with one leaseId and the command exit', async () => {
  const root = scratch()
  const { acquireSuiteLock, releaseSuiteLock } = runtime(root)
  const lease = await acquireSuiteLock({ root, argv: ['pnpm', 'test'], stamp: 1234567890000, now(this: { stamp: number }) { return this.stamp } })
  releaseSuiteLock(lease, { exit: 7 })
  const events = readFileSync(join(root, 'journal.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  expect(events.map((event) => event.event)).toEqual(['request', 'grant', 'release'])
  expect(events.every((event) => event.leaseId === lease.holder.leaseId)).toBe(true)
  expect(events[0].ts).toBe('2009-02-13T23:31:30.000Z')
  expect(events[2].exit).toBe(7)
})

it('counts unfinished grants as censored and skips torn lines at full precision', async () => {
  const root = scratch()
  const event = (leaseId: string, event: string, ts: string) => JSON.stringify({ leaseId, event, ts, kind: 'light', pid: 4242 })
  writeFileSync(join(root, 'journal.1.jsonl'), event('done', 'request', '2026-01-01T00:00:00.000Z') + '\n')
  writeFileSync(join(root, 'journal.jsonl'), [event('done', 'grant', '2026-01-01T00:00:00.123Z'), event('done', 'release', '2026-01-01T00:00:00.456Z'), event('crash', 'grant', '2026-01-01T00:00:01.000Z'), '{torn'].join('\n'))
  const result = readSuiteLockJournal(root)
  expect(result.censored).toBe(1)
  expect(result.grantsWithoutRequest).toBe(1)
  expect(result.invalidLines).toBe(1)
  expect(result.summary.light!.hold.p50).toBe(0.333)
  expect(result.summary.light!.wait.p90).toBe(0.123)
})

it('until censors a hold whose release is outside the requested window', async () => {
  const root = scratch()
  const events = ['request', 'grant', 'release'].map((event, index) => ({ event, leaseId: 'window', kind: 'light', ts: new Date(index * 1000).toISOString() }))
  writeFileSync(join(root, 'journal.jsonl'), events.map((event) => JSON.stringify(event)).join('\n'))
  const result = readSuiteLockJournal(root, { until: new Date(1500).toISOString() })
  expect(result.censored).toBe(1)
  expect(result.summary.light!.hold.count).toBe(0)
})

it('journal classification cannot fail acquisition on a non-string display argument', async () => {
  const root = scratch()
  const { acquireSuiteLock, releaseSuiteLock } = runtime(root)
  const lease = await acquireSuiteLock({ root, argv: [null] })
  releaseSuiteLock(lease)
  expect(readFileSync(join(root, 'journal.jsonl'), 'utf8')).toContain('"cmd":"other"')
  const unprintable = await acquireSuiteLock({ root, argv: [Object.create(null)] })
  releaseSuiteLock(unprintable)
})

it('journals a timeout without inventing a grant or a completed hold', async () => {
  const root = scratch()
  const { acquireSuiteLock, releaseSuiteLock } = runtime(root)
  const lease = await acquireSuiteLock({ root })
  try { await expect(acquireSuiteLock({ root, waitS: 0 })).rejects.toThrow('timed out') } finally { releaseSuiteLock(lease) }
  const result = readSuiteLockJournal(root)
  expect(result.tickets).toHaveLength(2)
  expect(result.tickets.filter((ticket: { timeout?: object }) => ticket.timeout)).toHaveLength(1)
  expect(result.censored).toBe(0)
  expect(result.grantsWithoutRequest).toBe(0)
})

it.each(PATH_RULES)('censors dead exclusive and static holders and reclaims their claims with the path rules of $host', async (rules) => {
  for (const staticRun of [false, true]) {
    const root = scratch()
    const { acquireSuiteLock, releaseSuiteLock } = runtime(root, rules)
    const options = { root, static: staticRun, env: { WT_SUITE_LOCK_STATIC_LANE: '1' } }
    const abandoned = await acquireSuiteLock(options)
    const lockDir = rules.paths.relative(root, abandoned.lockDir)
    expect(lockDir).toBe(staticRun ? rules.paths.join(...STATIC_LOCK_DIR) : 'lock.d')
    const file = join(root, hostSpelling(lockDir), 'holder.json')
    const holder = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, JSON.stringify({ ...holder, pid: 9999 }))
    const result = readSuiteLockJournal(root)
    expect(result.censored).toBe(1)
    expect(result.tickets[0]!.holdS).toBeNull()
    const recovered = await acquireSuiteLock({ ...options, waitS: 1 })
    releaseSuiteLock(recovered)
    expect(readSuiteLockJournal(root).grantsWithoutRequest).toBe(0)
  }
})

it('rotates at four MiB and keeps telemetry failures non-fatal', async () => {
  const root = scratch()
  const { appendSuiteLockJournal } = appendRuntime(root)
  writeFileSync(join(root, 'journal.jsonl'), 'x'.repeat(4 * 1024 * 1024 + 1))
  appendSuiteLockJournal(root, { event: 'request', leaseId: 'next' })
  expect(readFileSync(join(root, 'journal.1.jsonl'), 'utf8').length).toBe(4 * 1024 * 1024 + 1)
  expect(JSON.parse(readFileSync(join(root, 'journal.jsonl'), 'utf8')).leaseId).toBe('next')
  expect(() => appendSuiteLockJournal(join(root, 'missing'), {})).not.toThrow()
})

it('an in-flight rotation retains a concurrent append without waiting', async () => {
  const root = scratch()
  const { appendSuiteLockJournal } = appendRuntime(root)
  writeFileSync(join(root, 'journal.jsonl'), 'x'.repeat(4 * 1024 * 1024 + 1) + '\n')
  mkdirSync(join(root, 'journal-rotate.d'))
  writeFileSync(join(root, 'journal-rotate.d/holder.json'), JSON.stringify({ pid: 4242, leaseId: 'rotating' }))
  appendSuiteLockJournal(root, { event: 'request', leaseId: 'retained' })
  expect(readFileSync(join(root, 'journal.jsonl'), 'utf8')).toContain('"leaseId":"retained"')
  rmSync(join(root, 'journal-rotate.d'), { recursive: true })
  appendSuiteLockJournal(root, { event: 'request', leaseId: 'after-rotation' })
  const previous = readFileSync(join(root, 'journal.1.jsonl'), 'utf8')
  expect(previous).toContain('"leaseId":"retained"')
  expect(previous).not.toContain('"leaseId":"after-rotation"')
  expect(JSON.parse(readFileSync(join(root, 'journal.jsonl'), 'utf8')).leaseId).toBe('after-rotation')
})

function appendRuntime(root: string) {
  const sandbox = moduleSandbox({ 'node:fs': fs,
    '../artifact-server.mjs': { pidAlive: (pid: number) => pid === 4242 },
    './pid-namespace.mjs': { processStartTime: () => 1 },
  }, { process: { pid: 4242, cwd: () => root, stderr: { write: () => true } },
    Date: class extends Date { static override now() { return 1_800_000_000_000 } } })
  return sandbox.load(fileURLToPath(appendUrl)) as { appendSuiteLockJournal: (root: string, event: object) => void }
}
