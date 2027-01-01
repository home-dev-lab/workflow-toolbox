// Watcher decisions execute in-process against explicit process tables and private proc fixtures.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path, { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { missingFile } from '../../../test-support/filesystem-errors.mjs'
vi.mock('node:os', async (original) => ({ ...await original<typeof import('node:os')>(), tmpdir: (await import('../../../test-support/host-volume.mjs')).hostTmpdir, homedir: () => '/fixture/home' }))
vi.mock('node:fs', async (original) => {
  const { lotSevenFiles } = await import('./helpers/lot-seven-files.js')
  return lotSevenFiles(await original<typeof import('node:fs')>())
})
// @ts-expect-error ESM fixture executes the unchanged watcher with an isolated virtual host.
import { runWatcherScenario } from '../../../test-support/orphan-watch-scenario.mjs'
// @ts-expect-error runtime module
import { detectOrphanWatchers, terminateOrphanWatchers } from '../../../../plugin/bin/lib/lane-watcher-orphans.mjs'
// @ts-expect-error runtime module
import { createProcfs } from '../../../../plugin/bin/lib/host/procfs.mjs'
// @ts-expect-error runtime module
import { classifyIdleHelper, idleHelperEvents } from '../../../../plugin/bin/lib/resolved-binary.mjs'
// @ts-expect-error runtime module
import { isLiveSandboxedLane, laneDescendantPids, posixCommandArgs, reportableOpencodeArgv } from '../../../../plugin/bin/lib/lane-live-scan.mjs'
// @ts-expect-error runtime module
import { ancestorPids, isOpencodeCommand, ownedOpencodePids, reportUnattributed } from '../../../../plugin/bin/lib/lane-opencode-attribution.mjs'
// @ts-expect-error runtime module
import { sessionLauncherNotice, launcherRestartFlag } from '../../../../plugin/bin/lib/launcher-routing.mjs'
// @ts-expect-error runtime module
import { cleanupProcessSnapshotOptions } from '../../../../plugin/bin/lib/host/process-snapshot-budget.mjs'

const WATCHER = fileURLToPath(new URL('../../../../plugin/bin/wt-lane-orphan-watch.mjs', import.meta.url))
type Row = { pid: number; ppid: number; command: string; startTime: number; cwd: string; argv?: string[]; elapsedMs?: number }
const row = (pid: number, ppid: number, command: string): Row => ({ pid, ppid, command, startTime: pid, cwd: path.resolve('/project') })

function withTempDir(run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'wt-lane-orphan-watch-'))
  try { return run(root) } finally { rmSync(root, { recursive: true, force: true }) }
}

function processFixture(root: string, pid: number, cwd: string, ppid = 1, startTime = pid, watcher = true) {
  const dir = join(root, String(pid)); mkdirSync(dir)
  writeFileSync(join(dir, 'cmdline'), `/usr/bin/node\0/plugin/bin/${watcher ? 'wt-lane-orphan-watch.mjs' : 'other.mjs'}\0`)
  const fields = Array.from({ length: 20 }, () => '0'); fields[0] = 'S'; fields[1] = String(ppid); fields[19] = String(startTime)
  writeFileSync(join(dir, 'stat'), `${pid} (node) ${fields.join(' ')}\n`)
  symlinkSync(cwd, join(dir, 'cwd'))
}

function watcherHost(tables: Row[][], records: object[] = [], env: Record<string, string> = {}) {
  let sweep = 0, stdout = '', stderr = ''
  const calls: unknown[][] = []
  const process = { pid: 999, argv: ['node', WATCHER, '--project', '/project'], cwd: () => '/project', exitCode: 0,
    env: { WT_LANE_WATCH_TEST_MAX_SWEEPS: String(tables.length), CLAUDE_CODE_SESSION_ID: 'slot-owner', ...env },
    stdout: { write: (text: string) => { stdout += text } }, stderr: { write: (text: string) => { stderr += text } } }
  const current = () => tables[sweep]!
  const inspectProcess = (pid: number) => { const found = current().find(item => item.pid === pid); return found ? { ...found, argv: found.argv ?? posixCommandArgs(found.command) } : null }
  const context = { process, path, URL, Date: class extends Date {
    constructor(value: string | number = 1_800_000_000_000) { super(value) }
    static override now() { return 1_800_000_000_000 }
  },
    fileURLToPath, isLiveSandboxedLane, laneDescendantPids, posixCommandArgs, reportableOpencodeArgv,
    ancestorPids, isOpencodeCommand, ownedOpencodePids, reportUnattributed, idleHelperEvents, sessionLauncherNotice, launcherRestartFlag,
    terminateWatchers: () => ({ status: 'known', orphans: [], reports: [], killed: [] }),
    stagingLaneDirs: () => [], registeredWorktrees: () => ({ status: 'known', worktrees: [] }), suiteUmbrellaWorktrees: () => ({ status: 'known', worktrees: [] }),
    createWatcherRecordReader: () => ({ read: () => records, settle: () => {} }), createLaneExitNotices: () => () => calls.push(['exit-notices']),
    classifyLane: () => ({ status: 'running', child: 'running' }), inspectProcess, latestWorktreeWrite: () => ({ status: 'known', at: 1_800_000_000_000 }),
    listProcessTable: (_adapter: unknown, listing: unknown) => { calls.push(['list', listing]); return { supported: true, processes: current() } }, listProcessRelationships: () => ({ status: 'known', processes: [] }),
    listBrokers: () => ({ supported: false }), hostAdapter: {}, cleanupProcessSnapshotOptions, resolvePluginDataDir: () => ({ dir: '/data' }),
    resolveWorkflowToolboxOption: orphanWatchOption,
    appendSupervisorJournal: (dir: string, event: object) => calls.push(['journal', dir, event]), argvSummary: (argv: string[]) => argv.join(' '),
    writeLauncherLine: (text: string) => { stdout += `${text}\n` }, shellQuote: (text: string) => `'${text}'`,
    setImmediate: (fn: () => void) => { sweep++; calls.push(['yield', sweep]); queueMicrotask(fn) } }
  const source = readFileSync(WATCHER, 'utf8').replace(/^#![^\n]*\n/, '').replace(/^import .*\n/gm, '').replaceAll('import.meta.url', JSON.stringify(pathToFileURL(WATCHER).href))
  const completion = runInNewContext(`${source.replace('main().then', 'globalThis.completion = main().then')}\nglobalThis.completion`, context)
  return Promise.resolve(completion).then(() => ({ status: process.exitCode, stdout, stderr, calls }))
}

const warned = (stdout: string) => [...stdout.matchAll(/WARNING: unattributed opencode pid=(\d+)/g)].map(match => Number(match[1]))
const READ_FAILED = 'watcher orphan detection /proc read failed: EIO; will retry'
const RECOVERED = 'watcher orphan detection recovered: /proc read succeeded'
const MISSING_ROOT = 'watcher orphan detection unavailable on this platform: /proc required'

describe('procfs availability', () => {
  it.each(['darwin', 'win32'])('preserves the unsupported-platform verdict on %s without filesystem reads', platform => {
    const exists = vi.fn(() => true), readdir = vi.fn(empty)
    expect(detectOrphanWatchers({ platform, procfs: createProcfs({ platform, exists, readdir }) })).toEqual({ status: 'unavailable', reason: MISSING_ROOT, orphans: [], reports: [] })
    expect(exists).not.toHaveBeenCalled(); expect(readdir).not.toHaveBeenCalled()
    expect(terminateOrphanWatchers({ platform: 'linux', procfs: createProcfs({ platform: 'linux', exists: () => true, readdir: () => { throw Object.assign(new Error('read'), { code: 'EIO' }) } }) })).toMatchObject({ retryable: true, reason: READ_FAILED, killed: [] })
  })
  it('distinguishes a missing root from an unreadable root without attempting a listing', () => {
    const exists = vi.fn(() => false), readdir = vi.fn(empty)
    const stat = vi.fn(missingFile)
    const procfs = createProcfs({ platform: 'linux', exists, stat, readdir })
    expect(detectOrphanWatchers({ platform: 'linux', procfs })).toEqual({ status: 'unavailable', reason: MISSING_ROOT, orphans: [], reports: [] })
    expect(exists).toHaveBeenCalledExactlyOnceWith('/proc'); expect(readdir).not.toHaveBeenCalled()
    stat.mockImplementation(() => { throw Object.assign(new Error('lookup'), { code: 'EACCES' }) })
    expect(detectOrphanWatchers({ platform: 'linux', procfs })).toMatchObject({ status: 'unavailable', retryable: true, reason: 'watcher orphan detection /proc read failed: EACCES; will retry' })
  })
  it('a false existence lookup still lists a root whose stat succeeds', () => {
    const stat = vi.fn(() => ({})), readdir = vi.fn(empty)
    expect(detectOrphanWatchers({ platform: 'linux', procfs: createProcfs({ platform: 'linux', exists: () => false, stat, readdir }) })).toEqual({ status: 'known', orphans: [], reports: [] })
    expect(stat).toHaveBeenCalledExactlyOnceWith('/proc'); expect(readdir).toHaveBeenCalledExactlyOnceWith('/proc')
  })
  it('a pid that exits during the listing reads as gone, not as an unavailable table', () => withTempDir(root => {
    const readdir = vi.fn((_dir: string, options?: { withFileTypes?: boolean }) => {
      if (options?.withFileTypes) throw Object.assign(new Error('process disappeared'), { code: 'ENOENT' })
      return ['1', '77', 'self', 'uptime']
    })
    expect(detectOrphanWatchers({ platform: 'linux', selfPid: 999, procRoot: root, procfs: createProcfs({ platform: 'linux', exists: () => true, readdir }) })).toMatchObject({ status: 'known' })
  }))
})

describe('procfs failures never authorize signals', () => {
  it.each(['EACCES', 'EPERM', 'EIO'])('preserves root lookup error %s', code => {
    const readdir = vi.fn(empty), kill = vi.fn()
    const procfs = createProcfs({ platform: 'linux', exists: () => false, stat: () => { throw Object.assign(new Error('lookup'), { code }) }, readdir })
    expect(terminateOrphanWatchers({ platform: 'linux', procfs, kill })).toEqual({ status: 'unavailable', retryable: true, reason: `watcher orphan detection /proc read failed: ${code}; will retry`, orphans: [], reports: [], killed: [] })
    expect(readdir).not.toHaveBeenCalled(); expect(kill).not.toHaveBeenCalled()
  })
  it.each(['EACCES', 'EPERM', 'EIO', 'ENOENT', undefined])('reports retryable read failure %s', code => {
    const readdir = vi.fn(() => { throw Object.assign(new Error('seeded read failure'), code ? { code } : {}) }), kill = vi.fn()
    const procfs = createProcfs({ platform: 'linux', exists: () => true, readdir })
    expect(terminateOrphanWatchers({ platform: 'linux', procfs, kill })).toEqual({ status: 'unavailable', retryable: true, reason: `watcher orphan detection /proc read failed: ${code ?? 'Error: seeded read failure'}; will retry`, orphans: [], reports: [], killed: [] })
    expect(readdir).toHaveBeenCalledExactlyOnceWith('/proc'); expect(kill).not.toHaveBeenCalled()
  })
})

describe('watcher recovery episodes', () => {
  it.each([
    { name: 'repeated episodes', outcomes: [null, 'EIO', 'EIO', null, null, 'EIO', null], expected: [READ_FAILED, RECOVERED, READ_FAILED, RECOVERED] },
    { name: 'intervening missing root', outcomes: ['EIO', 'missing', 'missing', null, null], expected: [READ_FAILED, MISSING_ROOT, RECOVERED] },
    { name: 'missing root before read failure', outcomes: ['missing', 'EIO', 'EIO', null], expected: [MISSING_ROOT, READ_FAILED, RECOVERED] },
    { name: 'changed failure reason', outcomes: ['EIO', 'EPERM', 'EPERM', null], expected: [READ_FAILED, 'watcher orphan detection /proc read failed: EPERM; will retry', RECOVERED] },
  ])('reports ordered notices for $name', async ({ outcomes, expected }) => {
    const result = await runWatcherScenario(outcomes)
    expect(result.status, result.stderr).toBe(0); expect(result.stdout.split('\n').filter(Boolean)).toEqual(expected)
    expect(result.stderr).toContain(`test sweep limit reached (${outcomes.length}/${outcomes.length})`)
  })
  it.each(['EIO', 'EPERM', 'EACCES'])('injected detector recovers from %s', async code => {
    const result = await runWatcherScenario([code, null, code, null])
    expect(result.status, result.stderr).toBe(0)
    const failure = `watcher orphan detection /proc read failed: ${code}; will retry`
    expect(result.stdout.split('\n').filter(Boolean)).toEqual([failure, RECOVERED, failure, RECOVERED])
    expect(result.calls.filter((call: unknown[]) => call[0] === 'detect')).toEqual([['detect', 0], ['detect', 1], ['detect', 2], ['detect', 3]])
  })
})

describe('watcher process listing', () => {
  it.each([
    { name: 'the default', env: {}, remainingMs: 15_000, warnings: 0 },
    { name: 'a valid setting', env: { WT_PROCESS_CLEANUP_TIMEOUT_MS: '4000' }, remainingMs: 4_000, warnings: 0 },
    { name: 'an invalid setting', env: { WT_PROCESS_CLEANUP_TIMEOUT_MS: '15s' }, remainingMs: 15_000, warnings: 1 },
  ])('gives each sweep its own extra time from $name', async ({ env, remainingMs, warnings }) => {
    const warn = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    try {
      const result = await watcherHost([[], []], [], env)
      expect(result.stderr).not.toContain('sweep failed')
      const listings = result.calls.filter((call) => call[0] === 'list').map((call) => call[1])
      expect(listings).toEqual([{ retryBudget: { remainingMs } }, { retryBudget: { remainingMs } }])
      expect(listings[0]).not.toBe(listings[1])
      expect(warn.mock.calls.filter(([text]) => String(text).startsWith('WT_PROCESS_CLEANUP_TIMEOUT_MS: "15s"'))).toHaveLength(warnings)
    } finally { warn.mockRestore() }
  })
})

describe('watcher records and helper decisions', () => {
  it('emits once for a helper older than five minutes and not at the boundary', async () => {
    const helper = { ...row(701, 1, '/usr/bin/codex app-server'), argv: ['/usr/bin/codex', 'app-server'], elapsedMs: 300_001 }
    const result = await watcherHost([[helper, helper, { ...helper, pid: 702, elapsedMs: 300_000 }]])
    expect(result.status, result.stderr).toBe(0); expect(result.stdout.match(/IDLE HELPER safe to stop/g)).toHaveLength(1)
    expect(result.stdout).toContain('pid=701'); expect(result.stdout).not.toContain('pid=702')
  })
  it('attributes a slotted lane and emits its decision-needed event', async () => {
    const record = { runId: '10-20', state: 'decision-needed', owner: 'session', ownerSessionId: 'slot-owner', worktree: '/project', childPid: 77,
      __supervisionSlot: 'critic-Z', timeoutAt: '2026-09-21T12:00:00.000Z', decisionDueAt: '2026-09-21T12:05:00.000Z', defaultDecision: 'extend', workerArgv: [], evidence: {} }
    const result = await watcherHost([[row(77, 1, 'opencode run lane')]], [record])
    expect(result.status, result.stderr).toBe(0); expect(result.stdout).toContain('LANE decision-needed:')
    expect(result.stdout).not.toContain('unattributed opencode'); expect(result.stdout).toContain('--slot \'critic-Z\' --decision extend')
  })
  it('uses the same strict five-minute boundary for a Windows command line', () => {
    const classify = (ageSeconds: number) => classifyIdleHelper({ argv: [], command: 'C:\\tools\\codex.exe app-server', ageSeconds, relatedToTask: false, thresholdSeconds: 300 })
    expect(classify(300)).toMatchObject({ helper: true, safeToStop: false }); expect(classify(300.001)).toMatchObject({ helper: true, safeToStop: true })
  })
  it('isLiveSandboxedLane requires the bwrap launch line AND a live status', () => {
    const bwrap = { sandbox: 'lane sandbox: bwrap (opencode; …)' }
    expect(isLiveSandboxedLane(bwrap, { status: 'running' })).toBe(true); expect(isLiveSandboxedLane(bwrap, { status: 'decision-needed' })).toBe(true)
    expect(isLiveSandboxedLane(bwrap, { status: 'worker-gone-child-alive' })).toBe(false); expect(isLiveSandboxedLane(bwrap, { status: 'unknown' })).toBe(false)
    expect(isLiveSandboxedLane({ sandbox: 'lane sandbox: none (bubblewrap sandbox is Linux-only)' }, { status: 'running' })).toBe(false); expect(isLiveSandboxedLane({}, { status: 'running' })).toBe(false)
  })
  it('laneDescendantPids follows ppid links from verified roots only', () => {
    const rows = [{ pid: 10, ppid: 1 }, { pid: 11, ppid: 10 }, { pid: 12, ppid: 11 }, { pid: 13, ppid: 12 }, { pid: 20, ppid: 1 }, { pid: 21, ppid: 20 }, { pid: 30 }]
    expect([...laneDescendantPids([10], rows)].sort()).toEqual([10, 11, 12, 13]); expect([...laneDescendantPids([], rows)]).toEqual([]); expect([...laneDescendantPids([1], rows)]).toEqual([])
  })
  it('returns unavailable rather than zero orphans without Linux procfs', () => {
    expect(detectOrphanWatchers({ platform: 'darwin' })).toEqual({ status: 'unavailable', reason: MISSING_ROOT, orphans: [], reports: [] })
  })
})

describe('private proc fixture identity', () => {
  it('names and signals only a watcher with deleted cwd and init parent', () => withTempDir(root => {
    processFixture(root, 101, '/tmp/doomed (deleted)'); processFixture(root, 102, '/tmp/live'); processFixture(root, 103, '/tmp/other (deleted)', 1, 103, false)
    processFixture(root, 104, '/tmp/not-reparented (deleted)', 77); processFixture(root, 105, '/tmp/self (deleted)')
    const signaled: unknown[] = []
    const result = terminateOrphanWatchers({ procRoot: root, platform: 'linux', selfPid: 105, kill: (pid: number, signal: string) => signaled.push([pid, signal]) })
    expect(result.status).toBe('known'); expect(result.orphans.map((item: Row) => item.pid)).toEqual([101]); expect(result.reports.map((item: Row) => item.pid)).toEqual([104])
    expect(result.killed).toEqual([101]); expect(signaled).toEqual([[101, 'SIGTERM']])
  }))
  it('revalidates identity and both orphan discriminators before signaling the exact pid', () => withTempDir(root => {
    processFixture(root, 201, '/tmp/doomed (deleted)', 1, 10)
    const first = detectOrphanWatchers({ procRoot: root, platform: 'linux', selfPid: 999 }), kill = vi.fn()
    writeFileSync(join(root, '201/stat'), '201 (node) S 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 11\n')
    expect(terminateOrphanWatchers({ procRoot: root, platform: 'linux', selfPid: 999, candidates: first.orphans, kill }).killed).toEqual([]); expect(kill).not.toHaveBeenCalled()
  }))
  it('reports a watcher whose cwd cannot be classified instead of signaling it', () => withTempDir(root => {
    processFixture(root, 301, '/tmp/unknown'); unlinkSync(join(root, '301/cwd'))
    const kill = vi.fn(), result = terminateOrphanWatchers({ procRoot: root, platform: 'linux', selfPid: 999, kill })
    expect(result.reports).toMatchObject([{ pid: 301, reason: 'cwd unreadable; no signal sent' }]); expect(kill).not.toHaveBeenCalled()
  }))
})

describe('watcher process-table attribution', () => {
  it('attributes a live sandboxed lane through descendants and warns on unowned and unsandboxed nested calls', async () => {
    const rows = [row(10, 1, 'bwrap --args'), row(11, 10, 'opencode run sandboxed'), row(20, 1, 'opencode run unowned'), row(30, 1, 'sh wrapper'), row(31, 30, 'opencode run nested')]
    const records = [{ childPid: 10, sandbox: 'lane sandbox: bwrap (opencode; …)' }, { childPid: 30, sandbox: 'lane sandbox: none (disabled)' }]
    const result = await watcherHost([rows], records)
    expect(result.status, result.stderr).toBe(0); expect(warned(result.stdout)).toEqual([20, 31])
    for (const pid of [10, 11, 30]) expect(warned(result.stdout)).not.toContain(pid)
  })
  it('stays silent on live envelope calls and warns once per unknown launcher tree', async () => {
    const rows = [row(10, 1, 'node /plugin/bin/wt-opencode-envelope.mjs'), row(11, 10, 'opencode run owned-1'), row(12, 10, 'opencode run owned-2'),
      row(20, 1, 'node /other.mjs'), row(21, 20, 'opencode run other-1'), row(22, 20, 'opencode run other-2'), row(30, 1, 'opencode run direct')]
    const result = await watcherHost([rows])
    expect(result.status, result.stderr).toBe(0); expect(warned(result.stdout)).toEqual([21, 30])
    expect(result.calls.filter(call => call[0] === 'journal').map(call => (call[2] as Row).pid)).toEqual([21, 22, 30])
  })
  it('stays silent on every process of a record-less sandboxed call whose creator is alive', async () => {
    const rows = [row(10, 1, 'node creator'), row(11, 10, 'bwrap /run/wt-lane-sandbox-10-fixture'), row(12, 11, 'bwrap opencode run nested'), row(13, 12, 'sh wt-lane-net opencode run nested'), row(14, 13, 'opencode run nested')]
    const result = await watcherHost([rows])
    expect(result.status, result.stderr).toBe(0); expect(warned(result.stdout)).toEqual([])
  })
  it('warns again for the same launcher once its earlier unattributed call has gone', async () => {
    const launcher = row(10, 1, 'node /other.mjs')
    const result = await watcherHost([[launcher, row(11, 10, 'opencode run first')], [launcher], [launcher, row(12, 10, 'opencode run second')]])
    expect(result.status, result.stderr).toBe(0); expect(warned(result.stdout)).toEqual([11, 12])
    expect(result.calls.filter(call => call[0] === 'yield')).toEqual([['yield', 1], ['yield', 2]])
  })
  it('still warns on every opencode call whose envelope is dead', async () => {
    const result = await watcherHost([[row(11, 1, 'opencode run orphan-1'), row(12, 1, 'opencode run orphan-2')]])
    expect(result.status, result.stderr).toBe(0); expect(warned(result.stdout)).toEqual([11, 12])
  })
})
import { empty } from '../../../test-support/agent-results.js'
import { orphanWatchOption } from '../../../test-support/orphan-watch-options.mjs'
