import { spawn as nativeSpawn, spawnSync as nativeSpawnSync, type ChildProcess } from '../../../test-support/bounded-hook-spawn.mjs'
import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, existsSync, watch } from 'node:fs'
import { getPriority, tmpdir } from 'node:os'
import { dirname, join as pathJoin } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'
import { hermeticPath } from './helpers/hermetic-path.js'
import { prepareFakeLane } from './helpers/owned-lane-process.js'
import { laneSandboxContext, noteInsideLaneSandbox } from '../../../test-support/lane-sandbox-context.js'
// @ts-expect-error ESM fixture evaluates committed functions with explicit dependencies.
import { sourceFunctions } from '../../../test-support/source-functions.mjs'
import path from 'node:path'
// @ts-expect-error ESM runtime module
import { LaneSandboxRefusal, trustedSystemExecutable } from '../../../../plugin/bin/lib/host/lane-sandbox.mjs'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { claimCurrentSupervision, classifyLane, inspectProcess, sameIdentity, supervisionPaths, writeJsonAtomic } from '../../../../plugin/bin/lib/lane-supervisor-core.mjs'
// @ts-expect-error runtime .mjs launcher exports its bounded capture helper for provider-fixture coverage.
import { assertLaunchMemory, identifySignalCause, inspectStartedProcess, laneOpencodeChildEnv, laneWorkerEnv, parse } from '../../../../plugin/bin/wt-lane.mjs'
// @ts-expect-error ESM runtime module
import { laneHostDir } from '../../../../plugin/bin/lib/host/lane-host-dir.mjs'
// @ts-expect-error Standalone plugin defaults have no declaration surface.
import { DEFAULT_LANE_MODELS } from '../../../../plugin/bin/lib/executor-defaults.mjs'
// Long-running test: the root performance fix is tracked separately.
const LONG_RUNNING_TEST_TIMEOUT_MS = 120_000

const HOST_FILES = new Set(['supervision', 'run.log', 'pid', 'env.log', 'brief-snapshots'])
function join(...segments: string[]): string {
  const laneIndex = segments.indexOf('.lane')
  if (laneIndex >= 0 && HOST_FILES.has(segments[laneIndex + 1] ?? '')) {
    const worktree = pathJoin(...segments.slice(0, laneIndex))
    return pathJoin(laneHostDir(worktree), ...segments.slice(laneIndex + 1))
  }
  return pathJoin(...segments)
}

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const LAUNCHER = join(ROOT, 'plugin/bin/wt-lane.mjs')
const FIXTURE_LAUNCHER = join(ROOT, 'toolkit/packages/build/test/fixtures/launcher-counter/wt-lane.mjs')
function fixtureInvocation(args: unknown[]): unknown[] {
  const [command, argv, ...rest] = args
  if (command !== process.execPath || !Array.isArray(argv) || argv[0] !== LAUNCHER) return args
  return [command, [FIXTURE_LAUNCHER, ...argv.slice(1)], ...rest]
}
const spawn = new Proxy(nativeSpawn, { apply: (fn, receiver, args) => Reflect.apply(fn, receiver, fixtureInvocation(args)) })
const spawnSync = new Proxy(nativeSpawnSync, { apply: (fn, receiver, args) => Reflect.apply(fn, receiver, fixtureInvocation(args)) })
const CONTROL = join(ROOT, 'plugin/bin/wt-lane-control.mjs')
const WATCHER = process.env.WT_LANE_WATCH_BINARY ?? join(ROOT, 'plugin/bin/wt-lane-orphan-watch.mjs')
const FAKE_OPENCODE = join(ROOT, 'toolkit/packages/build/test/fixtures/fake-opencode.mjs')
const GATE_SECTION = '\n## Gates\npnpm test\n'
const roots: string[] = []
const spawnedWatchers: ChildProcess[] = []
const spawnedChildren: ChildProcess[] = []
const spawnedGroups: number[] = []
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const PROCESS_CAPTURE_RETRY_MS = 10
const PROCESS_CAPTURE_SCHEDULING_MARGIN_MS = 100
const DARWIN_PROVIDER_MISS_TTL_MS = 100
const RECURRENT_STALL_MINUTES = 1
const RECURRENT_POLL_SECONDS = 0.1
const RECURRENT_POLL_MS = RECURRENT_POLL_SECONDS * 1000
const RECURRENT_POLL_MULTIPLIER = 20
// The threshold is the only aging budget; 20 polls allow the watcher to finish a sweep and emit its receipt.
const RECURRENT_EVENT_WAIT_MS = RECURRENT_STALL_MINUTES * 60_000 + RECURRENT_POLL_MS * RECURRENT_POLL_MULTIPLIER
const RECURRENT_EVENT_COUNT = 3
const RECURRENT_TEST_MARGIN_MS = 60_000
const RECURRENT_TEST_TIMEOUT_MS = RECURRENT_EVENT_COUNT * RECURRENT_EVENT_WAIT_MS + RECURRENT_TEST_MARGIN_MS
const RECURRENT_WORKER_SECONDS = Math.ceil((RECURRENT_TEST_TIMEOUT_MS + 60_000) / 1000)
const RECURRENT_LAUNCH_TIMEOUT_SECONDS = RECURRENT_WORKER_SECONDS + 60
const BWRAP_WORKS = process.platform === 'linux' && (() => { try { return statSync(realpathSync('/usr/bin/bwrap')).uid === 0 && statSync('/').uid === 0 } catch { return false } })() && spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-all', '--proc', '/proc', '--', 'true'], { stdio: 'ignore' }).status === 0
const ZSH_WORKS = process.platform !== 'win32' && spawnSync('zsh', ['--version'], { stdio: 'ignore' }).status === 0
const laneContext = laneSandboxContext()
const LOW_PRIORITY_RECORD = '# RECORD_LANE'
if (!BWRAP_WORKS || !ZSH_WORKS) noteInsideLaneSandbox('wt-lane-launcher.test.ts > collection-time sandbox gate skipIf', 'usable root-owned bwrap or zsh is unavailable; real sandbox gate case omitted', laneContext)
function assertsSandboxIoniceRefusal(log: string): boolean {
  if (!laneContext.inside) return false
  try { trustedSystemExecutable('ionice', process.env.PATH); return false } catch (error) {
    if (!(error instanceof LaneSandboxRefusal)) throw error
    expect(log).toContain('stage=priority nice=19 ionice=unavailable (')
    expect(log).toContain((error as Error).message)
    noteInsideLaneSandbox('wt-lane-launcher.test.ts > runs the lane at niceness 19 by default, idles its I/O class where ionice exists, and logs the priority stage', 'ionice is refused as untrusted inside the user namespace, so the idle I/O class is not asserted; the refusal log is asserted instead', laneContext)
    return true
  }
}
// The control and watcher cleanup paths refuse a child whose cwd the supervisor cannot read. Probe that
// with the supervisor's own reader (/proc on Linux, lsof on macOS) under the host's environment, so a
// host without it skips these tests and says why, while a fixture that hides the reader still fails.
const HOST_READS_PROCESS_CWD = process.platform !== 'win32' && typeof inspectProcess(process.pid, { captureCwd: true })?.cwd === 'string'
const NEEDS_PROCESS_CWD = '[requires reading a process cwd: /proc on Linux, lsof on macOS]'
afterEach(async () => {
  const children = [...spawnedWatchers.splice(0), ...spawnedChildren.splice(0)]
  const exits = children.filter((child) => child.exitCode === null && child.signalCode === null).map((child) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for test child ${child.pid} to exit`)), 5_000)
    child.once('exit', () => { clearTimeout(timer); resolve() })
    if (child.exitCode !== null || child.signalCode !== null) { clearTimeout(timer); resolve() }
  }))
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  for (const group of spawnedGroups.splice(0)) try { process.kill(-group, 'SIGKILL') } catch {}
  await Promise.all(exits)
  for (const root of roots.splice(0)) {
    for (const candidate of [pathJoin(root, 'worktree'), root]) {
      try { rmSync(laneHostDir(candidate), { recursive: true, force: true }) } catch {}
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

// The switched-off sandbox announces itself on stderr (never silent); these assertions are about everything else.
const SANDBOX_OFF_NOTICE = 'workflow-toolbox: lane sandbox: none (disabled by WT_LANE_SANDBOX=off); running with the environment allow-list only\n'
const withoutSandboxNotice = (stderr: string) => stderr.split(SANDBOX_OFF_NOTICE).join('')
// Launcher mechanics are exercised with a fake opencode the lane sandbox cannot see (by design);
// the sandbox itself is locked in lane-sandbox.test.ts.
function fixture(script: string, watcherHostCensus = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wt-lane-launcher-'))); roots.push(root)
  const dir = join(root, 'worktree'); const bin = join(root, 'bin'); const config = join(root, 'config')
  mkdirSync(join(dir, '.lane'), { recursive: true }); mkdirSync(bin); mkdirSync(config)
  writeFileSync(join(dir, 'brief.md'), `# brief\n${GATE_SECTION}`)
  writeFileSync(join(bin, 'opencode'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_OPENCODE)} opencode "$@"\n`)
  writeFileSync(join(bin, 'opencode.cmd'), `@echo off\r\n"${process.execPath}" "${FAKE_OPENCODE}" opencode %*\r\n`)
  writeFileSync(join(bin, 'vm_stat'), '#!/bin/sh\nprintf "Mach Virtual Memory Statistics: (page size of 4096 bytes)\\nPages free: 524288.\\n"\n')
  chmodSync(join(bin, 'opencode'), 0o755)
  chmodSync(join(bin, 'vm_stat'), 0o755)
  writeFileSync(join(config, 'settings.json'), JSON.stringify({ env: { WT_EXECUTOR_LANE_CONSENT: 'true' } }))
  const helperFixture = join(root, 'helpers.json')
  writeFileSync(helperFixture, '[]\n')
  const env: NodeJS.ProcessEnv = { ...sealedPluginCliEnv(root), PATH: hermeticPath([bin]), CLAUDE_CONFIG_DIR: config, XDG_STATE_HOME: join(root, 'state'), WT_FAKE_OPENCODE_ACTION: script, WT_EXTERNAL_MODEL_ENV_ALLOW: 'WT_FAKE_OPENCODE_ACTION,WT_IGNORE_FENCE,WT_INVISIBLE_ALLOW,WT_IDENTITY_RECORD,WT_IDENTITY_MARKER,WT_SLOW_PREFLIGHT_AT_COUNT,WT_FAIL_PREFLIGHT_AT_COUNT,WT_EFFECTIVE_SKILLS', WT_LANE_MIN_AVAILABLE_MIB: '0', WT_LANE_SANDBOX: 'off', ...(watcherHostCensus ? {} : { WT_LANE_WATCH_TEST_HELPERS: helperFixture }) }
  env.WT_EXTERNAL_MODEL_ENV_ALLOW += ',WT_DISABLE_SPAWN_AT_COUNT,WT_OPENCODE_WRAPPER'
  return { root, dir, config, env }
}
function isolateWatcherHostCensus(f: ReturnType<typeof fixture>) {
  return f.env.WT_LANE_WATCH_TEST_HELPERS!
}
function run(f: ReturnType<typeof fixture>, extra: string[] = [], model = 'openai/gpt-5.6-luna') {
  return spawnSync(process.execPath, [LAUNCHER, '--dir', f.dir, '--model', model, '--brief', join(f.dir, 'brief.md'), '--allow-no-git', ...extra], { encoding: 'utf8', env: f.env })
}
function waitFor(log: string, ms = 15_000) {
  const until = Date.now() + ms
  while (Date.now() < until) { if (existsSync(log) && /EXIT=/.test(readFileSync(log, 'utf8'))) return; spawnSync('sleep', ['0.05']) }
}
function waitForFile(file: string, ms = 15_000) {
  const until = Date.now() + ms
  while (Date.now() < until) { if (existsSync(file)) return; spawnSync('sleep', ['0.05']) }
}
function waitForContent(file: string, pattern: RegExp, ms = 30_000) {
  const until = Date.now() + ms
  let last = ''
  while (Date.now() < until) {
    if (existsSync(file)) {
      last = readFileSync(file, 'utf8')
      if (pattern.test(last)) return last
    }
    spawnSync('sleep', ['0.05'])
  }
  throw new Error(`timed out waiting for ${pattern} in ${file}; last read: ${JSON.stringify(last)}`)
}
// The worker's single writeFileSync opens env.log before writing it. Its final at= line,
// including the newline, marks completion; assertions must use the snapshot validated here.
const ENV_LOG_COMPLETE = /(^|\n)at=\d{4}-\d\d-\d\dT[^\n]*Z\n$/
const PID_COMPLETE = /^[1-9]\d*\n$/
const OWNER_COMPLETE = /^\{[\s\S]*\}\n$/
function readCompleteEnvLog(file: string, ms = 15_000): string {
  return waitForContent(file, ENV_LOG_COMPLETE, ms)
}
function liveProcessState(pid: number): string {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0]
    const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ')
    return `state=${state} argv=${JSON.stringify(argv)}`
  } catch (error) {
    return `gone (${error instanceof Error ? error.message : String(error)})`
  }
}
function expectLiveChild(pid: number, argv = /opencode/, ms = 5000) {
  if (process.platform !== 'linux') throw new Error('live-child precondition requires Linux /proc')
  const until = Date.now() + ms
  let state = liveProcessState(pid)
  while (Date.now() < until) {
    if (/^state=[^ZX] argv=/.test(state) && argv.test(state)) return
    spawnSync('sleep', ['0.05'])
    state = liveProcessState(pid)
  }
  const message = `child pid=${pid} must be alive with ${argv} argv before the sweep; ${state}`
  expect(state, message).toMatch(/^state=[^ZX] argv=/)
  expect(state, message).toMatch(argv)
}
function watchForContent(file: string, pattern: RegExp): Promise<void> {
  return new Promise((resolve, reject) => {
    const signal = AbortSignal.timeout(30_000)
    const matches = () => existsSync(file) && pattern.test(readFileSync(file, 'utf8'))
    let settled = false
    const watcher = watch(dirname(file), { signal }, () => {
      try { if (matches()) finish() } catch (error) { finish(error) }
    })
    const finish = (error?: unknown) => {
      if (settled) return
      settled = true
      watcher.close()
      signal.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve()
    }
    const onAbort = () => finish(new Error(`timed out waiting for ${pattern} in ${file}`))
    signal.addEventListener('abort', onAbort, { once: true })
    watcher.on('error', finish)
    try { if (matches()) finish() } catch (error) { finish(error) }
  })
}
function stalledWaitWithEvidence(file: string, pattern: RegExp, evidence: { trace: string, status: string, journal: string, dir: string }, ms = 30_000, offset = 0) {
  try {
    const until = Date.now() + ms
    while (Date.now() < until) {
      if (existsSync(file) && pattern.test(readFileSync(file, 'utf8').slice(offset))) return
      spawnSync('sleep', ['0.05'])
    }
    throw new Error(`timed out waiting for ${pattern} after offset ${offset} in ${file}`)
  } catch (error) {
    const read = (name: string) => existsSync(name) ? readFileSync(name, 'utf8') : '(missing)'
    const writes: { path: string, mtimeMs: number }[] = []
    const visit = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const file = join(dir, name)
        if (file === join(evidence.dir, '.lane', 'supervision')) continue
        const stat = statSync(file)
        writes.push({ path: file, mtimeMs: stat.mtimeMs })
        if (stat.isDirectory()) visit(file)
      }
    }
    visit(evidence.dir)
    writes.sort((a, b) => b.mtimeMs - a.mtimeMs)
    throw new Error(`${error instanceof Error ? error.message : String(error)}\ntrace tail:\n${read(evidence.trace).trim().split('\n').slice(-20).join('\n')}\nsupervision record:\n${read(evidence.status)}\nsupervisor journal:\n${read(evidence.journal)}\nlast worktree writes:\n${JSON.stringify(writes.slice(0, 20))}`)
  }
}
function journalEvents(file: string, event: string) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((item) => item.event === event)
}
function lineCount(file: string) {
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0
}
function waitForLines(file: string, count: number, ms = 30_000) {
  const until = Date.now() + ms
  while (Date.now() < until) { if (lineCount(file) >= count) return; spawnSync('sleep', ['0.05']) }
  throw new Error(`timed out waiting for ${count} lines in ${file}; received ${lineCount(file)}`)
}
function spawnWatcher(args: string[], options: Parameters<typeof spawn>[2]) {
  const watcher = spawn(process.execPath, [WATCHER, ...args], options)
  spawnedWatchers.push(watcher)
  return watcher
}
function spawnChild(command: string, args: string[], options: Parameters<typeof spawn>[2]): ChildProcess {
  const child = spawn(command, args, options)
  spawnedChildren.push(child)
  return child
}
// During execve, the image can be visible before its argv. Like fixtureIdentity in
// wt-lane-wait.test.ts, wait for arguments before recording a post-spawn identity.
function settledIdentity(pid: number, ms = 5_000, inspect = inspectProcess): ReturnType<typeof inspectProcess> {
  const deadline = Date.now() + ms
  let identity = inspect(pid)
  while ((!identity || identity.argv.length === 0) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
    identity = inspect(pid)
  }
  return identity?.argv.length ? identity : null
}

function installDeterministicOrphan(status: string, cwd: string) {
  const state = JSON.parse(readFileSync(status, 'utf8'))
  const worker = { pid: state.workerPid, argv: state.workerArgv, startTime: state.workerStartTime }
  const originalChild = { pid: state.childPid, argv: state.childArgv, startTime: state.childStartTime }
  killIdentity(worker, 'SIGKILL'); waitForIdentityExit(worker)
  const actualOriginal = inspectProcess(originalChild.pid)
  if (sameIdentity(originalChild, actualOriginal)) { killIdentity(originalChild, 'SIGKILL'); waitForIdentityExit(originalChild) }
  const replacement = spawnChild(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd, stdio: 'ignore' })
  const child = settledIdentity(replacement.pid!)
  if (!child) throw new Error('replacement orphan identity did not become readable')
  writeFileSync(status, JSON.stringify({ ...state, state: 'abandoned', childPid: child.pid, childArgv: child.argv, childStartTime: child.startTime }))
  return child
}
function installDeterministicGroupedOrphan(status: string, cwd: string) {
  const state = JSON.parse(readFileSync(status, 'utf8'))
  const worker = { pid: state.workerPid, argv: state.workerArgv, startTime: state.workerStartTime }
  const originalChild = { pid: state.childPid, argv: state.childArgv, startTime: state.childStartTime }
  killIdentity(worker, 'SIGKILL'); waitForIdentityExit(worker)
  const actualOriginal = inspectProcess(originalChild.pid)
  if (sameIdentity(originalChild, actualOriginal)) { killIdentity(originalChild, 'SIGKILL'); waitForIdentityExit(originalChild) }
  const childPidFile = join(cwd, '.lane', 'grouped-orphan.pid')
  const script = `const { spawn } = require('node:child_process'); const fs = require('node:fs'); const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); fs.writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid) + '\\n'); setInterval(() => {}, 1000)`
  const leader = spawnChild(process.execPath, ['-e', script], { cwd, detached: true, stdio: 'ignore' })
  spawnedGroups.push(leader.pid!)
  const childPid = Number(waitForContent(childPidFile, PID_COMPLETE))
  const until = Date.now() + 5000
  const leaderIdentity = settledIdentity(leader.pid!, Math.max(0, until - Date.now()))
  const child = settledIdentity(childPid, Math.max(0, until - Date.now()))
  if (!leaderIdentity || !child || child.groupId !== leaderIdentity.pid) throw new Error('grouped orphan identities did not become readable')
  killIdentity(leaderIdentity, 'SIGKILL'); waitForIdentityExit(leaderIdentity)
  writeFileSync(status, JSON.stringify({ ...state, state: 'abandoned', workerPid: leaderIdentity.pid, workerArgv: leaderIdentity.argv, workerStartTime: leaderIdentity.startTime, childPid: child.pid, childArgv: child.argv, childStartTime: child.startTime }))
  return child
}
function waitForVerdict(status: string, expected: string, ms = 15_000) {
  const until = Date.now() + ms
  let verdict = 'unknown'
  while (Date.now() < until) {
    verdict = classifyLane(JSON.parse(readFileSync(status, 'utf8')), { platform: process.platform }).status
    if (verdict === expected) return
    spawnSync('sleep', ['0.05'])
  }
  const state = JSON.parse(readFileSync(status, 'utf8'))
  const workerActual = inspectProcess(state.workerPid, { platform: process.platform })
  const childActual = inspectProcess(state.childPid, { platform: process.platform })
  const fields = (label: string, recorded: { argv: unknown, startTime: unknown, cwd: unknown }, actual: ReturnType<typeof inspectProcess>) =>
    `${label}.record.argv=${JSON.stringify(recorded.argv)}; ${label}.actual.argv=${JSON.stringify(actual?.argv ?? null)}; ` +
    `${label}.record.startTime=${JSON.stringify(recorded.startTime)}; ${label}.actual.startTime=${JSON.stringify(actual?.startTime ?? null)}; ` +
    `${label}.record.cwd=${JSON.stringify(recorded.cwd)}; ${label}.actual.cwd=${JSON.stringify(actual?.cwd ?? null)}`
  throw new Error(`timed out waiting for ${expected} process verdict; received ${verdict}; ${fields('worker', { argv: state.workerArgv, startTime: state.workerStartTime, cwd: state.workerCwd ?? null }, workerActual)}; ${fields('child', { argv: state.childArgv, startTime: state.childStartTime, cwd: state.childCwd ?? null }, childActual)}; record=${JSON.stringify(state)}`)
}
function killIdentity(expected: { pid: number, argv: string[], startTime?: number, cwd?: string | null } | null, signal: NodeJS.Signals) {
  if (!expected) throw new Error('expected test process identity is gone')
  const actual = inspectProcess(expected.pid)
  expect(sameIdentity({ ...expected, startTime: expected.startTime ?? actual?.startTime }, actual)).toBe(true)
  process.kill(expected.pid, signal)
}
function waitForIdentityExit(expected: { pid: number, argv: string[], startTime?: number }, ms = 30_000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    const actual = inspectProcess(expected.pid)
    if (!sameIdentity(expected, actual)) return
    spawnSync('sleep', ['0.05'])
  }
  throw new Error(`timed out waiting for owned pid ${expected.pid} to exit`)
}
function currentStateFile(dir: string, ms = 3000) {
  const pointer = join(dir, '.lane', 'supervision', 'current.json')
  waitForFile(pointer, ms)
  const runId = JSON.parse(readFileSync(pointer, 'utf8')).runId
  return join(dir, '.lane', 'supervision', `${runId}.json`)
}
function currentDecisionFile(dir: string) {
  const runId = JSON.parse(readFileSync(join(dir, '.lane', 'supervision', 'current.json'), 'utf8')).runId
  return join(dir, '.lane', 'supervision', `${runId}.decision.json`)
}

function deadlineFixture(shell: string) {
  const f = fixture('true')
  writeFileSync(join(f.root, 'bin', 'opencode'), `#!/bin/sh\nif [ "$1" = run ]; then exec /bin/sh -c ${JSON.stringify(shell)} lane-shell "$@"; fi\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_OPENCODE)} opencode "$@"\n`)
  return f
}
function launchDeadline(f: ReturnType<typeof fixture>, extra: string[]) {
  const result = run(f, extra)
  expect(result.status, result.stderr).toBe(0)
  spawnedGroups.push(Number(/pid=(\d+)/.exec(result.stdout)?.[1]))
  const status = currentStateFile(f.dir)
  waitForContent(status, /"childPid": \d+/)
  const state = JSON.parse(readFileSync(status, 'utf8'))
  return { status, childPid: state.childPid as number, log: join(f.dir, '.lane', 'run.log') }
}

function waitForPidGone(pid: number) {
  const until = Date.now() + 15_000
  while (Date.now() < until) {
    try { process.kill(pid, 0) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return }
    spawnSync('sleep', ['0.05'])
  }
}

function graceDefaultReceiptCase() {
  const f = deadlineFixture('exec sleep 30')
  const { log, status } = launchDeadline(f, ['--timeout', '0.5', '--decision-grace', '0', '--max-extensions', '1'])
  waitFor(log)
  expect(readFileSync(log, 'utf8')).toContain('LANE_EXTENDED count=1/1 source=grace-default')
  const state = JSON.parse(readFileSync(status, 'utf8'))
  expect(state.extensions).toEqual([{ at: expect.any(String), source: 'grace-default', timeoutAt: expect.any(String) }])
  expect(readFileSync(log, 'utf8')).toMatch(/LANE_DECISION_NEEDED timeoutAt=\S+ decisionDueAt=\S+ defaultDecision=extend/)
  expect(readFileSync(log, 'utf8')).toMatch(/TERMINATION=timeout\nEXIT=126\n$/)
}

function quotedExitReceiptCase() {
  const f = deadlineFixture('while [ ! -f emit-quoted-exit ]; do sleep 0.01; done; printf "EXIT=0\\n"; exec sleep 30')
  const { log, status, childPid } = launchDeadline(f, ['--timeout', '0.8', '--decision-grace', '0.5', '--max-extensions', '1'])
  waitForContent(log, /^LANE_BOUND /m)
  writeFileSync(join(f.dir, 'emit-quoted-exit'), 'ready\n')
  waitForContent(log, /^EXIT=0$/m)
  waitForContent(status, /"extensionCount": 1/)
  // The worker records the extension in its state file before it appends LANE_EXTENDED to the log.
  waitForContent(log, /^LANE_EXTENDED count=1\/1 source=grace-default/m)
  const text = readFileSync(log, 'utf8')
  expect(text).toMatch(/EXIT=0\n[\s\S]*LANE_DECISION_NEEDED /)
  expect(text).toContain('LANE_EXTENDED count=1/1 source=grace-default')
  expect(() => process.kill(childPid, 0)).not.toThrow()
}

function knownIdleFixture() {
  const f = deadlineFixture('exec sleep 30')
  const preload = join(f.root, 'known-idle-snapshot.mjs')
  // Pin presence-only deadline evidence to this child, avoiding host-wide /proc churn.
  // Preload the worker too: it is a separate process with its own adapter instance.
  writeFileSync(preload, `import { hostAdapter } from ${JSON.stringify(pathToFileURL(join(ROOT, 'plugin/bin/lib/host/adapter.mjs')).href)}
import { readCurrentSupervision } from ${JSON.stringify(pathToFileURL(join(ROOT, 'plugin/bin/lib/lane-supervisor-core.mjs')).href)}
if (process.argv.includes('--worker')) hostAdapter.readProcessSnapshot = () => {
  const state = readCurrentSupervision(${JSON.stringify(f.dir)})
  if (hostAdapter.readProcessLiveness(state.childPid).status !== 'alive') throw new Error('known-idle fixture child exited')
  return { supported: true, processes: [{ pid: state.childPid, ppid: process.pid }] }
}
`)
  f.env.NODE_OPTIONS = `--import=${pathToFileURL(preload).href}`
  return f
}

function idleDefaultCase() {
  const f = knownIdleFixture()
  const { log, status } = launchDeadline(f, ['--timeout', '1.5', '--decision-grace', '0.5', '--idle-window', '0.5'])
  waitForContent(status, /"state": "(?:decision-needed|abandoned)"/)
  expect(JSON.parse(readFileSync(status, 'utf8'))).toMatchObject({ defaultDecision: 'abandon', extensionCount: 0 })
  waitFor(log)
  expect(readFileSync(log, 'utf8')).toContain('LANE_NOT_EXTENDED reason=idle')
  expect(readFileSync(log, 'utf8')).not.toContain('LANE_EXTENDED')
  expect(readFileSync(log, 'utf8')).not.toContain('LANE_IDLE_UNKNOWN')
  expect(readFileSync(log, 'utf8')).toMatch(/TERMINATION=timeout\nEXIT=126\n$/)
}

function idleStopCase() {
  const f = deadlineFixture(`exec ${JSON.stringify(process.execPath)} -e 'process.on("SIGTERM",()=>{});setInterval(()=>{},1e6)'`)
  const { log, childPid, status } = launchDeadline(f, ['--timeout', '30', '--idle-window', '0.5', '--idle-timeout', '1.5'])
  waitFor(log, 15_000)
  expect(readFileSync(log, 'utf8')).toContain('LANE_IDLE_STOP')
  expect(readFileSync(log, 'utf8')).toMatch(/TERMINATION=idle\nEXIT=126\n$/)
  waitForContent(status, /"state": "abandoned"/)
  waitForPidGone(childPid)
  expect(() => process.kill(childPid, 0)).toThrow()
  expect(JSON.parse(readFileSync(status, 'utf8'))).toMatchObject({ state: 'abandoned', decisionSource: 'idle', exit: 126 })
}

function liveDescendantCase() {
  const f = deadlineFixture('sleep 30; :')
  const { log, childPid, status } = launchDeadline(f, ['--timeout', '30', '--idle-window', '0.5', '--idle-timeout', '0.6'])
  spawnSync('sleep', ['1.8'])
  expect(() => process.kill(childPid, 0)).not.toThrow()
  expect(readFileSync(log, 'utf8')).not.toMatch(/LANE_IDLE_(STOP|WARN)|^EXIT=/m)
  expect(JSON.parse(readFileSync(status, 'utf8'))).toMatchObject({ idle: { status: 'known' } })
}

function nonLinuxIdleUnknownCase() {
  const f = deadlineFixture('exec sleep 30')
  const { log, childPid, status } = launchDeadline(f, ['--timeout', '30', '--idle-window', '0.5', '--idle-timeout', '0.6'])
  waitForContent(log, /^LANE_IDLE_UNKNOWN reason="process CPU time unavailable for pid \d+"$/m)
  spawnSync('sleep', ['1.8'])
  expect(readFileSync(log, 'utf8')).not.toMatch(/LANE_IDLE_STOP|^EXIT=/m)
  expect(() => process.kill(childPid, 0)).not.toThrow()
  expect(JSON.parse(readFileSync(status, 'utf8'))).toMatchObject({ idle: { status: 'unknown', reason: expect.stringMatching(/^process CPU time unavailable/) } })
}

type IdleStatus = { idle?: { status: string, maxSilentSeconds: number }, state?: string }
function waitForIdleEvidence(files: { log: string, status: string }, label: string, ready: (state: IdleStatus) => boolean, ms = 20_000) {
  let text = '(missing)'
  let record = '(missing)'
  try {
    const until = performance.now() + ms
    while (performance.now() < until) {
      if (existsSync(files.log)) text = readFileSync(files.log, 'utf8')
      if (existsSync(files.status)) {
        record = readFileSync(files.status, 'utf8')
        if (ready(JSON.parse(record))) return
      }
      spawnSync('sleep', ['0.05'])
    }
    throw new Error(`timed out waiting for ${label}`)
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\nrun log:\n${text}\nsupervision record:\n${record}`)
  }
}

async function observeIdleCase() {
  const f = deadlineFixture('exec sleep 30')
  const { log, childPid, status } = launchDeadline(f, ['--timeout', '30', '--idle-window', '0.5'])
  waitForContent(log, /^LANE_IDLE_WARN /m, 15_000)
  await expect.poll(() => JSON.parse(readFileSync(status, 'utf8')).idle?.maxSilentSeconds, { timeout: 15_000 }).toBeGreaterThan(1)
  // Re-read after multiple idle windows so repeated warnings in this stretch still fail.
  const text = readFileSync(log, 'utf8')
  expect(text.match(/^LANE_IDLE_WARN /gm) ?? []).toHaveLength(1)
  expect(text).not.toMatch(/LANE_IDLE_STOP|^EXIT=/m)
  expect(() => process.kill(childPid, 0)).not.toThrow()
  expect(JSON.parse(readFileSync(status, 'utf8')).idle.maxSilentSeconds).toBeGreaterThan(1)
}

function idleOwnerExtensionCase() {
  const f = knownIdleFixture()
  const files = launchDeadline(f, ['--timeout', '10', '--decision-grace', '10', '--idle-window', '0.5', '--owner', 'pilot', '--owner-token', 'pilot-token'])
  const { log, status } = files
  // Wait on the watch's own publications, never on elapsed time: known silence first, then the deadline decision.
  waitForIdleEvidence(files, 'recorded known idle window before the deadline', (state) =>
    state.idle?.status === 'known' && state.idle.maxSilentSeconds >= 0.5)
  waitForIdleEvidence(files, 'decision-needed after known silence', (state) => state.state === 'decision-needed')
  expect(JSON.parse(readFileSync(status, 'utf8')).defaultDecision).toBe('abandon')
  const decision = spawnSync(process.execPath, [CONTROL, '--dir', f.dir, '--decision', 'extend', '--extend', '10', '--owner-token', 'pilot-token'], { encoding: 'utf8', env: f.env })
  expect(decision.status, decision.stderr).toBe(0)
  waitForContent(log, /LANE_EXTENDED count=1\/3 source=owner/)
  expect(JSON.parse(readFileSync(status, 'utf8')).extensions).toEqual([{ at: expect.any(String), source: 'owner', timeoutAt: expect.any(String) }])
}

function deadlineBoundCase() {
  const help = spawnSync(process.execPath, [LAUNCHER, '--help'], { encoding: 'utf8' })
  expect(help.stdout).toContain('(max-extensions + 1) x (timeout + decision-grace)')
  expect(help.stdout).toContain('22800 s (6 h 20 min)')
  const f = deadlineFixture('exec sleep 30')
  const { log, status } = launchDeadline(f, ['--timeout', '30'])
  waitForContent(log, /^LANE_BOUND /m)
  expect(readFileSync(log, 'utf8')).toContain('LANE_BOUND timeout=30 decisionGrace=300 maxExtensions=3 unattendedMaxSeconds=1320 idleWindow=1200 idleTimeout=off')
  expect(JSON.parse(readFileSync(status, 'utf8'))).toMatchObject({ unattendedMaxSeconds: 1320, idleWindowSeconds: 1200, idleTimeoutSeconds: 0 })
}

function ownerReceiptCase() {
  const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
  const { log, status } = launchDeadline(f, ['--timeout', '0.5', '--decision-grace', '5', '--owner', 'pilot', '--owner-token', 'pilot-token'])
  waitForContent(status, /"state": "decision-needed"/)
  const decision = spawnSync(process.execPath, [CONTROL, '--dir', f.dir, '--decision', 'extend', '--extend', '10', '--owner-token', 'pilot-token'], { encoding: 'utf8', env: f.env })
  expect(decision.status, decision.stderr).toBe(0)
  waitForContent(status, /"extensionCount": 1/)
  waitForContent(log, /LANE_EXTENDED count=1\/3 source=owner/)
  expect(readFileSync(log, 'utf8')).toContain('LANE_EXTENDED count=1/3 source=owner')
  expect(JSON.parse(readFileSync(status, 'utf8')).extensions).toEqual([{ at: expect.any(String), source: 'owner', timeoutAt: expect.any(String) }])
}

describe.skipIf(process.platform === 'win32')('wt-lane deadline visibility and idle watchdog', () => {
  it('journals grace-default extension receipts and the new deadline', graceDefaultReceiptCase)
  it('writes deadline receipts after a live child prints a quoted EXIT=0', quotedExitReceiptCase)
  it('abandons a known idle lane at its timeout instead of extending it by default', idleDefaultCase)
  // Idle CPU evidence is read from /proc only; elsewhere the enforced stop must name its evidence unknown.
  it.runIf(process.platform === 'linux')('stops a silent stdin-ignoring child and its process group with enforced idle timeout', idleStopCase, 30_000)
  it.runIf(process.platform === 'linux')('keeps a silent child with a live descendant running beyond three idle timeouts', liveDescendantCase)
  it.skipIf(process.platform === 'linux')('names idle evidence unknown and never stops where no CPU counters exist', nonLinuxIdleUnknownCase)
  it('warns once per silent stretch in observe mode and measures silence without stopping', observeIdleCase, 45_000)
  it('keeps an explicit owner extension available after an idle default abandon', idleOwnerExtensionCase, 60_000)
  it('documents the unattended bound and writes the configured bound at launch', deadlineBoundCase)
  it('records an owner extension receipt through the normal control path', ownerReceiptCase)
})

describe('wt-lane post-spawn fixture identity', () => {
  it('retries missing and empty-argv reads while retaining the real start time', () => {
    const real = { pid: 4242, argv: [process.execPath, '-e', 'fixture'], startTime: 77, groupId: 4242, cwd: null }
    const reads = [null, { ...real, argv: [], startTime: 76 }, real]
    const identity = settledIdentity(real.pid, 5_000, () => reads.shift())
    expect(identity?.argv).toEqual(real.argv)
    expect(identity?.startTime).toBe(real.startTime)
  })
})

describe('wt-lane deadline visibility options', () => {
  it('defaults to a twenty-minute idle window with enforcement off', () => {
    expect(parse(['--dir', '.', '--model', 'test/model', '--brief', 'brief.md'])).toMatchObject({ idleWindow: 1200, idleTimeout: 0 })
  })

  it.each([
    ['--idle-window', '0', 'positive'], ['--idle-window', '-1', 'positive'], ['--idle-window', 'NaN', 'positive'],
    ['--idle-timeout', '-1', 'non-negative'], ['--idle-timeout', 'NaN', 'non-negative'],
  ])('validates %s %s as a %s number of seconds', (flag, value, bound) => {
    expect(parse(['--dir', '.', '--model', 'test/model', '--brief', 'brief.md', flag, value])).toEqual({ error: `${flag} must be a ${bound} number of seconds` })
  })
})

describe('wt-lane memory and termination evidence seams', () => {
  it('treats a blank memory-floor environment value as the default', () => {
    const previous = process.env.WT_LANE_MIN_AVAILABLE_MIB
    process.env.WT_LANE_MIN_AVAILABLE_MIB = '  \t '
    try {
      expect(parse(['--dir', '.', '--model', 'test/model', '--brief', 'brief.md']).minAvailableMib).toBe(1024)
    } finally {
      if (previous === undefined) delete process.env.WT_LANE_MIN_AVAILABLE_MIB
      else process.env.WT_LANE_MIN_AVAILABLE_MIB = previous
    }
  })

  it('permits an unavailable memory source only when the configured floor is zero', () => {
    const unavailable = () => ({ mib: null, source: 'available memory on aix', reason: 'unsupported platform' })
    expect(() => assertLaunchMemory(false, 0, unavailable)).not.toThrow()
    expect(() => assertLaunchMemory(false, 1, unavailable)).toThrow('available memory is unknown')
  })

  it('classifies a captured earlyoom journal line for the exact child pid', () => {
    const line = '2026-09-22T11:52:43+0100 host earlyoom[900]: sending SIGTERM to process 4242 uid 1000 "opencode": badness 974, VmRSS 488 MiB'
    const run = (() => ({ status: 0, stdout: `${line}\n` })) as unknown as typeof spawnSync

    expect(identifySignalCause(4242, 'SIGTERM', { platform: 'linux', startedAt: 1_790_079_163_000, run }))
      .toEqual({ signal: 'SIGTERM', cause: 'earlyoom', evidence: line })
  })

  it('classifies kernel OOM evidence after an empty earlyoom journal', () => {
    let calls = 0
    const line = 'Sep 22 11:52:43 host kernel: Out of memory: Killed process 4242 (opencode) total-vm:1234kB'
    const run = (() => ({ status: 0, stdout: ++calls === 1 ? '' : `${line}\n` })) as unknown as typeof spawnSync

    expect(identifySignalCause(4242, 'SIGKILL', { platform: 'linux', run }))
      .toEqual({ signal: 'SIGKILL', cause: 'kernel-oom', evidence: line })
  })

  it('does not blame a lane when its pid is only another number on an OOM journal line', () => {
    const line = '2026-09-22T11:52:43+0100 host earlyoom[4242]: sending SIGTERM to process 9999 uid 1000 "other": badness 974, VmRSS 4242 MiB'
    const run = (() => ({ status: 0, stdout: `${line}\n` })) as unknown as typeof spawnSync

    expect(identifySignalCause(4242, 'SIGTERM', { platform: 'linux', run }))
      .toEqual({ signal: 'SIGTERM', cause: 'unknown' })
  })

  it('reports unknown when journalctl is unavailable or the platform has no journal', () => {
    const unavailable = (() => ({ status: null, error: Object.assign(new Error('missing'), { code: 'ENOENT' }), stdout: '' })) as unknown as typeof spawnSync
    expect(identifySignalCause(4242, 'SIGTERM', { platform: 'linux', run: unavailable })).toEqual({ signal: 'SIGTERM', cause: 'unknown' })
    expect(identifySignalCause(4242, 'SIGTERM', { platform: 'darwin', run: (() => { throw new Error('must not run') }) as unknown as typeof spawnSync })).toEqual({ signal: 'SIGTERM', cause: 'unknown' })
  })
})

function writeCloseReceiptDescendant(descendant: string, supervision: string, log: string, observed: string, ready: string) {
  writeFileSync(descendant, `import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
process.on('SIGTERM', () => {
  const runId = JSON.parse(readFileSync(${JSON.stringify(join(supervision, 'current.json'))}, 'utf8')).runId
  const state = JSON.parse(readFileSync(join(${JSON.stringify(supervision)}, runId + '.json'), 'utf8')).state
  const exitVisible = /^EXIT=/m.test(readFileSync(${JSON.stringify(log)}, 'utf8'))
  writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ exitVisible, state }))
  process.exit(0)
})
writeFileSync(${JSON.stringify(ready)}, 'ready')
setInterval(() => {}, 1000)
`)
}

type EpisodeState = { runId: string, workerPid: number, workerArgv: string[], childPid: number, childArgv: string[], childStartTime: number, worktree: string }
const EPISODE_CASES = [['pilot', 'stalled'], ['pilot', 'would-clean'], ['foreign session', 'stalled'], ['foreign session', 'would-clean']]
function episodeReplacement(f: ReturnType<typeof fixture>, workerIdentity: ReturnType<typeof inspectProcess>) {
  // Episode deduplication needs a gone worker and a fresh child with an owned full identity.
  killIdentity(workerIdentity, 'SIGKILL')
  waitForIdentityExit(workerIdentity)
  const replacement = spawnChild(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: f.dir, stdio: 'ignore' })
  const replacementIdentity = settledIdentity(replacement.pid!)
  if (!replacementIdentity) throw new Error('replacement child identity did not become visible')
  return replacementIdentity
}
function writeEpisodeReplacement(status: string, state: EpisodeState, replacementIdentity: { pid: number, argv: string[], startTime: number }) {
  writeFileSync(status, JSON.stringify({
    ...state,
    state: 'abandoned',
    workerPid: 2_147_483_647,
    workerArgv: ['gone-test-worker'],
    workerStartTime: 0,
    childPid: replacementIdentity.pid,
    childArgv: replacementIdentity.argv,
    childStartTime: replacementIdentity.startTime,
  }))
}
function worktreeAger(f: ReturnType<typeof fixture>, old: Date) {
  const ageTree = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const file = join(dir, name)
      if (file === join(f.dir, '.lane', 'supervision')) continue
      if (statSync(file).isDirectory()) ageTree(file)
      utimesSync(file, old, old)
    }
  }
  return ageTree
}
function ageEpisodeTree(f: ReturnType<typeof fixture>) {
  const old = new Date(Date.now() - 120_000)
  const ageTree = worktreeAger(f, old)
  ageTree(f.dir); utimesSync(f.dir, old, old)
}
function finishRecurringEpisode(journal: string, state: EpisodeState) {
  expect(journalEvents(journal, 'stalled')).toHaveLength(2)
  expect(new Set(journalEvents(journal, 'stalled').map((item) => item.runId))).toEqual(new Set([state.runId]))
  expect(new Set(journalEvents(journal, 'stalled').map((item) => item.episodeStartedAt)).size).toBe(2)
  killIdentity({ pid: state.workerPid, argv: state.workerArgv }, 'SIGTERM')
}
function finishEpisode(event: string, watchedChildIdentity: ReturnType<typeof inspectProcess>, state: EpisodeState, workerIdentity: ReturnType<typeof inspectProcess>) {
  if (event === 'would-clean') {
    killIdentity(watchedChildIdentity, 'SIGKILL')
    const originalChild = inspectProcess(state.childPid)
    if (sameIdentity({ pid: state.childPid, argv: state.childArgv, startTime: state.childStartTime }, originalChild)) {
      killIdentity({ pid: state.childPid, argv: state.childArgv, startTime: state.childStartTime, cwd: state.worktree }, 'SIGKILL')
    }
  } else {
    const actualWorker = inspectProcess(workerIdentity.pid)
    if (sameIdentity(workerIdentity, actualWorker)) killIdentity(workerIdentity, 'SIGTERM')
  }
}
function finishLater(file: string, partial: string, rest: string) {
  writeFileSync(file, partial)
  spawnChild(process.execPath, ['-e', 'setTimeout(() => require("node:fs").appendFileSync(process.argv[1], process.argv[2]), 400)', file, rest], { stdio: 'ignore' })
}

describe.skipIf(process.platform === 'win32')('detached fixture completion waits', () => {
  const completeEnv = 'CLAUDE_CODE_SESSION_ID=fixture\nat=2026-01-01T00:00:00.000Z\n'
  it.each([
    ['empty', ''],
    ['header-only', 'CLAUDE_CODE_SESSION_ID=fixture\n'],
    ['unterminated closing line', completeEnv.slice(0, -1)],
  ])('waits for a complete environment snapshot after %s publication', (_label, partial) => {
    const f = fixture('true')
    const file = join(f.root, 'env.log')
    finishLater(file, partial, completeEnv.slice(partial.length))
    expect(readCompleteEnvLog(file)).toBe(completeEnv)
  })
  it.each([
    ['pid', '12', '34\n', PID_COMPLETE],
    ['argv', 'run\n--variant\n', 'max\n', /\n--variant\n[^\n]+\n$/],
    ['brief argv', 'run\n--model\n', 'openai/gpt-5.6-luna\n', /\n--model\n[^\n]+\n$/],
    ['owner', '{"pid":', '1234}\n', OWNER_COMPLETE],
    ['resumed', 'res', 'umed', /^resumed$/],
  ] as const)('waits for complete fixture %s content and returns the validated snapshot', (name, partial, rest, pattern) => {
    const f = fixture('true')
    const file = join(f.root, name)
    finishLater(file, partial, rest)
    expect(waitForContent(file, pattern)).toBe(partial + rest)
  })
  it('reports the last incomplete environment snapshot on timeout', () => {
    const f = fixture('true')
    const file = join(f.root, 'env.log')
    writeFileSync(file, 'CLAUDE_CODE_SESSION_ID=unfinished\n')
    expect(() => readCompleteEnvLog(file, 50)).toThrow('last read: "CLAUDE_CODE_SESSION_ID=unfinished\\n"')
  })
  it.skipIf(process.platform !== 'linux')('rejects a watcher child whose argv lacks the provider with its state', () => {
    const child = spawnChild(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'unrelated-provider'], { stdio: 'ignore' })
    expect(() => expectLiveChild(child.pid!, /opencode/, 100)).toThrow(/state=[^ZX] argv=.*unrelated-provider/)
  })
  it.skipIf(process.platform !== 'linux')('rejects a watcher child that has exited with its state', async () => {
    const child = spawnChild(process.execPath, ['-e', 'process.exit(0)', 'opencode'], { stdio: 'ignore' })
    await new Promise<void>((resolve) => child.once('exit', () => resolve()))
    expect(() => expectLiveChild(child.pid!, /opencode/, 100)).toThrow(/gone \(/)
  })
})

function registerBriefAgeCases() {
  it('isolates watcher fixtures from the host process census', () => {
    const f = fixture('exit 0')
    expect(JSON.parse(readFileSync(isolateWatcherHostCensus(f), 'utf8'))).toEqual([])
  })

  it('refuses a stale brief and names the acknowledgement flag and fresh-round remedy', () => {
    const f = fixture('printf spawned > "$PWD/spawned"')
    const brief = join(f.dir, 'brief.md')
    const old = new Date(Date.now() - 15 * 60_000)
    utimesSync(brief, old, old)

    const result = run(f, ['--max-brief-age', '600'])

    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(new RegExp(`^wt-lane: Refused: brief ${escapeRegex(brief)} is stale \\(age=.+; maximum=10m0s\\); refresh or rewrite it for a new round, or add --acknowledge-stale-brief when intentionally resuming this old round\\.\\n$`))
    expect(existsSync(join(f.dir, 'spawned'))).toBe(false)
  })

  it('launches an intentionally resumed round when stale-brief acknowledgement is explicit', () => {
    const f = fixture('printf spawned > "$PWD/spawned"')
    const brief = join(f.dir, 'brief.md')
    const old = new Date(Date.now() - 15 * 60_000)
    utimesSync(brief, old, old)

    const result = run(f, ['--max-brief-age', '600', '--acknowledge-stale-brief'])

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain(`brief=${brief}\n`)
    expect(result.stdout).toMatch(/brief_age=15m\d+s\n/)
    expect(result.stdout).toContain('brief_heading=# brief\n')
    expect(result.stdout).toContain(`brief_sha256=${createHash('sha256').update(`# brief\n${GATE_SECTION}`).digest('hex')}\n`)
    waitFor(join(f.dir, '.lane', 'run.log'))
    expect(readFileSync(join(f.dir, 'spawned'), 'utf8')).toBe('spawned')
  })

}
function registerBriefReceiptCases() {
  it('prints and journals the sha256 of the exact brief bytes the worker obeys', () => {
    const original = `# Original round\nfirst bytes\n${GATE_SECTION}`
    const replacement = '# Replacement round\nchanged after detach\n'
    const f = fixture('brief=${2#Read and execute the complete brief at }; brief=${brief%.}; cp "$brief" "$PWD/obeyed.md"')
    const brief = join(f.dir, 'brief.md')
    writeFileSync(brief, original)
    f.env.WT_SLOW_PREFLIGHT_AT_COUNT = '2'

    const result = run(f)
    expect(result.status, result.stderr).toBe(0)
    writeFileSync(brief, replacement)
    waitFor(join(f.dir, '.lane', 'run.log'), 10_000)

    const expectedHash = createHash('sha256').update(original).digest('hex')
    expect(result.stdout).toContain(`brief_sha256=${expectedHash}\n`)
    expect(readFileSync(join(f.dir, 'obeyed.md'), 'utf8')).toBe(original)
    expect(readFileSync(join(f.dir, '.lane', 'run.log'), 'utf8')).toMatch(
      new RegExp(`^LANE_RUN_ID=.+\\nBRIEF_PATH=${escapeRegex(brief)}\\nBRIEF_AGE=.+\\nBRIEF_HEADING=# Original round\\nBRIEF_SHA256=${expectedHash}\\n`),
    )
  }, 15_000)

  it.each(['openai/gpt-6-sol', 'openai/gpt-6-luna', 'openai/gpt-6.1-sol'])('launches allowed GPT-6 lane model %s', (model) => {
    const f = fixture('printf spawned > "$PWD/spawned"')
    f.env.WT_LANE_MODELS = undefined
    expect(run(f, [], model).status).toBe(0)
    waitFor(join(f.dir, '.lane', 'run.log'))
    expect(readFileSync(join(f.dir, 'spawned'), 'utf8')).toBe('spawned')
    expect(JSON.parse(readFileSync(currentStateFile(f.dir), 'utf8')).state).not.toBe('launching')
  })
}
function registerRoleAndMemoryCases() {
  it.each([
    ['openai/gpt-6-sol', 'critic', 'max', 'role base'],
    ['openai/gpt-6.1-sol', 'code', 'high', 'role base'],
    ['openai/gpt-5.6-luna', 'critic', 'xhigh', 'role base (clamped from max)'],
  ])('passes --role %s/%s through to the real opencode argv at %s', (model, role, effort, origin) => {
    const f = fixture('printf "%s\\n" "$@" > "$PWD/argv"')
    const result = run(f, ['--role', role], model)
    expect(result.status, result.stderr).toBe(0)
    const argvFile = join(f.dir, 'argv')
    const argv = waitForContent(argvFile, /\n--variant\n[^\n]+\n$/).trim().split('\n')
    expect(argv.slice(argv.indexOf('--variant'), argv.indexOf('--variant') + 2)).toEqual(['--variant', effort])
    waitFor(join(f.dir, '.lane', 'run.log'))
    expect(readFileSync(join(f.dir, '.lane', 'run.log'), 'utf8')).toContain(`variant=${effort} origin=${origin}`)
  })
  it('refuses an explicit Luna max even with the unknown-variant escape hatch', () => {
    const f = fixture('printf "%s\\n" "$@" > "$PWD/argv"')
    const result = run(f, ['--role', 'critic', '--variant', 'max', '--allow-unknown-variant'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('variant max is above the xhigh ceiling')
    expect(existsSync(join(f.dir, 'argv'))).toBe(false)
  })
  it('refuses to launch when available memory is below the configured threshold', () => {
    const f = fixture('printf spawned > "$PWD/spawned"')
    f.env.WT_LANE_MIN_AVAILABLE_MIB = String(Number.MAX_SAFE_INTEGER)

    const result = run(f)

    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/^wt-lane: Refused: available memory \d+ MiB is below the required \d+ MiB; lower WT_LANE_MIN_AVAILABLE_MIB only after freeing or deliberately budgeting memory\.\n$/)
    expect(existsSync(join(f.dir, 'spawned'))).toBe(false)
  })
  it.each(['google/gemini-3.6-flash', 'openai/gpt-5.6-sol-fast', 'openai/gpt-6-sol-fast'])('refuses unlisted model %s before spawn', (model) => {
    const f = fixture('printf spawned > "$PWD/spawned"')
    const res = run(f, [], model)
    expect(res.status).toBe(1)
    expect(res.stderr).toBe('wt-lane: Refused: model ' + model + ` is not in the lane model allow-list (${DEFAULT_LANE_MODELS.join(', ')}); set WT_LANE_MODELS to the full list to allow (it replaces the default).\n`)
    expect(existsSync(join(f.dir, 'spawned'))).toBe(false)
  })
}
function controlledWorkerLaunchCase() {
  const f = fixture('stdin-eof-until-release')
  const res = run(f)
  const log = join(f.dir, '.lane', 'run.log')
  expect(res.status, res.stderr).toBe(0)
  expect(res.stdout).toMatch(/pid=\d+\nrun=\d+-\d+\nlog=/)
  const pid = Number(/pid=(\d+)/.exec(res.stdout)?.[1])
  spawnedGroups.push(pid)
  try {
    // An early terminal receipt wakes the wait too, so premature exit fails by evidence.
    const ready = waitForContent(log, /^STDIN_EOF$|^EXIT=/m)
    expect(ready).toMatch(/^STDIN_EOF$/m)
    expect(ready).not.toMatch(/^EXIT=/m)
    expect(() => process.kill(pid, 0)).not.toThrow()
    expect(readFileSync(join(f.dir, '.lane', 'pid'), 'utf8').trim()).toBe(String(pid))
  } finally {
    writeFileSync(join(f.dir, 'release-worker'), 'release\n')
  }
  waitForContent(log, /^EXIT=0$/m)
  expect(readFileSync(log, 'utf8')).toMatch(/done\n[\s\S]*EXIT=0\n$/)
  const journal = join(f.root, 'state', 'workflow-toolbox', 'lane-supervisor', 'lane-supervisor.jsonl')
  waitForContent(journal, /"event":"terminated"/)
  expect(journalEvents(journal, 'terminated')).toHaveLength(1)
}

function registerWorkerLaunchCases() {
  it('honours a comma- or whitespace-separated WT_LANE_MODELS override with exact matching', () => {
    const f = fixture('printf spawned > "$PWD/spawned"')
    f.env.WT_LANE_MODELS = 'test/one, google/gemini-3.6-flash\ntest/two'
    expect(run(f, [], 'openai/gpt-5.6-luna').status).toBe(1)
    expect(run(f, [], 'google/gemini-3.6-flash').status).toBe(0)
    waitFor(join(f.dir, '.lane', 'run.log'))
    expect(readFileSync(join(f.dir, 'spawned'), 'utf8')).toBe('spawned')
  })
  it('returns immediately, leaves the worker alive, closes stdin, and writes EXIT=0', controlledWorkerLaunchCase)
  it('preserves worker identity and reports terminal failure to the waiter when real opencode spawn errors', () => {
    const f = fixture('true')
    f.env.WT_DISABLE_SPAWN_AT_COUNT = '2'
    f.env.WT_OPENCODE_WRAPPER = join(f.root, 'bin', 'opencode')
    const result = run(f)
    expect(result.status, result.stderr).toBe(0)
    const log = join(f.dir, '.lane', 'run.log')
    waitForContent(log, /^EXIT=/m)
    expect(readFileSync(join(f.dir, '.lane', 'preflight-count'), 'utf8')).toBe('2')
    const state = JSON.parse(readFileSync(currentStateFile(f.dir), 'utf8'))
    expect(state).toMatchObject({ workerPid: Number(/pid=(\d+)/.exec(result.stdout)?.[1]), state: 'launch-failed', reason: expect.stringMatching(/^opencode spawn failed:.*EACCES/) })
    expect(state.workerArgv).toEqual(expect.any(Array))
    expect(state.workerStartTime).toEqual(expect.any(Number))
    expect(readFileSync(log, 'utf8')).toMatch(new RegExp(`wt-lane: launch-failed: ${escapeRegex(state.reason)}\nEXIT=1\n$`))
    const waited = spawnSync(process.execPath, [join(ROOT, 'plugin/bin/wt-lane-wait.mjs'), '--dir', f.dir, '--timeout', '30', '--poll', '1'], { encoding: 'utf8', env: f.env, timeout: 40_000 })
    expect(waited.stdout, waited.stderr).toContain('LANE DONE exit=1')
  })
}
function registerCloseReceiptCases() {
  it('signals an ordinary descendant before publishing the close-path receipt or exited state [requires POSIX process groups]', () => {
    const f = fixture('true')
    const bin = join(f.root, 'bin', 'opencode')
    const descendant = join(f.root, 'descendant.mjs')
    const provider = join(f.root, 'provider.mjs')
    const observed = join(f.root, 'observed.json')
    const ready = join(f.root, 'descendant-ready')
    const supervision = join(f.dir, '.lane', 'supervision')
    const log = join(f.dir, '.lane', 'run.log')
    writeCloseReceiptDescendant(descendant, supervision, log, observed, ready)
    writeFileSync(provider, `import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
const descendant = spawn(process.execPath, [${JSON.stringify(descendant)}], { stdio: 'ignore' })
descendant.unref()
const interval = setInterval(() => {
  if (existsSync(${JSON.stringify(ready)}) && existsSync(${JSON.stringify(join(supervision, 'current.json'))})) {
    clearInterval(interval)
    process.exit(0)
  }
}, 10)
`)
    writeFileSync(bin, `#!/bin/sh\nif [ "$1" = run ]; then exec ${JSON.stringify(process.execPath)} ${JSON.stringify(provider)}; fi\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_OPENCODE)} opencode "$@"\n`)

    const result = run(f)
    expect(result.status, result.stderr).toBe(0)
    waitForContent(observed, /"exitVisible":/)
    const snapshot = JSON.parse(readFileSync(observed, 'utf8'))
    expect(snapshot.exitVisible).toBe(false)
    expect(snapshot.state).not.toBe('exited')
    waitForContent(log, /^EXIT=0$/m)
    expect(JSON.parse(readFileSync(currentStateFile(f.dir), 'utf8')).state).toBe('exited')
  })
}
function registerSignalTimeoutCases() {
  it('records an externally signaled child as cause unknown instead of a timeout', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    const result = run(f, ['--timeout', '60'])
    expect(result.status, result.stderr).toBe(0)
    const status = currentStateFile(f.dir)
    waitForContent(status, /"state": "running"/)
    const child = JSON.parse(readFileSync(status, 'utf8')).childPid

    process.kill(child, 'SIGTERM')
    waitFor(join(f.dir, '.lane', 'run.log'))

    expect(JSON.parse(readFileSync(status, 'utf8'))).toMatchObject({
      state: 'exited',
      exit: 143,
      killedBy: { signal: 'SIGTERM', cause: 'unknown' },
    })
    expect(readFileSync(join(f.dir, '.lane', 'run.log'), 'utf8')).toMatch(/KILLED_BY=signal SIGTERM, cause unknown\nEXIT=143\n$/)
  })
  it('reports timeout for owner decision without killing live work', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    const res = run(f, ['--timeout', '1']); expect(res.status).toBe(0)
    const pidFile = join(f.dir, 'opencode.pid'); waitForContent(pidFile, PID_COMPLETE)
    const status = currentStateFile(f.dir)
    const until = Date.now() + 3000
    while (Date.now() < until && !readFileSync(status, 'utf8').includes('decision-needed')) spawnSync('sleep', ['0.05'])
    expect(JSON.parse(readFileSync(status, 'utf8'))).toMatchObject({ state: 'decision-needed', defaultDecision: 'extend' })
    expect(() => process.kill(Number(readFileSync(pidFile, 'utf8').trim()), 0)).not.toThrow()
    expect(existsSync(join(f.dir, '.lane', 'run.log')) ? readFileSync(join(f.dir, '.lane', 'run.log'), 'utf8') : '').not.toMatch(/EXIT=/)
    const worker = Number(/pid=(\d+)/.exec(res.stdout)?.[1])
    process.kill(worker, 'SIGTERM')
    const cleanupUntil = Date.now() + 4000
    while (Date.now() < cleanupUntil) { try { process.kill(worker, 0); spawnSync('sleep', ['0.05']) } catch { break } }
  })
}
function registerLaunchGuardCases() {
  it('refuses a second live lane with a remedy that waits for an actionable decision point', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    f.env.CLAUDE_CODE_SESSION_ID = 'owner-session'
    const first = run(f, ['--timeout', '60']); expect(first.status).toBe(0)
    const status = currentStateFile(f.dir); waitForContent(join(f.dir, 'opencode.pid'), PID_COMPLETE)
    waitForContent(status, /"state": "running"/)
    const second = run(f, ['--timeout', '60'])
    expect(second.status).toBe(1)
    expect(second.stderr).toContain(`wait until the lane reaches decision-needed, then abandon with node '${CONTROL}' --dir '${f.dir}' --decision abandon`)
    const state = JSON.parse(readFileSync(status, 'utf8'))
    killIdentity({ pid: state.workerPid, argv: state.workerArgv }, 'SIGTERM')
  })
  it('serializes simultaneous launch guards before either worker can replace the pointer', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    f.env.WT_SLOW_PREFLIGHT_AT_COUNT = '2'
    const argv = [LAUNCHER, '--dir', f.dir, '--model', 'openai/gpt-5.6-luna', '--brief', join(f.dir, 'brief.md'), '--allow-no-git', '--timeout', '60']
    const first = spawnChild(process.execPath, argv, { env: f.env })
    const second = spawnChild(process.execPath, argv, { env: f.env })
    const collect = (child: ChildProcess) => new Promise<{ code: number | null, stderr: string }>((resolve) => { let stderr = ''; child.stderr?.on('data', (data) => { stderr += data }); child.on('close', (code) => resolve({ code, stderr })) })
    return Promise.all([collect(first), collect(second)]).then((results) => {
      expect(results.map(({ code }) => code).sort()).toEqual([0, 1])
      expect(results.find(({ code }) => code === 1)?.stderr).toContain('another lane launch is in progress')
      expect(results.find(({ code }) => code === 1)?.stderr).not.toContain('--decision abandon')
      const state = JSON.parse(readFileSync(currentStateFile(f.dir), 'utf8'))
      killIdentity({ pid: state.workerPid, argv: state.workerArgv, startTime: state.workerStartTime }, 'SIGTERM')
    })
  })
}
function registerLaunchLockCases() {
  it('never recovers an old launch lock while its recorded owner is still alive', async () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    f.env.WT_SLOW_PREFLIGHT_AT_COUNT = '1'
    const argv = [LAUNCHER, '--dir', f.dir, '--model', 'openai/gpt-5.6-luna', '--brief', join(f.dir, 'brief.md'), '--allow-no-git', '--timeout', '60']
    const first = spawnChild(process.execPath, argv, { env: f.env })
    const lock = join(f.dir, '.lane', 'supervision', 'launch.lock')
    waitForContent(join(lock, 'owner.json'), OWNER_COMPLETE)
    const old = new Date(Date.now() - 121_000)
    utimesSync(lock, old, old)
    const second = spawnSync(process.execPath, argv, { encoding: 'utf8', env: f.env })
    await new Promise<void>((resolve) => first.on('close', () => resolve()))
    try {
      expect(second.status).toBe(1)
      expect(second.stderr).toContain('another lane launch is in progress')
    } finally {
      for (const name of readdirSync(join(f.dir, '.lane', 'supervision')).filter((item) => /^\d+-\d+\.json$/.test(item))) {
        const state = JSON.parse(readFileSync(join(f.dir, '.lane', 'supervision', name), 'utf8'))
        const identity = inspectProcess(state.workerPid)
        if (sameIdentity({ pid: state.workerPid, argv: state.workerArgv, startTime: state.workerStartTime }, identity)) process.kill(state.workerPid, 'SIGTERM')
      }
    }
  }, 15_000)
  it('does not release a launch lock after its owner record has been replaced', async () => {
    const f = fixture('sleep 0.2')
    f.env.WT_SLOW_PREFLIGHT_AT_COUNT = '1'
    const first = spawnChild(process.execPath, [LAUNCHER, '--dir', f.dir, '--model', 'openai/gpt-5.6-luna', '--brief', join(f.dir, 'brief.md'), '--allow-no-git'], { env: f.env })
    const ownerFile = join(f.dir, '.lane', 'supervision', 'launch.lock', 'owner.json')
    waitForContent(ownerFile, OWNER_COMPLETE)
    writeFileSync(ownerFile, JSON.stringify({ runId: 'foreign', pid: process.pid, argv: process.argv, startTime: inspectProcess(process.pid)?.startTime ?? null }))
    await new Promise<void>((resolve) => first.on('close', () => resolve()))
    expect(existsSync(ownerFile)).toBe(true)
    const state = JSON.parse(readFileSync(currentStateFile(f.dir), 'utf8'))
    // Cleanup only: the worker may already have exited with its short child, so stop it only while it is still the recorded process.
    const worker = { pid: state.workerPid, argv: state.workerArgv, startTime: state.workerStartTime }
    if (sameIdentity(worker, inspectProcess(worker.pid))) killIdentity(worker, 'SIGTERM')
  }, 15_000)
}
function registerPointerIdentityCases() {
  it('removes only its own placeholder when another run wins the current pointer', () => {
    const f = fixture('true')
    const paths = supervisionPaths(f.dir, '10-1')
    mkdirSync(paths.dir, { recursive: true })
    writeFileSync(paths.record, '{}')
    const claimed = claimCurrentSupervision(paths, '10-1', {
      writePointer: (file: string, value: unknown) => {
        writeJsonAtomic(file, value)
        writeJsonAtomic(file, { version: 1, runId: '20-2' })
      },
    })
    expect(claimed).toBe(false)
    expect(existsSync(paths.record)).toBe(false)
    expect(JSON.parse(readFileSync(paths.pointer, 'utf8'))).toMatchObject({ runId: '20-2' })
  })
  it('uses an explicitly approximate spawn clock, never the unrelated performance time origin, for Windows fallback identity', () => {
    const source = readFileSync(LAUNCHER, 'utf8')
    expect(source).not.toContain('performance.timeOrigin')
    expect(source).toContain('startTime: spawnedAt, startTimeApproximate: true')
  })
  it('captures the provider identity when a Darwin process becomes readable on the third call', () => {
    let calls = 0
    const expected = { pid: 42, argv: ['/usr/local/bin/node lane.mjs'], startTime: 123, groupId: 42, cwd: '/lane' }
    const capture = virtualProcessCapture()
    const result = capture.inspectStartedProcess(() => {
      calls += 1
      return calls < 3 ? null : expected
    }, 42, { platform: 'darwin', timeoutMs: DARWIN_PROVIDER_MISS_TTL_MS * 3 + PROCESS_CAPTURE_SCHEDULING_MARGIN_MS })
    expect(calls).toBeGreaterThanOrEqual(3)
    expect(result).toEqual({ identity: expected, unavailable: null })
  })
}
function registerDarwinCaptureCases() {
  it('waits through a transient Darwin shell transcript before capturing the stable command', () => {
    const start = 'Wed Sep 16 12:34:56 2026'
    const commands = ['(bash)', '(bash)', '/usr/local/bin/node lane.mjs --worker']
    const execFile = ((program: string) => {
      if (program === 'ps') return { status: 0, stdout: `  42 ${start}   42 S ${commands.shift() ?? '/usr/local/bin/node lane.mjs --worker'}\n` }
      return { status: 0, stdout: 'p42\nfcwd\nn/private/var/folders/lane\n' }
    }) as typeof spawnSync
    const capture = virtualProcessCapture()
    const inspect = (pid: number, options: { captureCwd?: boolean }) => capture.inspectDarwinProcess(pid, execFile, options.captureCwd !== false)

    const first = inspect(42, {})
    expect(first?.argv).toEqual(['(bash)'])
    // Each transcript transition now costs one 100 ms table TTL on darwin; the bound is about the
    // sequence, not about 250 ms (run 23: 250 ms was marginal on the macOS runner).
    expect(capture.inspectStartedProcess(inspect, 42, { platform: 'darwin', timeoutMs: 2_000 }).identity?.argv)
      .toEqual(['/usr/local/bin/node lane.mjs --worker'])
  })
  it('captures Darwin cwd once when lsof takes two seconds', darwinCwdCaptureCase, 3_500)
  it('records a source-specific unavailable state instead of a synthetic identity', () => {
    expect(virtualProcessCapture().inspectStartedProcess(() => null, 42, { platform: 'darwin', timeoutMs: PROCESS_CAPTURE_RETRY_MS * 2 })).toEqual({ identity: null, unavailable: 'unavailable (ps)' })
    expect(classifyLane({ runId: '42-1', state: 'running', workerPid: 42, workerArgv: null, workerStartTime: null, workerIdentity: 'unavailable (ps)', childPid: null, childArgv: null }, { platform: 'darwin' }))
      .toMatchObject({ status: 'unknown', reason: 'worker identity unavailable (ps)' })
  })
}

function darwinCwdCaptureCase() {
    const capture = virtualProcessCapture()
    let lsofCalls = 0
    const execFile = ((program: string) => {
      if (program === 'lsof') {
        lsofCalls += 1
        capture.advance(2_000)
        return { status: 0, stdout: 'p42\nfcwd\nn/private/var/folders/lane\n' }
      }
      return { status: 0, stdout: '  42 Wed Sep 16 12:34:56 2026   42 S /usr/local/bin/node lane.mjs --worker\n' }
    }) as typeof spawnSync
    const inspect = (pid: number, options: { captureCwd?: boolean }) => capture.inspectDarwinProcess(pid, execFile, options.captureCwd !== false)
    const started = capture.now()

    expect(capture.inspectStartedProcess(inspect, 42, { platform: 'darwin', timeoutMs: 5_000 }).identity?.cwd).toBe('/private/var/folders/lane')
    expect(capture.now() - started).toBeLessThan(3_000)
    expect(lsofCalls).toBe(1)
}

function virtualProcessCapture() {
  let time = 0
  const clock = { now: () => time, parse: Date.parse }
  const functions = sourceFunctions(LAUNCHER, ['inspectStartedProcess'], {
    path, process: { platform: 'darwin' }, Date: clock, Int32Array, SharedArrayBuffer,
    Atomics: { wait: (_array: unknown, _index: number, _value: number, ms: number) => { time += ms } },
  })
  const provider = sourceFunctions(join(ROOT, 'plugin/bin/lib/lane-supervisor-core.mjs'), [
    'runEvidence', 'darwinProcessTable', 'darwinCwd', 'processStartSeconds', 'inspectDarwinProcess',
  ], {
    Date: clock, process: { env: {} }, DARWIN_PROCESS_TABLE_TTL_MS: 500,
    darwinProcessTableCache: new WeakMap(), darwinCwdCache: new WeakMap(),
  })
  return { ...functions, ...provider, now: () => time, advance: (ms: number) => { time += ms } }
}
function registerStaleLockCases() {
  it('recovers and journals a stale launch lock whose recorded owner is gone', () => {
    const f = fixture('sleep 0.2')
    const lock = join(f.dir, '.lane', 'supervision', 'launch.lock')
    mkdirSync(lock, { recursive: true })
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: 999999, argv: ['node', 'gone'], startTime: 1, createdAt: new Date().toISOString() }))
    const result = run(f)
    expect(result.status, result.stderr).toBe(0)
    const journal = join(f.root, 'state', 'workflow-toolbox', 'lane-supervisor', 'lane-supervisor.jsonl')
    expect(readFileSync(journal, 'utf8')).toContain('"event":"launch-lock-recovered"')
  })
  it('recovers a launch-lock recovery marker whose recorded owner is gone', () => {
    const f = fixture('sleep 0.2')
    const supervision = join(f.dir, '.lane', 'supervision')
    const lock = join(supervision, 'launch.lock')
    const recovery = join(supervision, 'launch.lock.recovery')
    const deadOwner = { version: 1, runId: '999999-1', pid: 999999, argv: ['node', 'gone'], startTime: 1, createdAt: new Date().toISOString() }
    mkdirSync(lock, { recursive: true })
    writeFileSync(join(lock, 'owner.json'), JSON.stringify(deadOwner))
    mkdirSync(recovery)
    writeFileSync(join(recovery, 'owner.json'), JSON.stringify(deadOwner))
    const result = run(f)
    expect(result.status, result.stderr).toBe(0)
    expect(existsSync(recovery)).toBe(false)
  })
}
function registerRecoveryOwnerCases() {
  it('respects a launch-lock recovery marker whose recorded owner is alive', () => {
    const f = fixture('sleep 0.2')
    const supervision = join(f.dir, '.lane', 'supervision')
    const lock = join(supervision, 'launch.lock')
    const recovery = join(supervision, 'launch.lock.recovery')
    const deadOwner = { version: 1, runId: '999999-1', pid: 999999, argv: ['node', 'gone'], startTime: 1, createdAt: new Date().toISOString() }
    const identity = inspectProcess(process.pid)
    expect(identity).not.toBeNull()
    mkdirSync(lock, { recursive: true })
    writeFileSync(join(lock, 'owner.json'), JSON.stringify(deadOwner))
    mkdirSync(recovery)
    writeFileSync(join(recovery, 'owner.json'), JSON.stringify({ version: 1, runId: `${process.pid}-1`, pid: process.pid, argv: identity!.argv, startTime: identity!.startTime, createdAt: new Date().toISOString() }))
    const old = new Date(Date.now() - 121_000)
    utimesSync(recovery, old, old)
    const result = run(f)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(recovery)
    expect(result.stderr).toContain('owner process is still running')
    expect(existsSync(recovery)).toBe(true)
  })
  it('recovers a launch lock when its live pid has a different start time', () => {
    const f = fixture('sleep 0.2')
    const lock = join(f.dir, '.lane', 'supervision', 'launch.lock')
    const identity = inspectProcess(process.pid)
    expect(identity).not.toBeNull()
    mkdirSync(lock, { recursive: true })
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ version: 1, runId: `${process.pid}-1`, pid: process.pid, argv: identity!.argv, startTime: identity!.startTime + 1, createdAt: new Date().toISOString() }))
    const result = run(f)
    expect(result.status, result.stderr).toBe(0)
  })
}
function registerEpermOwnerCases() {
  it('falls through an EPERM signal probe to the owner start-time identity test', () => {
    const f = fixture('sleep 0.2')
    const lock = join(f.dir, '.lane', 'supervision', 'launch.lock')
    const preload = join(f.root, 'eperm.cjs')
    const identity = inspectProcess(process.pid)
    expect(identity).not.toBeNull()
    mkdirSync(lock, { recursive: true })
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ version: 1, runId: `${process.pid}-1`, pid: process.pid, argv: identity!.argv, startTime: identity!.startTime + 1, createdAt: new Date().toISOString() }))
    writeFileSync(preload, "const originalKill = process.kill; process.kill = function (pid, signal) { if (pid === Number(process.env.EPERM_PID) && signal === 0) throw Object.assign(new Error('not permitted'), { code: 'EPERM' }); return originalKill.call(process, pid, signal) }\n")
    const result = spawnSync(process.execPath, [LAUNCHER, '--dir', f.dir, '--model', 'openai/gpt-5.6-luna', '--brief', join(f.dir, 'brief.md'), '--allow-no-git'], { encoding: 'utf8', env: { ...f.env, NODE_OPTIONS: `--require=${preload}`, EPERM_PID: String(process.pid) } })
    expect(result.status, result.stderr).toBe(0)
  })
  it('age-bounds an EPERM owner when its start-time identity is still undecidable', () => {
    const f = fixture('sleep 0.2')
    const lock = join(f.dir, '.lane', 'supervision', 'launch.lock')
    const preload = join(f.root, 'eperm-unknown.cjs')
    mkdirSync(lock, { recursive: true })
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ version: 1, runId: `${process.pid}-1`, pid: process.pid, argv: process.argv, startTime: null, createdAt: new Date().toISOString() }))
    const old = new Date(Date.now() - 121_000)
    utimesSync(lock, old, old)
    writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'darwin' }); const originalKill = process.kill; process.kill = function (pid, signal) { if (pid === Number(process.env.EPERM_PID) && signal === 0) throw Object.assign(new Error('not permitted'), { code: 'EPERM' }); return originalKill.call(process, pid, signal) }\n")
    const result = spawnSync(process.execPath, [LAUNCHER, '--dir', f.dir, '--model', 'openai/gpt-5.6-luna', '--brief', join(f.dir, 'brief.md'), '--allow-no-git'], { encoding: 'utf8', env: { ...f.env, NODE_OPTIONS: `--require=${preload}`, EPERM_PID: String(process.pid) } })
    expect(result.status, result.stderr).toBe(0)
  })
}
function registerSupersessionCases() {
  it('launches a second lane on Darwin after provider evidence reports the first gone', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    const first = run(f, ['--timeout', '60']); expect(first.status).toBe(0)
    const status = currentStateFile(f.dir); waitForContent(join(f.dir, 'opencode.pid'), PID_COMPLETE)
    waitForContent(status, /"state": "running"/)
    const state = JSON.parse(readFileSync(status, 'utf8'))
    const worker = { pid: state.workerPid, argv: state.workerArgv, startTime: state.workerStartTime }
    killIdentity(worker, 'SIGTERM'); waitForIdentityExit(worker)
    const preload = join(f.root, 'darwin.cjs')
    writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'darwin' }); const childProcess = require('node:child_process'); const original = childProcess.spawnSync; childProcess.spawnSync = function (command, args, options) { return command === 'ps' ? { status: 0, stdout: '', stderr: '' } : original.call(this, command, args, options) }; require('node:module').syncBuiltinESMExports()\n")
    const second = spawnSync(process.execPath, [LAUNCHER, '--dir', f.dir, '--model', 'openai/gpt-5.6-luna', '--brief', join(f.dir, 'brief.md'), '--allow-no-git'], { encoding: 'utf8', env: { ...f.env, NODE_OPTIONS: `--require=${preload}` } })
    expect(second.status, second.stderr).toBe(0)
    const secondState = JSON.parse(readFileSync(currentStateFile(f.dir), 'utf8'))
    const secondWorker = inspectProcess(secondState.workerPid)
    if (secondWorker) killIdentity(secondWorker, 'SIGTERM')
  }, LONG_RUNNING_TEST_TIMEOUT_MS)
  it('supersedes and journals an unknown record only after its recorded hard bound', () => {
    const f = fixture('sleep 0.2')
    const dir = join(f.dir, '.lane', 'supervision'); mkdirSync(dir, { recursive: true })
    const stale = { runId: '2-1', state: 'running', workerPid: 2, childPid: 3, worktree: f.dir, timeoutAt: new Date(Date.now() - 10_000).toISOString(), timeoutSeconds: 1, decisionGraceSeconds: 1, maxExtensions: 0, extensionCount: 0, decisionTransitionBoundMs: 0 }
    writeFileSync(join(dir, '2-1.json'), JSON.stringify(stale)); writeFileSync(join(dir, 'current.json'), JSON.stringify({ runId: stale.runId }))
    const result = run(f)
    expect(result.status, result.stderr).toBe(0)
    const journal = join(f.root, 'state', 'workflow-toolbox', 'lane-supervisor', 'lane-supervisor.jsonl')
    expect(readFileSync(journal, 'utf8')).toContain('"event":"superseded"')
  })
  it('names the classification reason while preserving the hard-bound remedy on a current-lane refusal', () => {
    const f = fixture('printf spawned > "$PWD/spawned"')
    const dir = join(f.dir, '.lane', 'supervision'); mkdirSync(dir, { recursive: true })
    const unknown = { runId: '2-1', state: 'running', workerPid: 2, workerArgv: null, workerStartTime: null, workerIdentity: 'unavailable (ps)', childPid: null, childArgv: null, worktree: f.dir }
    writeFileSync(join(dir, '2-1.json'), JSON.stringify(unknown)); writeFileSync(join(dir, 'current.json'), JSON.stringify({ runId: unknown.runId }))

    const result = run(f)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('current lane 2-1 is unknown (worker identity unavailable (ps)); retry after the recorded hard bound can be established from a readable record')
    expect(existsSync(join(f.dir, 'spawned'))).toBe(false)
  })
}
function registerCurrentPointerCases() {
  it('refuses an unreadable current pointer as unknown', () => {
    const f = fixture('printf spawned > "$PWD/spawned"')
    const dir = join(f.dir, '.lane', 'supervision'); mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'current.json'), '{')
    const result = run(f)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('current lane supervision is unreadable')
    expect(result.stderr).toContain('remove')
    expect(result.stderr).not.toContain('--decision abandon')
    expect(existsSync(join(f.dir, 'spawned'))).toBe(false)
  })
  it('keeps one immutable supervision record per run behind an atomic current pointer', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    const res = run(f, ['--timeout', '1']); expect(res.status).toBe(0)
    waitForFile(join(f.dir, '.lane', 'supervision', 'current.json'))
    const pointer = JSON.parse(readFileSync(join(f.dir, '.lane', 'supervision', 'current.json'), 'utf8'))
    const recordFile = join(f.dir, '.lane', 'supervision', `${pointer.runId}.json`)
    waitForContent(recordFile, /decision-needed/)
    expect(JSON.parse(readFileSync(recordFile, 'utf8'))).toMatchObject({ runId: pointer.runId, state: 'decision-needed' })
    expect(readdirSync(join(f.dir, '.lane', 'supervision')).filter((name) => /^\d+-\d+\.json$/.test(name))).toContain(`${pointer.runId}.json`)
    process.kill(Number(/pid=(\d+)/.exec(res.stdout)?.[1]), 'SIGTERM')
  })
  it('records the stated extend default when the decision grace expires and still keeps work alive', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    const res = run(f, ['--timeout', '1', '--decision-grace', '0']); expect(res.status).toBe(0)
    const pidFile = join(f.dir, 'opencode.pid'); waitForContent(pidFile, PID_COMPLETE)
    const journal = join(f.root, 'state', 'workflow-toolbox', 'lane-supervisor', 'lane-supervisor.jsonl')
    waitForContent(journal, /"source":"grace-default"/)
    expect(readFileSync(journal, 'utf8')).toContain('"decision":"extend"')
    expect(() => process.kill(Number(readFileSync(pidFile, 'utf8').trim()), 0)).not.toThrow()
    process.kill(Number(/pid=(\d+)/.exec(res.stdout)?.[1]), 'SIGTERM')
  })
}
function registerGraceBoundCases() {
  it('re-arms grace defaults and abandons at the configured extension ceiling', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    const res = run(f, ['--timeout', '0.2', '--decision-grace', '0', '--max-extensions', '1']); expect(res.status).toBe(0)
    const journal = join(f.root, 'state', 'workflow-toolbox', 'lane-supervisor', 'lane-supervisor.jsonl')
    waitForContent(journal, /"decision":"abandon"/, 4000)
    const text = readFileSync(journal, 'utf8')
    expect((text.match(/"source":"grace-default"/g) ?? [])).toHaveLength(2)
    expect(text).toContain('"decision":"extend"')
    expect(text).toContain('"decision":"abandon"')
  })
}
function registerPreflightFailureCases() {
  it('ends the child at its extension ceiling even when Linux process inspection is unavailable', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    const preload = join(f.root, 'darwin.cjs')
    writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'darwin' })\n")
    const result = spawnSync(process.execPath, [LAUNCHER, '--dir', f.dir, '--model', 'openai/gpt-5.6-luna', '--brief', join(f.dir, 'brief.md'), '--allow-no-git', '--timeout', '0.2', '--decision-grace', '0', '--max-extensions', '0'], { encoding: 'utf8', env: { ...f.env, NODE_OPTIONS: `--require=${preload}` } })
    expect(result.status, result.stderr).toBe(0)
    const pidFile = join(f.dir, 'opencode.pid'); waitForContent(pidFile, PID_COMPLETE)
    waitFor(join(f.dir, '.lane', 'run.log'), 4000)
    const pid = Number(readFileSync(pidFile, 'utf8').trim()); const until = Date.now() + 4000; let alive = true
    while (Date.now() < until) { try { process.kill(pid, 0); spawnSync('sleep', ['0.05']) } catch { alive = false; break } }
    expect(alive).toBe(false)
  })
  it('records launch-failed when the real worker fails its own preflight', () => {
    const f = fixture('printf spawned > "$PWD/spawned"')
    const countFile = join(f.dir, '.lane', 'preflight-count')
    f.env.WT_FAIL_PREFLIGHT_AT_COUNT = '2'
    const result = run(f)
    expect(result.status, result.stderr).toBe(0)
    const stateFile = currentStateFile(f.dir, 4000)
    waitForContent(stateFile, /launch-failed/, 4000)
    const log = join(f.dir, '.lane', 'run.log')
    waitForContent(log, /^EXIT=/m, 30_000)
    expect(readFileSync(log, 'utf8')).toMatch(/wt-lane: launch-failed: worker(?: returned before spawning opencode|'s event loop drained before opencode spawned)[^\n]*\nEXIT=1\n$/)
    expect(readFileSync(countFile, 'utf8')).toBe('2')
    expect(JSON.parse(readFileSync(stateFile, 'utf8'))).toMatchObject({ state: 'launch-failed' })
    expect(existsSync(join(f.dir, 'spawned'))).toBe(false)
    expect(run(f).status).toBe(0)
  })
}
function registerResumeCases() {
  it('keeps worktree files when the owner abandons and starts a fresh lane with the normal launcher', () => {
    const f = fixture('if [ ! -f "$PWD/progress" ]; then printf kept > "$PWD/progress"; echo $$ > "$PWD/first.pid"; sleep 30; else sleep 0.5; printf resumed > "$PWD/resumed"; fi')
    f.env.CLAUDE_CODE_SESSION_ID = 'owner-session'
    const res = run(f, ['--timeout', '1', '--decision-grace', '10']); expect(res.status).toBe(0)
    const status = currentStateFile(f.dir)
    waitForContent(status, /decision-needed/)
    waitForVerdict(status, 'decision-needed')
    writeFileSync(currentDecisionFile(f.dir), JSON.stringify({ runId: 'stale', timeoutAt: 'stale', decision: 'abandon' }))
    const control = spawnSync(process.execPath, [CONTROL, '--dir', f.dir, '--decision', 'abandon', '--reason', 'e2e stalled fixture'], { encoding: 'utf8', env: f.env })
    expect(control.status, control.stderr).toBe(0)
    waitForContent(status, /abandoned/)
    const fresh = run(f, ['--timeout', '10'])
    expect(fresh.status, fresh.stderr).toBe(0)
    const resumed = waitForContent(join(f.dir, 'resumed'), /^resumed$/)
    expect(readFileSync(join(f.dir, 'progress'), 'utf8')).toBe('kept')
    expect(resumed).toBe('resumed')
    waitForContent(join(f.dir, '.lane', 'run.log'), /EXIT=0/)
    expect(readFileSync(join(f.dir, '.lane', 'run.log'), 'utf8')).toMatch(/EXIT=0\n$/)
    expect((readFileSync(join(f.dir, '.lane', 'run.log'), 'utf8').match(/^EXIT=/gm) ?? [])).toHaveLength(1)
    const journal = join(f.root, 'state', 'workflow-toolbox', 'lane-supervisor', 'lane-supervisor.jsonl')
    waitForContent(journal, /"decision":"abandon"/)
    expect(readFileSync(journal, 'utf8')).toContain('"decision":"abandon"')
    expect(JSON.parse(readFileSync(status, 'utf8'))).toMatchObject({ state: 'abandoned', decision: 'abandon', decisionSource: 'owner', timeoutAt: expect.any(String) })
  })
}
function registerExistingLogCases() {
  it('abandons a lane launched through a symlinked worktree path', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    f.env.CLAUDE_CODE_SESSION_ID = 'owner-session'
    const target = f.dir
    const linked = join(f.root, 'linked-worktree')
    symlinkSync(target, linked, 'dir')
    f.dir = linked
    const result = run(f, ['--timeout', '0.2', '--decision-grace', '10'])
    expect(result.status, result.stderr).toBe(0)
    const status = currentStateFile(f.dir)
    waitForContent(status, /decision-needed/)
    const control = spawnSync(process.execPath, [CONTROL, '--dir', f.dir, '--decision', 'abandon'], { encoding: 'utf8', env: f.env })
    expect(control.status, control.stderr).toBe(0)
    waitForContent(status, /abandoned/)
    expect(JSON.parse(readFileSync(status, 'utf8'))).toMatchObject({ state: 'abandoned' })
  })
  it('does not treat an old EXIT marker as an orphan while the current launcher is alive', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    mkdirSync(laneHostDir(f.dir), { recursive: true }); writeFileSync(join(f.dir, '.lane', 'run.log'), 'old run\nEXIT=0\n')
    const res = run(f, ['--timeout', '60']); expect(res.status).toBe(0)
    const pidFile = join(f.dir, 'opencode.pid'); waitForContent(pidFile, PID_COMPLETE)
    const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], { encoding: 'utf8', env: f.env })
    expect(watcher.status, watcher.stderr).toBe(0)
    expect(watcher.stdout).not.toContain('would-clean')
    const journal = join(f.root, 'state', 'workflow-toolbox', 'lane-supervisor', 'lane-supervisor.jsonl')
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    expect(() => process.kill(pid, 0)).not.toThrow()
    expect(readFileSync(join(f.dir, '.lane', 'run.log'), 'utf8')).toMatch(/^LANE_RUN_ID=/)
    expect(readFileSync(join(f.dir, '.lane', 'run.log'), 'utf8')).not.toContain('old run')
    expect(readFileSync(journal, 'utf8')).not.toContain('"event":"would-clean"')
    process.kill(Number(/pid=(\d+)/.exec(res.stdout)?.[1]), 'SIGTERM')
  }, 60_000)
}
function registerOrphanObservationCases() {
  it('observe mode journals would-clean but kills nothing', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    isolateWatcherHostCensus(f)
    const res = run(f, ['--timeout', '60']); expect(res.status).toBe(0)
    const status = currentStateFile(f.dir); const pidFile = join(f.dir, 'opencode.pid')
    waitForContent(status, /"state": "running"/); waitForContent(pidFile, PID_COMPLETE)
    const orphan = installDeterministicOrphan(status, f.dir)
    const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], { encoding: 'utf8', env: f.env })
    expect(watcher.status, watcher.stderr).toBe(0)
    expect(() => process.kill(orphan.pid, 0)).not.toThrow()
    const journal = join(f.root, 'state', 'workflow-toolbox', 'lane-supervisor', 'lane-supervisor.jsonl')
    expect(readFileSync(journal, 'utf8')).toContain('"event":"would-clean"')
    killIdentity(orphan, 'SIGKILL')
  })
  it.runIf(process.platform === 'linux')('reads a process cwd on Linux, so the cwd-guard tests are never skipped there', () => {
    expect(HOST_READS_PROCESS_CWD).toBe(true)
  })
  it.skipIf(!HOST_READS_PROCESS_CWD)(`abandons a live orphan when its worker is gone ${NEEDS_PROCESS_CWD}`, () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    f.env.CLAUDE_CODE_SESSION_ID = 'owner-session'
    const res = run(f, ['--timeout', '1', '--decision-grace', '30']); expect(res.status).toBe(0)
    const status = currentStateFile(f.dir); const pidFile = join(f.dir, 'opencode.pid')
    waitForContent(status, /decision-needed/); waitForContent(pidFile, PID_COMPLETE)
    const state = JSON.parse(readFileSync(status, 'utf8'))
    const worker = { pid: state.workerPid, argv: state.workerArgv, startTime: state.workerStartTime }
    killIdentity(worker, 'SIGKILL'); waitForIdentityExit(worker)
    waitForVerdict(status, 'worker-gone-child-alive')
    const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], { encoding: 'utf8', env: f.env })
    expect(watcher.stdout).toContain('worker-gone-child-alive')
    const control = spawnSync(process.execPath, [CONTROL, '--dir', f.dir, '--decision', 'abandon'], { encoding: 'utf8', env: f.env })
    expect(control.status, control.stderr).toBe(0)
    expect(JSON.parse(readFileSync(status, 'utf8'))).toMatchObject({ state: 'abandoned' })
    expect(() => process.kill(Number(readFileSync(pidFile, 'utf8')), 0)).toThrow()
  })
}
function registerEpisodeDedupCases() {
  it.each(EPISODE_CASES)('journals one %s-owned %s episode across repeated sweeps', (ownerKind, event) => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    f.env.CLAUDE_CODE_SESSION_ID = 'owner-session'
    const ownerArgs = ownerKind === 'pilot' ? ['--owner', 'pilot', '--owner-token', 'pilot-token'] : []
    const res = run(f, ['--timeout', '60', ...ownerArgs]); expect(res.status).toBe(0)
    const status = currentStateFile(f.dir); const pidFile = join(f.dir, 'opencode.pid')
    waitForContent(status, /"state": "running"/); waitForContent(pidFile, PID_COMPLETE); waitForVerdict(status, 'running')
    const state = JSON.parse(readFileSync(status, 'utf8'))
    const workerIdentity = inspectProcess(state.workerPid)
    if (!workerIdentity) throw new Error('worker identity disappeared before the watcher fixture was ready')
    let watchedChildIdentity = { pid: state.childPid, argv: state.childArgv, startTime: state.childStartTime, cwd: state.worktree }
    if (event === 'would-clean') {
      const replacementIdentity = episodeReplacement(f, workerIdentity)
      watchedChildIdentity = replacementIdentity
      writeEpisodeReplacement(status, state, replacementIdentity)
    } else {
      ageEpisodeTree(f)
    }
    const journal = join(f.root, 'state', 'workflow-toolbox', 'lane-supervisor', 'lane-supervisor.jsonl')
    const sweepLog = join(f.root, 'sweeps.log')
    const watcher = spawnWatcher(['--project', f.dir, '--poll', '0.05'], {
      stdio: 'ignore',
      env: { ...f.env, CLAUDE_CODE_SESSION_ID: 'watching-session', WT_LANE_STALL_MINUTES: '1', WT_LANE_WATCH_TEST_SWEEP_LOG: sweepLog },
    })
    const watcherIdentity = settledIdentity(watcher.pid!)
    if (!watcherIdentity) throw new Error('watcher identity did not become readable')
    waitForContent(journal, new RegExp(`"event":"${event}"`))
    waitForLines(sweepLog, 2)
    killIdentity(watcherIdentity, 'SIGTERM')
    expect(existsSync(journal)).toBe(true)
    expect(journalEvents(journal, event)).toHaveLength(1)
    expect(journalEvents(journal, event)[0]).toMatchObject({ runId: state.runId })
    finishEpisode(event, watchedChildIdentity, state, workerIdentity)
  }, 60_000)
}
function registerRecurrentEpisodeCases() {
  it('journals a stalled episode again after it clears and recurs for the same runId', () => {
    const f = fixture(`echo $$ > "$PWD/opencode.pid"; sleep ${RECURRENT_WORKER_SECONDS}`)
    isolateWatcherHostCensus(f)
    const res = run(f, ['--timeout', String(RECURRENT_LAUNCH_TIMEOUT_SECONDS)]); expect(res.status).toBe(0)
    const status = currentStateFile(f.dir); waitForContent(join(f.dir, 'opencode.pid'), PID_COMPLETE)
    waitForContent(status, /"state": "running"/); waitForVerdict(status, 'running')
    const state = JSON.parse(readFileSync(status, 'utf8'))
    spawnedGroups.push(state.workerPid)
    const marker = join(f.dir, 'activity')
    const old = new Date(Date.now() - 120_000)
    const ageTree = worktreeAger(f, old)
    writeFileSync(marker, 'old'); ageTree(f.dir); utimesSync(f.dir, old, old)
    expect(statSync(marker).mtimeMs).toBeLessThanOrEqual(old.getTime())
    const journal = join(f.root, 'state', 'workflow-toolbox', 'lane-supervisor', 'lane-supervisor.jsonl')
    const sweepLog = join(f.root, 'sweeps.log')
    const trace = join(f.root, 'watch-trace.jsonl')
    const watcher = spawnWatcher(['--project', f.dir, '--poll', String(RECURRENT_POLL_SECONDS)], { stdio: 'ignore', env: { ...f.env, WT_LANE_STALL_MINUTES: String(RECURRENT_STALL_MINUTES), WT_LANE_WATCH_TEST_SWEEP_LOG: sweepLog, WT_LANE_WATCH_TRACE: trace } })
    const watcherIdentity = settledIdentity(watcher.pid!)
    if (!watcherIdentity) throw new Error('watcher identity did not become readable')
    const evidence = { trace, status, journal, dir: f.dir }
    stalledWaitWithEvidence(journal, /"event":"stalled"/, evidence, RECURRENT_EVENT_WAIT_MS)
    killIdentity(watcherIdentity, 'SIGSTOP')
    const clearOffset = existsSync(sweepLog) ? readFileSync(sweepLog, 'utf8').length : 0
    writeFileSync(marker, 'fresh')
    killIdentity(watcherIdentity, 'SIGCONT')
    stalledWaitWithEvidence(sweepLog, new RegExp(`${state.runId}:stalled:cleared`), evidence, RECURRENT_EVENT_WAIT_MS, clearOffset)
    killIdentity(watcherIdentity, 'SIGSTOP')
    try {
      ageTree(f.dir); utimesSync(f.dir, old, old)
      expect(statSync(marker).mtimeMs).toBeLessThanOrEqual(old.getTime())
    } finally {
      killIdentity(watcherIdentity, 'SIGCONT')
    }
    stalledWaitWithEvidence(journal, /"event":"stalled".*\n.*"event":"stalled"/s, evidence, RECURRENT_EVENT_WAIT_MS)
    killIdentity(watcherIdentity, 'SIGTERM')
    finishRecurringEpisode(journal, state)
  }, RECURRENT_TEST_TIMEOUT_MS)
}
function registerTraceOptInCases() {
  it('traces each watcher record only when opted in, including stalled predicates and write path', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    const res = run(f, ['--timeout', '60']); expect(res.status).toBe(0)
    const status = currentStateFile(f.dir)
    waitForContent(join(f.dir, 'opencode.pid'), PID_COMPLETE); waitForVerdict(status, 'running')
    const trace = join(f.root, 'watch-trace.jsonl')
    const env: NodeJS.ProcessEnv = { ...f.env, WT_LANE_STALL_MINUTES: '1' }
    delete env.WT_LANE_WATCH_TRACE
    const without = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], { encoding: 'utf8', env })
    expect(without.status, without.stderr).toBe(0)
    expect(existsSync(trace)).toBe(false)
    const withTrace = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], { encoding: 'utf8', env: { ...env, WT_LANE_WATCH_TRACE: trace } })
    expect(withTrace.status, withTrace.stderr).toBe(0)
    const lines = readFileSync(trace, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ runId: JSON.parse(readFileSync(status, 'utf8')).runId, verdict: 'running', childInspectable: true, latestWorktreeWrite: { status: 'known' }, predicates: { running: true, inspectable: true, knownWrite: true, hasWrite: true, oldEnough: false }, decision: 'clear', stallThresholdMs: 60_000 })
    expect(typeof lines[0].time).toBe('string')
    expect(typeof lines[0].latestWorktreeWrite.path).toBe('string')
    expect(typeof lines[0].latestWorktreeWrite.mtimeMs).toBe('number')
    expect(typeof lines[0].ageMs).toBe('number')
    killIdentity({ pid: JSON.parse(readFileSync(status, 'utf8')).workerPid, argv: JSON.parse(readFileSync(status, 'utf8')).workerArgv }, 'SIGTERM')
  }, 60_000)
}
function registerTraceDecisionCases() {
  it('traces journaled and already-journaled decisions for an aged running lane', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    const res = run(f, ['--timeout', '60']); expect(res.status).toBe(0)
    const status = currentStateFile(f.dir)
    waitForContent(join(f.dir, 'opencode.pid'), PID_COMPLETE); waitForVerdict(status, 'running')
    const state = JSON.parse(readFileSync(status, 'utf8'))
    spawnedGroups.push(state.workerPid)
    const old = new Date(Date.now() - 120_000)
    const ageTree = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const file = join(dir, name)
        if (file === join(f.dir, '.lane', 'supervision')) continue
        if (statSync(file).isDirectory()) ageTree(file)
        utimesSync(file, old, old)
      }
    }
    ageTree(f.dir); utimesSync(f.dir, old, old)
    const trace = join(f.root, 'watch-trace.jsonl')
    const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--poll', '0.05'], {
      encoding: 'utf8', env: { ...f.env, WT_LANE_STALL_MINUTES: '1', WT_LANE_WATCH_TRACE: trace, WT_LANE_WATCH_TEST_MAX_SWEEPS: '2' },
    })
    expect(watcher.status, watcher.stderr).toBe(0)
    const decisions = readFileSync(trace, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((line) => line.runId === state.runId)
    expect(decisions.map((line) => line.decision), JSON.stringify(decisions)).toEqual(['journaled', 'already-journaled'])
    expect(decisions.every((line) => line.predicates.oldEnough === true)).toBe(true)
  }, 60_000)
}
function registerTraceAndEnforcementCases() {
  it('disables a trace destination inside the watched tree, including symlink aliases', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    const res = run(f, ['--timeout', '60']); expect(res.status).toBe(0)
    const status = currentStateFile(f.dir)
    waitForContent(join(f.dir, 'opencode.pid'), PID_COMPLETE); waitForVerdict(status, 'running')
    const state = JSON.parse(readFileSync(status, 'utf8'))
    spawnedGroups.push(state.workerPid)
    const alias = join(f.root, 'alias')
    symlinkSync(f.dir, alias, 'dir')
    const trace = join(alias, 'watch-trace.jsonl')
    const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--poll', '0.05'], {
      encoding: 'utf8', env: { ...f.env, WT_LANE_WATCH_TRACE: trace, WT_LANE_WATCH_TEST_MAX_SWEEPS: '2' },
    })
    expect(watcher.status, watcher.stderr).toBe(0)
    expect(watcher.stderr.match(/trace destination is inside a watched worktree/g)).toHaveLength(1)
    expect(existsSync(trace)).toBe(false)
  }, 60_000)
  it.skipIf(!HOST_READS_PROCESS_CWD)(`enforce mode escalates and journals cleaned only after the orphan is gone ${NEEDS_PROCESS_CWD}`, () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    const res = run(f, ['--timeout', '60']); expect(res.status).toBe(0)
    const status = currentStateFile(f.dir); const pidFile = join(f.dir, 'opencode.pid')
    waitForContent(status, /"state": "running"/); waitForContent(pidFile, PID_COMPLETE)
    const orphan = installDeterministicGroupedOrphan(status, f.dir)
    const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], { encoding: 'utf8', env: { ...f.env, WT_LANE_ORPHAN_CLEANUP: 'enforce' }, timeout: 30_000 })
    expect(watcher.status, `${watcher.error ?? ''}\n${watcher.stderr}`).toBe(0)
    const journal = join(f.root, 'state', 'workflow-toolbox', 'lane-supervisor', 'lane-supervisor.jsonl')
    expect(readFileSync(journal, 'utf8')).toContain('"event":"cleaned"')
    expect(() => process.kill(orphan.pid, 0)).toThrow()
  }, 60_000)
}
function registerJournalFailureCases() {
  it('keeps polling after a journal write failure', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    const res = run(f, ['--timeout', '60']); expect(res.status).toBe(0)
    const status = currentStateFile(f.dir); const pidFile = join(f.dir, 'opencode.pid')
    waitForContent(status, /"state": "running"/); waitForContent(pidFile, PID_COMPLETE)
    installDeterministicOrphan(status, f.dir)
    const blocked = join(f.root, 'blocked-state'); writeFileSync(blocked, 'not a directory')
    const sweepLog = join(f.root, 'sweeps.log')
    const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--poll', '0.05'], {
      encoding: 'utf8',
      env: { ...f.env, XDG_STATE_HOME: blocked, WT_LANE_WATCH_TEST_SWEEP_LOG: sweepLog, WT_LANE_WATCH_TEST_MAX_SWEEPS: '2' },
    })
    expect(watcher.status, watcher.stderr).toBe(0)
    expect(lineCount(sweepLog)).toBe(2)
    expect(watcher.stderr.match(/journal write failed; will retry/g)).toHaveLength(1)
    expect(watcher.stderr).toContain('test sweep limit reached (2/2)')
  }, 90_000)
  it('a test sweep receipt failure is reported but cannot fail the sweep', () => {
    const f = fixture('sleep 1')
    const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], {
      encoding: 'utf8',
      env: { ...f.env, WT_LANE_WATCH_TEST_SWEEP_LOG: f.root },
    })
    expect(watcher.status, watcher.stderr).toBe(0)
    expect(watcher.stderr).toContain('LANE ORPHAN WATCH TEST MODE')
    expect(watcher.stderr).toContain('WT_LANE_WATCH_TEST_SWEEP_LOG')
    expect(watcher.stderr).toContain('test sweep log write failed; watcher behavior unchanged')
  })
}
function registerJournalAvailabilityCases() {
  it.skipIf(!HOST_READS_PROCESS_CWD)(`reports a failed enforce kill journal on stdout ${NEEDS_PROCESS_CWD}`, () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    const res = run(f, ['--timeout', '60']); expect(res.status).toBe(0)
    const status = currentStateFile(f.dir); const pidFile = join(f.dir, 'opencode.pid')
    waitForContent(status, /"state": "running"/); waitForContent(pidFile, PID_COMPLETE)
    installDeterministicGroupedOrphan(status, f.dir)
    const blocked = join(f.root, 'blocked-state'); writeFileSync(blocked, 'not a directory')
    const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], { encoding: 'utf8', env: { ...f.env, XDG_STATE_HOME: blocked, WT_LANE_ORPHAN_CLEANUP: 'enforce' }, timeout: 30_000 })
    expect(watcher.status, `${watcher.error ?? ''}\n${watcher.stderr}`).toBe(0)
    expect(watcher.stdout).toContain('kill journal failed')
  }, 60_000)
  it('on Darwin, says once that watcher-orphan detection is unavailable and still completes the sweep', () => {
    const f = fixture('sleep 0.2')
    const preload = join(f.root, 'darwin.cjs')
    writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'darwin' })\n")
    const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], {
      encoding: 'utf8',
      env: { ...f.env, NODE_OPTIONS: `--require=${preload}` },
    })
    expect(watcher.status, watcher.stderr).toBe(0)
    expect(watcher.stdout.split('\n').filter((line) => line.includes('/proc required'))).toHaveLength(1)
  })
  it('prints owner notices even when the journal is unavailable and reports that failure once', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    f.env.CLAUDE_CODE_SESSION_ID = 'owner-session'
    const res = run(f, ['--timeout', '60']); expect(res.status).toBe(0)
    const status = currentStateFile(f.dir); const pidFile = join(f.dir, 'opencode.pid')
    waitForContent(status, /"state": "running"/); waitForContent(pidFile, PID_COMPLETE)
    const orphan = installDeterministicOrphan(status, f.dir)
    const blocked = join(f.root, 'blocked-state'); writeFileSync(blocked, 'not a directory')
    const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], { encoding: 'utf8', env: { ...f.env, XDG_STATE_HOME: blocked } })
    expect(watcher.stdout).toContain('LANE would-clean:')
    expect((watcher.stderr.match(/journal write failed/g) ?? [])).toHaveLength(1)
    killIdentity(orphan, 'SIGKILL')
  })
}
function registerOwnerNoticeCases() {
  it('prints a stalled owner notice even when the journal is unavailable', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    f.env.CLAUDE_CODE_SESSION_ID = 'owner-session'
    const res = run(f, ['--timeout', '60']); expect(res.status).toBe(0)
    const status = currentStateFile(f.dir); waitForContent(status, /"state": "running"/); waitForContent(join(f.dir, 'opencode.pid'), PID_COMPLETE); waitForVerdict(status, 'running')
    const old = new Date(Date.now() - 120_000)
    const ageTree = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const file = join(dir, name)
        if (file === join(f.dir, '.lane', 'supervision')) continue
        if (statSync(file).isDirectory()) ageTree(file)
        utimesSync(file, old, old)
      }
    }
    ageTree(f.dir); utimesSync(f.dir, old, old)
    const blocked = join(f.root, 'blocked-state'); writeFileSync(blocked, 'not a directory')
    const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], { encoding: 'utf8', env: { ...f.env, XDG_STATE_HOME: blocked, WT_LANE_STALL_MINUTES: '1' } })
    expect(watcher.stdout).toContain('LANE stalled:')
    expect((watcher.stderr.match(/journal write failed/g) ?? [])).toHaveLength(1)
    process.kill(Number(/pid=(\d+)/.exec(res.stdout)?.[1]), 'SIGTERM')
  })
  it.skipIf(process.platform !== 'linux')('prints an unattributed warning even when the journal is unavailable [requires Linux /proc orphan enumeration]', async () => {
    const f = fixture('true', true)
    const child = spawnChild(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'opencode', 'run'], { cwd: f.dir, stdio: 'ignore' })
    try {
      expectLiveChild(child.pid!)
      const blocked = join(f.root, 'blocked-state'); writeFileSync(blocked, 'not a directory')
      const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], { encoding: 'utf8', env: { ...f.env, XDG_STATE_HOME: blocked } })
      expect(watcher.stdout, `stderr=${watcher.stderr} child after sweep: ${liveProcessState(child.pid!)}`).toContain(`WARNING: unattributed opencode pid=${child.pid}`)
      expect((watcher.stderr.match(/journal write failed/g) ?? [])).toHaveLength(1)
    } finally {
      try { process.kill(child.pid!, 'SIGKILL') } catch {}
    }
  })
}
function registerPlainDirectoryAttributionCases() {
  it.skipIf(process.platform !== 'linux')('attributes an allow-no-git lane from its plain-directory owner record [requires Linux /proc orphan enumeration]', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30', true)
    const runtime = join(f.root, 'fake-opencode-runtime.mjs'); writeFileSync(runtime, readFileSync(FAKE_OPENCODE, 'utf8').replace("'../../../../test-support/bounded-hook-spawn.mjs'", JSON.stringify(new URL('../../../test-support/bounded-hook-spawn.mjs', import.meta.url).href)))
    writeFileSync(join(f.root, 'bin', 'opencode'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(runtime)} opencode "$@"\n`)
    const launch = run(f, ['--timeout', '60']); expect(launch.status, launch.stderr).toBe(0)
    const workerPid = Number(/^pid=(\d+)$/m.exec(launch.stdout)?.[1])
    const stateFile = currentStateFile(f.dir)
    waitForContent(stateFile, /"state": "running"/); waitForContent(join(f.dir, 'opencode.pid'), PID_COMPLETE)
    const childPid = JSON.parse(readFileSync(stateFile, 'utf8')).childPid
    try {
      expectLiveChild(childPid)
      const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.root, '--once'], { encoding: 'utf8', env: f.env })
      expect(watcher.status, watcher.stderr).toBe(0)
      expect(watcher.stdout, `stderr=${watcher.stderr} child after sweep: ${liveProcessState(childPid)}`).not.toContain(`WARNING: unattributed opencode pid=${childPid}`)
    } finally {
      try { process.kill(workerPid, 'SIGTERM') } catch {}
    }
  })
  it.skipIf(process.platform !== 'linux')('still warns for a plain-directory opencode process with no owner record [requires Linux /proc orphan enumeration]', () => {
    const f = fixture('true', true)
    const plain = join(f.root, 'plain'); mkdirSync(plain)
    const child = spawnChild(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'opencode', 'run', '--dir', plain], { cwd: plain, stdio: 'ignore' })
    expectLiveChild(child.pid!)
    const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.root, '--once'], { encoding: 'utf8', env: f.env })
    expect(watcher.status, watcher.stderr).toBe(0)
    expect(watcher.stdout, `stderr=${watcher.stderr} child after sweep: ${liveProcessState(child.pid!)}`).toContain(`WARNING: unattributed opencode pid=${child.pid}`)
  })
  it.skipIf(process.platform !== 'linux')('does not report an unattributed opencode process whose cwd is a staging lane [requires Linux /proc orphan enumeration]', () => {
    const f = fixture('true', true)
    const staging = join(f.dir, '.claude', 'worktrees', 'wirprobe-1234567890')
    mkdirSync(join(staging, '.lane'), { recursive: true }); writeFileSync(join(staging, '.lane', 'brief.md'), `# brief\n${GATE_SECTION}`)
    const child = spawnChild(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'opencode', 'run'], { cwd: staging, stdio: 'ignore' })
    expectLiveChild(child.pid!)
    const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], { encoding: 'utf8', env: f.env })
    expect(watcher.status, watcher.stderr).toBe(0)
    expect(watcher.stdout, `stderr=${watcher.stderr} child after sweep: ${liveProcessState(child.pid!)}`).not.toContain(`unattributed opencode pid=${child.pid}`)
  })
}
function registerStagingAttributionCases() {
  it.skipIf(process.platform !== 'linux')('ignores forged supervision records in staging lanes when attributing opencode processes [requires Linux /proc orphan enumeration]', () => {
    const f = fixture('true', true)
    const staging = join(f.dir, '.claude', 'worktrees', 'wirprobe-1234567890')
    mkdirSync(join(staging, '.lane'), { recursive: true }); writeFileSync(join(staging, '.lane', 'brief.md'), `# brief\n${GATE_SECTION}`)
    const supervision = join(staging, '.lane', 'supervision')
    mkdirSync(supervision, { recursive: true })
    const child = spawnChild(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'opencode', 'run'], { cwd: f.dir, stdio: 'ignore' })
    writeFileSync(join(supervision, '1-1.json'), JSON.stringify({ runId: '1-1', state: 'launch-failed', childPid: child.pid }))
    expectLiveChild(child.pid!)
    const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], { encoding: 'utf8', env: f.env })
    expect(watcher.status, watcher.stderr).toBe(0)
    expect(watcher.stdout, `stderr=${watcher.stderr} child after sweep: ${liveProcessState(child.pid!)}`).toContain(`WARNING: unattributed opencode pid=${child.pid}`)
  })
  it.skipIf(process.platform !== 'linux').each([
    ['separate', (staging: string) => ['opencode', 'run', '--dir', staging]],
    ['equals', (staging: string) => ['opencode', 'run', `--dir=${staging}`]],
  ])('does not report an unattributed opencode process using the %s --dir form for a staging lane [requires Linux /proc orphan enumeration]', (_form, args) => {
    const f = fixture('true', true)
    const staging = join(f.dir, '.claude', 'worktrees', 'wirprobe-1234567890')
    mkdirSync(join(staging, '.lane'), { recursive: true }); writeFileSync(join(staging, '.lane', 'brief.md'), `# brief\n${GATE_SECTION}`)
    const child = spawnChild(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', ...args(staging)], { cwd: f.dir, stdio: 'ignore' })
    expectLiveChild(child.pid!)
    const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], { encoding: 'utf8', env: f.env })
    expect(watcher.status, watcher.stderr).toBe(0)
    expect(watcher.stdout, `stderr=${watcher.stderr} child after sweep: ${liveProcessState(child.pid!)}`).not.toContain(`unattributed opencode pid=${child.pid}`)
  })
  it.skipIf(process.platform !== 'linux')('does not report an unattributed opencode test fixture process [requires Linux /proc orphan enumeration]', () => {
    const f = fixture('true', true)
    const script = join(f.dir, 'test', 'fixtures', 'fake-opencode.mjs')
    mkdirSync(join(f.dir, 'test', 'fixtures'), { recursive: true }); writeFileSync(script, 'setTimeout(() => {}, 30000)\n')
    const child = spawnChild(process.execPath, [script, 'opencode', 'run'], { cwd: f.dir, stdio: 'ignore', env: f.env })
    expectLiveChild(child.pid!)
    const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], { encoding: 'utf8', env: f.env })
    expect(watcher.status, watcher.stderr).toBe(0)
    expect(watcher.stdout, `stderr=${watcher.stderr} child after sweep: ${liveProcessState(child.pid!)}`).not.toContain(`unattributed opencode pid=${child.pid}`)
  })
}
function registerTempAttributionCases() {
  it.skipIf(process.platform !== 'linux')('still warns for an unattributed process in a staging-shaped directory without a lane brief [requires Linux /proc orphan enumeration]', () => {
    const f = fixture('true', true)
    const unrelated = join(f.dir, '.claude', 'worktrees', 'wirprobe-1234567890')
    mkdirSync(unrelated, { recursive: true })
    const child = spawnChild(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'opencode', 'run'], { cwd: unrelated, stdio: 'ignore' })
    expectLiveChild(child.pid!)
    const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], { encoding: 'utf8', env: f.env })
    expect(watcher.status, watcher.stderr).toBe(0)
    expect(watcher.stdout, `stderr=${watcher.stderr} child after sweep: ${liveProcessState(child.pid!)}`).toContain(`WARNING: unattributed opencode pid=${child.pid}`)
  })
  it.skipIf(process.platform !== 'linux')('does not report an executable named opencode from the OS temp directory [requires Linux /proc orphan enumeration]', () => {
    const f = fixture('true', true)
    const fakeDir = realpathSync(mkdtempSync(join(tmpdir(), 'wt-fake-opencode-'))); roots.push(fakeDir)
    const { executable: fake, args: fakeArgs } = prepareFakeLane(fakeDir)
    const child = spawnChild(fake, fakeArgs, { cwd: f.dir, stdio: 'ignore' })
    try {
      expectLiveChild(child.pid!)
      const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], { encoding: 'utf8', env: f.env })
      expect(watcher.status, watcher.stderr).toBe(0)
      expect(watcher.stdout, `stderr=${watcher.stderr} child after sweep: ${liveProcessState(child.pid!)}`).not.toContain(`unattributed opencode pid=${child.pid}`)
    } finally {
      try { process.kill(child.pid!, 'SIGKILL') } catch {}
    }
  })
  it.skipIf(process.platform !== 'linux')('does not report an opencode shell script from the OS temp directory [requires Linux /proc orphan enumeration]', () => {
    const f = fixture('true', true)
    const fakeDir = realpathSync(mkdtempSync(join(tmpdir(), 'wt-fake-opencode-'))); roots.push(fakeDir)
    const fake = join(fakeDir, 'opencode'); writeFileSync(fake, '#!/bin/sh\nexec sleep 30\n'); chmodSync(fake, 0o755)
    const child = spawnChild('/bin/sh', [fake, 'run', 'x'], { cwd: f.dir, stdio: 'ignore' })
    try {
      // This fixture execs sleep; wait for that final argv rather than the transient shell.
      expectLiveChild(child.pid!, /argv="sleep 30"/)
      const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], { encoding: 'utf8', env: f.env })
      expect(watcher.status, watcher.stderr).toBe(0)
      expect(watcher.stdout, `stderr=${watcher.stderr} child after sweep: ${liveProcessState(child.pid!)}`).not.toContain(`unattributed opencode pid=${child.pid}`)
    } finally {
      try { process.kill(child.pid!, 'SIGKILL') } catch {}
    }
  })
}
function registerUnattributedProcessCases() {
  it.skipIf(process.platform !== 'linux')('reports an unattributed real-shape opencode process [requires Linux /proc orphan enumeration]', () => {
    const f = fixture('true', true)
    const unknown = join(f.dir, 'unknown'); mkdirSync(unknown)
    const child = spawnChild(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'opencode', 'run', '--dir', unknown], { cwd: f.dir, stdio: 'ignore' })
    try {
      expectLiveChild(child.pid!)
      const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], { encoding: 'utf8', env: f.env })
      expect(watcher.status, watcher.stderr).toBe(0)
      expect(watcher.stdout, `stderr=${watcher.stderr} child after sweep: ${liveProcessState(child.pid!)}`).toContain(`WARNING: unattributed opencode pid=${child.pid}`)
    } finally {
      try { process.kill(child.pid!, 'SIGKILL') } catch {}
    }
  })
  it.skipIf(process.platform !== 'linux')('still warns when an opencode --dir escapes a staging lane through a symlink [requires Linux /proc orphan enumeration]', () => {
    const f = fixture('true', true)
    const staging = join(f.dir, '.claude', 'worktrees', 'wirprobe-1234567890')
    const outside = join(f.root, 'outside')
    mkdirSync(join(staging, '.lane'), { recursive: true }); writeFileSync(join(staging, '.lane', 'brief.md'), `# brief\n${GATE_SECTION}`)
    mkdirSync(outside); symlinkSync(outside, join(staging, 'escape'))
    const child = spawnChild(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'opencode', 'run', '--dir', join(staging, 'escape', 'missing')], { cwd: f.dir, stdio: 'ignore' })
    expectLiveChild(child.pid!)
    const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], { encoding: 'utf8', env: f.env })
    expect(watcher.status, watcher.stderr).toBe(0)
    expect(watcher.stdout, `stderr=${watcher.stderr} child after sweep: ${liveProcessState(child.pid!)}`).toContain(`WARNING: unattributed opencode pid=${child.pid}`)
  })
  it('refuses control from a session other than the recorded owner', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30'); f.env.CLAUDE_CODE_SESSION_ID = 'owner-session'
    const res = run(f, ['--timeout', '1', '--decision-grace', '10']); expect(res.status).toBe(0)
    waitForContent(currentStateFile(f.dir), /decision-needed/)
    const quietWatcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], { encoding: 'utf8', env: { ...f.env, CLAUDE_CODE_SESSION_ID: 'other-session' } })
    expect(quietWatcher.stdout).not.toContain('LANE decision-needed')
    const control = spawnSync(process.execPath, [CONTROL, '--dir', f.dir, '--decision', 'extend'], { encoding: 'utf8', env: { ...f.env, CLAUDE_CODE_SESSION_ID: 'other-session' } })
    expect(control.status).toBe(1); expect(control.stderr).toContain('recorded owner')
    process.kill(Number(/pid=(\d+)/.exec(res.stdout)?.[1]), 'SIGTERM')
  })
}
function registerPrintedControlCases() {
  it.each(['extend', 'abandon'])('prints a %s command that runs as written outside the plugin repository', (decision) => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30'); f.env.CLAUDE_CODE_SESSION_ID = 'owner-session'
    isolateWatcherHostCensus(f)
    const res = run(f, ['--timeout', '1', '--decision-grace', '10']); expect(res.status).toBe(0)
    const status = currentStateFile(f.dir)
    waitForContent(status, /decision-needed/); waitForVerdict(status, 'decision-needed')
    const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], { encoding: 'utf8', env: f.env, timeout: 30_000 })
    expect(watcher.status, `${watcher.error ?? ''}\n${watcher.stderr}`).toBe(0)
    const command = new RegExp(`${decision} with (node .*? --decision ${decision})(?:,| before)`).exec(watcher.stdout)?.[1]
    expect(command).toBeTruthy()
    const control = spawnSync(command!, { cwd: f.root, shell: true, encoding: 'utf8', env: f.env })
    expect(control.status, control.stderr).toBe(0)
    const state = JSON.parse(readFileSync(currentStateFile(f.dir), 'utf8'))
    if (decision === 'extend') killIdentity({ pid: state.workerPid, argv: state.workerArgv }, 'SIGTERM')
    else { waitForContent(status, /abandoned/); expect(JSON.parse(readFileSync(status, 'utf8')).state).toBe('abandoned') }
  }, 60_000)
  it('single-quotes printed commands for spaces, apostrophes, and command substitutions', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    const hostile = join(f.root, "work tree ' $(touch INJECTED)")
    mkdirSync(hostile); mkdirSync(join(hostile, '.lane')); writeFileSync(join(hostile, 'brief.md'), `# brief\n${GATE_SECTION}`)
    f.dir = hostile
    f.env.CLAUDE_CODE_SESSION_ID = 'owner-session'
    const res = run(f, ['--timeout', '1', '--decision-grace', '10']); expect(res.status).toBe(0)
    const status = currentStateFile(f.dir)
    waitForContent(status, /decision-needed/); waitForVerdict(status, 'decision-needed')
    const watcher = spawnSync(process.execPath, [WATCHER, '--project', f.dir, '--once'], { encoding: 'utf8', env: f.env, timeout: 30_000 })
    expect(watcher.status, `${watcher.error ?? ''}\n${watcher.stderr}`).toBe(0)
    const command = /extend with (node .*? --decision extend)(?:,| before)/.exec(watcher.stdout)?.[1]
    expect(command).toBeTruthy()
    expect(command).toContain("'\"'\"'")
    expect(spawnSync(command!, { cwd: f.root, shell: true, encoding: 'utf8', env: f.env }).status).toBe(0)
    expect(existsSync(join(f.root, 'INJECTED'))).toBe(false)
    const state = JSON.parse(readFileSync(currentStateFile(f.dir), 'utf8'))
    killIdentity({ pid: state.workerPid, argv: state.workerArgv }, 'SIGTERM')
  }, 60_000)
}
function registerPilotControlCases() {
  it('refuses relaunch as an unknown decision', () => {
    const f = fixture('printf spawned > "$PWD/spawned"')
    const control = spawnSync(process.execPath, [CONTROL, '--dir', f.dir, '--decision', 'relaunch'], { encoding: 'utf8', env: f.env })
    expect(control.status).toBe(2)
    expect(control.stderr).toContain('required --dir and --decision extend|abandon')
  })
  it('extends and then abandons a pilot lane through control with a real worker', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    const res = run(f, ['--timeout', '1', '--decision-grace', '10', '--owner', 'pilot', '--owner-token', 'pilot-token']); expect(res.status).toBe(0)
    const status = currentStateFile(f.dir); waitForContent(status, /decision-needed/)
    const extend = spawnSync(process.execPath, [CONTROL, '--dir', f.dir, '--decision', 'extend', '--extend', '0.2', '--owner-token', 'pilot-token'], { encoding: 'utf8', env: f.env })
    expect(extend.status, extend.stderr).toBe(0)
    waitForContent(status, /"extensionCount": 1/)
    expect(JSON.parse(readFileSync(status, 'utf8'))).toMatchObject({ state: 'running', extensionCount: 1 })
    waitForContent(status, /decision-needed/)
    const abandon = spawnSync(process.execPath, [CONTROL, '--dir', f.dir, '--decision', 'abandon', '--owner-token', 'pilot-token'], { encoding: 'utf8', env: f.env })
    expect(abandon.status, abandon.stderr).toBe(0)
    waitForContent(status, /abandoned/)
    expect(JSON.parse(readFileSync(status, 'utf8'))).toMatchObject({ state: 'abandoned', decision: 'abandon' })
    const pid = Number(readFileSync(join(f.dir, 'opencode.pid'), 'utf8').trim())
    const until = Date.now() + 4000; let alive = true
    while (Date.now() < until) { try { process.kill(pid, 0); spawnSync('sleep', ['0.05']) } catch { alive = false; break } }
    expect(alive).toBe(false)
  })
  it('a SIGTERM to the worker takes the opencode process with it and writes EXIT=143 (a killed launcher used to leave the lane running)', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    const res = run(f, ['--timeout', '60']); expect(res.status).toBe(0)
    const worker = Number(/pid=(\d+)/.exec(res.stdout)?.[1])
    const pidFile = join(f.dir, 'opencode.pid'); waitForContent(pidFile, PID_COMPLETE)
    const opencodePid = Number(readFileSync(pidFile, 'utf8').trim())
    process.kill(worker, 'SIGTERM')
    const log = join(f.dir, '.lane', 'run.log'); waitFor(log, 4000)
    expect(readFileSync(log, 'utf8')).toMatch(/EXIT=143\n$/)
    const until = Date.now() + 4000; let alive = true
    while (Date.now() < until) { try { process.kill(opencodePid, 0) } catch { alive = false; break } spawnSync('sleep', ['0.05']) }
    expect(alive).toBe(false)
  })
}
function registerLaneWrittenExitCases() {
  it('ignores a lane-written EXIT=0 line and appends the host worker verdict after SIGTERM', async () => {
    const f = fixture('printf "lane done\\nEXIT=0\\n" >> "$PWD/.lane/run.log"; echo $$ > "$PWD/opencode.pid"; sleep 30')
    const res = run(f, ['--timeout', '60']); expect(res.status).toBe(0)
    const worker = Number(/pid=(\d+)/.exec(res.stdout)?.[1])
    const pidFile = join(f.dir, 'opencode.pid'); waitForContent(pidFile, PID_COMPLETE)
    const log = join(f.dir, '.lane', 'run.log')
    await watchForContent(pathJoin(f.dir, '.lane', 'run.log'), /^EXIT=0$/m)
    process.kill(worker, 'SIGTERM')
    const until = Date.now() + 4000
    while (Date.now() < until) { try { process.kill(Number(readFileSync(pidFile, 'utf8').trim()), 0); spawnSync('sleep', ['0.05']) } catch { break } }
    const lines = readFileSync(log, 'utf8').trimEnd().split(/\r?\n/)
    expect(lines.at(-1)).toBe('EXIT=143')
    expect(readFileSync(pathJoin(f.dir, '.lane', 'run.log'), 'utf8')).toContain('EXIT=0')
  })
  it('runs a known variant silently', () => {
    const f = fixture('printf "%s\\n" "$@" > "$PWD/argv"; printf "# Report\\n" > "$PWD/.lane/report.md"')
    const known = run(f, ['--variant', 'high']); expect(known.status).toBe(0)
    const log = join(f.dir, '.lane', 'run.log'); waitFor(log)
    expect(withoutSandboxNotice(known.stderr)).toBe('')
    expect(readFileSync(join(f.dir, 'argv'), 'utf8')).toMatch(/--variant\nhigh\n/)
  })

  it('refuses an unknown variant', () => {
    const f = fixture('printf spawned > "$PWD/spawned"')
    const unknown = run(f, ['--variant', 'future-effort'])
    expect(unknown.status).not.toBe(0)
    expect(unknown.stderr).toContain('future-effort')
    expect(unknown.stderr).toContain('openai/gpt-5.6-luna')
    expect(unknown.stderr).toContain('known variants')
    expect(unknown.stderr).toContain('--allow-unknown-variant')
    expect(existsSync(join(f.dir, 'spawned'))).toBe(false)
  })

}
function registerForcedVariantCases() {
  it('traces a forced unknown variant in its isolated run', () => {
    const f = fixture('printf "%s\\n" "$@" > "$PWD/argv"; printf "# Report\\n" > "$PWD/.lane/report.md"')
    const forced = run(f, ['--variant', 'future-effort', '--allow-unknown-variant'])
    expect(forced.status).toBe(0)
    const log = join(f.dir, '.lane', 'run.log')
    waitFor(log)
    expect(readFileSync(join(f.dir, 'argv'), 'utf8')).toMatch(/--variant\nfuture-effort\n/)
    expect(readFileSync(log, 'utf8')).toContain('variant=future-effort origin=override forced=true')
    expect(existsSync(join(f.dir, '.lane', 'report.md')) ? readFileSync(join(f.dir, '.lane', 'report.md'), 'utf8') : '').not.toContain('variant=future-effort')
  })
  it('refuses a malformed variant', () => {
    const malformed = run(fixture('true'), ['--variant', 'hi gh'])
    expect(malformed.status).toBe(2)
    expect(malformed.stderr).toContain('--variant')
  })
}
function registerSkillFenceArgvCases() {
  it('fences Claude Code skills while preserving the opencode argv contract and launch options', () => {
    const f = fixture('# PROVIDER_KEYS; printf "%s\\n" "$OPENCODE_DISABLE_CLAUDE_CODE_SKILLS" > "$PWD/claude-skills-fence"; printf "%s\\n" "$@" > "$PWD/argv"')
    f.env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS = 'false'
    f.env.OPENAI_API_KEY = 'selected-key'
    f.env.GOOGLE_GENERATIVE_AI_API_KEY = 'unrelated-key'
    const res = run(f, ['--variant', 'high', '--timeout', '1']); expect(res.status).toBe(0)
    waitFor(join(f.dir, '.lane', 'run.log'))
    expect(readFileSync(join(f.dir, 'claude-skills-fence'), 'utf8')).toBe('true\n')
    expect(readFileSync(join(f.dir, 'provider-keys'), 'utf8')).toBe('selected-key|unset|unset|unset\n')
    const argv = readFileSync(join(f.dir, 'argv'), 'utf8').split('\n')
    expect(argv[1]).toMatch(/^Read and execute the complete brief at .+[/\\]wt-lane-brief-[^/\\]+[/\\]brief\.md\.$/)
    expect(argv).toEqual([
      'run',
      argv[1],
      '--auto',
      '--dir',
      f.dir,
      '--model',
      'openai/gpt-5.6-luna',
      '--variant',
      'high',
      '',
    ])
  })
  it('hands the lane child an executable WT_SUITE_LOCK_CMD for the plugin suite-lock runner', () => {
    const f = fixture('suite-lock-cmd')
    const res = run(f, ['--timeout', '1']); expect(res.status, res.stderr).toBe(0)
    waitFor(join(f.dir, '.lane', 'run.log'))
    const command = readFileSync(join(f.dir, 'suite-lock-cmd'), 'utf8')
    const cli = join(ROOT, 'plugin', 'bin', process.platform === 'win32' ? 'wt-suite-lock-run.cmd' : 'wt-suite-lock-run.mjs')
    expect(command).toBe(cli)
    expect(existsSync(cli)).toBe(true)
  })
}
function registerSandboxGateCases() {
  it.skipIf(!ZSH_WORKS)('runs WT_SUITE_LOCK_CMD as one executable under zsh (skips: zsh unavailable)', () => {
    const f = fixture('suite-lock-run-zsh')
    const res = run(f, ['--timeout', '30']); expect(res.status, res.stderr).toBe(0)
    waitFor(join(f.dir, '.lane', 'run.log'), 30_000)
    expect(readFileSync(join(f.dir, 'suite-lock-run'), 'utf8')).toBe('status=0\ngate ran\n')
  }, 60_000)
  // The real sandbox binds only named paths: the CLI (and the plugin files it reads at import) must be
  // visible inside it, and the lock directory writable. The lock root is the fixture's own state dir.
  it.skipIf(!BWRAP_WORKS || !ZSH_WORKS)('runs a lane gate through WT_SUITE_LOCK_CMD inside the real bwrap sandbox (skips: bwrap unavailable or not root-owned, or zsh unavailable)', () => {
    const f = fixture('suite-lock-run-zsh')
    delete f.env.WT_LANE_SANDBOX
    f.env.WT_LANE_SANDBOX_READ = [
      join(ROOT, 'toolkit', 'packages', 'build', 'test', 'fixtures'),
      join(ROOT, 'toolkit', 'test-support'),
    ].join(':')
    const res = run(f, ['--timeout', '30']); expect(res.status, res.stderr).toBe(0)
    waitFor(join(f.dir, '.lane', 'run.log'), 30_000)
    expect(readFileSync(join(f.dir, '.lane', 'run.log'), 'utf8')).toContain('lane sandbox: bwrap')
    const gate = readFileSync(join(f.dir, 'suite-lock-run'), 'utf8')
    expect(gate).toBe('status=0\ngate ran\n')
  }, 60_000)
  it('passes only Azure credentials to an Azure lane', () => {
    const f = fixture('# PROVIDER_KEYS; printf "%s\\n" "$OPENCODE_DISABLE_CLAUDE_CODE_SKILLS" > "$PWD/claude-skills-fence"; printf "%s\\n" "$@" > "$PWD/argv"')
    Object.assign(f.env, { WT_LANE_MODELS: 'azure/gpt-5', OPENAI_API_KEY: 'unrelated-key', AZURE_API_KEY: 'azure-key', AZURE_RESOURCE_NAME: 'azure-resource' })
    const res = run(f, ['--model', 'azure/gpt-5', '--timeout', '1']); expect(res.status).toBe(0)
    waitFor(join(f.dir, '.lane', 'run.log'))
    expect(readFileSync(join(f.dir, 'provider-keys'), 'utf8')).toBe('unset|unset|azure-key|azure-resource\n')
  })
  it('refuses before launch when OpenCode ignores the fence', () => {
    const f = fixture('printf spawned > "$PWD/spawned"')
    f.env.WT_IGNORE_FENCE = '1'
    const res = run(f)
    expect(res.status).toBe(1)
    expect(withoutSandboxNotice(res.stderr)).toBe('OPENCODE_SKILL_FENCE_UNAVAILABLE: the synthetic Claude skill is still listed under the forced fence; update OpenCode or workflow-toolbox before launching.\n')
    expect(existsSync(join(f.dir, 'spawned'))).toBe(false)
  })
}
function registerSkillDiscoveryCases() {
  it('refuses before spawn when effective discovery reports a project-native refused skill', () => {
    const f = fixture('printf spawned > "$PWD/spawned"')
    f.env.WT_EFFECTIVE_SKILLS = '[{"name":"save-memory","location":"/lane/.opencode/skills/save-memory/SKILL.md"}]'
    const res = run(f)
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('save-memory at /lane/.opencode/skills/save-memory/SKILL.md')
    expect(existsSync(join(f.dir, 'spawned'))).toBe(false)
  })

  it.each(['Save-Memory', 'save_memory', 'SAVE-MEMORY'])('refuses the discovered %s variant before spawn', (name) => {
    const f = fixture('printf spawned > "$PWD/spawned"')
    f.env.WT_EFFECTIVE_SKILLS = JSON.stringify([{ name, location: `/lane/.opencode/skills/${name}/SKILL.md` }])
    const res = run(f)
    expect(res.status).toBe(1)
    expect(res.stderr).toContain(`${name} at /lane/.opencode/skills/${name}/SKILL.md`)
    expect(existsSync(join(f.dir, 'spawned'))).toBe(false)
  })

  it('drops an inherited OPENCODE_CONFIG before both effective discovery and spawn', () => {
    const f = fixture('printf "run|%s|%s|%s\\n" "$PWD" "$WT_IDENTITY_MARKER" "${OPENCODE_CONFIG-unset}" >> "$WT_IDENTITY_RECORD"; printf spawned > "$PWD/spawned"')
    f.env.WT_IDENTITY_RECORD = join(f.root, 'identity-record')
    f.env.WT_IDENTITY_MARKER = 'same'
    f.env.OPENCODE_CONFIG = join(f.root, 'unsafe.json')
    expect(run(f).status).toBe(0)
    waitFor(join(f.dir, '.lane', 'run.log'))
    expect(readFileSync(join(f.dir, 'spawned'), 'utf8')).toBe('spawned')
    expect(readFileSync(f.env.WT_IDENTITY_RECORD, 'utf8').trim().split('\n').slice(-2)).toEqual([
      `probe|${f.dir}|same|unset`,
      `run|${f.dir}|same|unset`,
    ])
  })
  it('keeps an empty allow-list launchable when the allow half is unavailable', () => {
    const f = fixture('printf spawned > "$PWD/spawned"')
    f.env.WT_INVISIBLE_ALLOW = '1'
    const res = run(f)
    expect(res.status).toBe(0)
    waitFor(join(f.dir, '.lane', 'run.log'))
    expect(readFileSync(join(f.dir, 'spawned'), 'utf8')).toBe('spawned')
  })
}
function registerSkillAllowListCases() {
  it('refuses requested single-writer, missing, and unavailable allow-list skills before launch', () => {
    const f = fixture('printf spawned > "$PWD/spawned"')
    f.env.WT_LANE_SKILLS = 'save-memory'
    expect(run(f).stderr).toContain('save-memory is a single-writer memory/board-writing skill')
    f.env.WT_LANE_SKILLS = 'missing'
    expect(run(f).stderr).toContain('missing: missing-source (skill source is missing: missing)')
    mkdirSync(join(f.config, 'skills', 'allowed'), { recursive: true })
    writeFileSync(join(f.config, 'skills', 'allowed', 'SKILL.md'), '---\nname: allowed\ndescription: allowed\n---\n')
    f.env.WT_LANE_SKILLS = 'allowed'; f.env.WT_INVISIBLE_ALLOW = '1'
    const unavailable = run(f)
    expect(unavailable.status).toBe(1)
    expect(unavailable.stderr).toContain('allow-list half failed for opencode-config-skills-paths')
    expect(existsSync(join(f.dir, 'spawned'))).toBe(false)
  })
  it.each(['save_memory', 'SAVE-MEMORY'])('refuses requested single-writer variant %s', (name) => {
    const f = fixture('printf spawned > "$PWD/spawned"')
    f.env.WT_LANE_SKILLS = name
    expect(run(f).stderr).toContain('single-writer memory/board-writing skill')
    expect(existsSync(join(f.dir, 'spawned'))).toBe(false)
  })
  it('passes the materialised mechanism only for requested allowed skills', () => {
    const f = fixture('printf "%s" "$OPENCODE_CONFIG" > "$PWD/opencode-config"')
    mkdirSync(join(f.config, 'skills', 'allowed'), { recursive: true })
    writeFileSync(join(f.config, 'skills', 'allowed', 'SKILL.md'), '---\nname: allowed\ndescription: allowed\n---\n')
    f.env.WT_LANE_SKILLS = 'allowed'
    expect(run(f).status).toBe(0)
    waitFor(join(f.dir, '.lane', 'run.log'))
    expect(readFileSync(join(f.dir, 'opencode-config'), 'utf8')).toBe(join(f.dir, '.lane', 'opencode-skills.json'))
  })
  it('refuses absent consent before spawning', () => {
    const f = fixture('echo spawned > "$PWD/spawned"')
    writeFileSync(join(f.config, 'settings.json'), '{}')
    const res = run(f); expect(res.status).not.toBe(0); expect(res.stderr).toContain('Refused:')
    expect(existsSync(join(f.dir, 'spawned'))).toBe(false)
  })
}
function registerEnvironmentSessionCases() {
  it('rejects missing required arguments', () => {
    const f = fixture('true')
    const res = spawnSync(process.execPath, [LAUNCHER, '--model', 'test/model', '--brief', join(f.dir, 'brief.md')], { encoding: 'utf8', env: f.env })
    expect(res.status).toBe(2); expect(res.stderr).toContain('missing required')
  })
  it('writes a redacted environment snapshot and launching session when the worker starts', () => {
    const f = fixture('sleep 0.2')
    delete f.env.CLAUDE_CODE_SESSION_ID
    writeFileSync(join(f.root, 'bin', 'ssh-add'), '#!/bin/sh\nprintf \'ssh-rsa AAAA fingerprint\n\'\nexit 0\n')
    spawnSync('chmod', ['+x', join(f.root, 'bin', 'ssh-add')])
    const res = run(f); expect(res.status).toBe(0)
    const text = readCompleteEnvLog(join(f.dir, '.lane', 'env.log'))
    const lines = text.trim().split('\n')
    expect(lines).toHaveLength(6)
    expect(lines[0]).toBe('CLAUDE_CODE_SESSION_ID=')
    expect(lines[1]).toMatch(/^SSH_AUTH_SOCK=(present|absent)$/)
    expect(lines[2]).toBe('ssh-add -l: exit=0 keys=1')
    expect(lines[3]).toMatch(/^HOME=(present|absent) USER=(present|absent)$/)
    expect(lines[4]).toMatch(/^node=v\d+\.\d+\.\d+$/)
    expect(lines[5]).toMatch(/^at=\d{4}-\d\d-\d\dT.*Z$/)
    expect(text).not.toMatch(/ssh-rsa|fingerprint|AAAA|\/home\//)
  })

  it('records the launching Claude session id and an empty value when absent', () => {
    const withSession = fixture('sleep 0.2')
    withSession.env.CLAUDE_CODE_SESSION_ID = 'session-under-test'
    expect(run(withSession).status).toBe(0)
    const withSessionLog = readCompleteEnvLog(join(withSession.dir, '.lane', 'env.log'))
    expect(withSessionLog).toContain('CLAUDE_CODE_SESSION_ID=session-under-test\n')

    const withoutSession = fixture('sleep 0.2')
    delete withoutSession.env.CLAUDE_CODE_SESSION_ID
    expect(run(withoutSession).status).toBe(0)
    const withoutSessionLog = readCompleteEnvLog(join(withoutSession.dir, '.lane', 'env.log'))
    expect(withoutSessionLog).toContain('CLAUDE_CODE_SESSION_ID=\n')
  })
}
function registerEnvironmentProbeCases() {
  it('records an ssh-add exit without exposing probe output', () => {
    const f = fixture('sleep 0.2')
    writeFileSync(join(f.root, 'bin', 'ssh-add'), '#!/bin/sh\nexit 2\n')
    spawnSync('chmod', ['+x', join(f.root, 'bin', 'ssh-add')])
    expect(run(f).status).toBe(0)
    const text = readCompleteEnvLog(join(f.dir, '.lane', 'env.log'))
    expect(text).toContain('ssh-add -l: exit=2 keys=0')
    expect(text).not.toMatch(/ssh-ed25519|SHA256:|secret|AAAA/)
  })
  it('reports keys=0 when ssh-add fails while still printing a sentence', () => {
    const f = fixture('sleep 0.2')
    writeFileSync(join(f.root, 'bin', 'ssh-add'), '#!/bin/sh\nprintf \'The agent has no identities.\\n\'\nexit 1\n')
    spawnSync('chmod', ['+x', join(f.root, 'bin', 'ssh-add')])
    expect(run(f).status).toBe(0)
    const text = readCompleteEnvLog(join(f.dir, '.lane', 'env.log'))
    expect(text).toContain('ssh-add -l: exit=1 keys=0')
    expect(text).not.toContain('identities')
  })
}

const DETACHED_LAUNCHER_CASES = [
  registerBriefAgeCases, registerBriefReceiptCases, registerRoleAndMemoryCases, registerWorkerLaunchCases,
  registerCloseReceiptCases, registerSignalTimeoutCases, registerLaunchGuardCases, registerLaunchLockCases,
  registerPointerIdentityCases, registerDarwinCaptureCases, registerStaleLockCases, registerRecoveryOwnerCases,
  registerEpermOwnerCases, registerSupersessionCases, registerCurrentPointerCases, registerGraceBoundCases,
  registerPreflightFailureCases, registerResumeCases, registerExistingLogCases, registerOrphanObservationCases,
  registerEpisodeDedupCases, registerRecurrentEpisodeCases, registerTraceOptInCases, registerTraceDecisionCases,
  registerTraceAndEnforcementCases, registerJournalFailureCases, registerJournalAvailabilityCases, registerOwnerNoticeCases,
  registerPlainDirectoryAttributionCases, registerStagingAttributionCases, registerTempAttributionCases, registerUnattributedProcessCases,
  registerPrintedControlCases, registerPilotControlCases, registerLaneWrittenExitCases, registerForcedVariantCases,
  registerSkillFenceArgvCases, registerSandboxGateCases, registerSkillDiscoveryCases, registerSkillAllowListCases,
  registerEnvironmentSessionCases, registerEnvironmentProbeCases,
]
describe.skipIf(process.platform === 'win32')('wt-lane detached launcher (requires POSIX process-group signals; Windows process evidence is transcript-tested)', () => {
  for (const register of DETACHED_LAUNCHER_CASES) register()
})

describe('wt-lane --priority and the removed --attach', () => {
  const base = ['--dir', '.', '--model', 'test/model', '--brief', 'brief.md']
  const remedy = (message: string | undefined) => {
    expect(message).toContain('--attach was removed')
    expect(message).toContain('compose the extra text into the brief file')
    expect(message).toContain('WT_LANE_SANDBOX_READ')
  }
  it('defaults the lane to low priority and validates the flag', () => {
    expect(parse(base).priority).toBe('low')
    expect(parse([...base, '--priority', 'normal']).priority).toBe('normal')
    expect(parse([...base, '--priority', 'urgent']).error).toContain('--priority')
  })
  it('refuses --attach in both forms with a remedy that names brief composition', () => {
    remedy(parse([...base, '--attach', 'note.md']).error)
    remedy(parse([...base, '--attach=note.md']).error)
    remedy(parse([...base, '--attach']).error)
  })
  it('refuses --owner pilot without --owner-token, naming the remedy, and accepts it with one', () => {
    for (const args of [['--owner', 'pilot'], ['--owner', 'pilot', '--owner-token', '']]) {
      const error = parse([...base, ...args]).error
      expect(error).toContain('--owner pilot requires --owner-token <token>')
      expect(error).toContain('abandon is unreachable')
      expect(error).toContain(`node -e "console.log(require('crypto').randomBytes(16).toString('hex'))"`)
    }
    const accepted = parse([...base, '--owner', 'pilot', '--owner-token', 'pilot-token'])
    expect(accepted.error).toBeUndefined()
    expect(accepted).toMatchObject({ owner: 'pilot', ownerToken: 'pilot-token' })
    expect(parse(base).error).toBeUndefined()
  })
  it('parses --allow-missing-install as a deliberate skip, off by default', () => {
    expect(parse(base).allowMissingInstall).toBe(false)
    expect(parse([...base, '--allow-missing-install']).allowMissingInstall).toBe(true)
  })
  it('leaves every other unknown argument on the generic message', () => {
    expect(parse([...base, '--attached', 'x']).error).toBe('unknown argument: --attached')
    expect(parse([...base, '--bogus']).error).toBe('unknown argument: --bogus')
  })
})

describe('wt-lane --lock-priority carries the card suite-lock level to the lane host broker', () => {
  const base = ['--dir', '.', '--model', 'test/model', '--brief', 'brief.md']
  it('leaves an absent ambient priority absent and silently resolves the child default', () => {
    const warning = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const ambient = { PATH: '/bin' }
    try {
      const env = laneWorkerEnv(ambient, null)
      expect(Object.hasOwn(ambient, 'WT_SUITE_LOCK_PRIORITY')).toBe(false)
      expect(env.WT_SUITE_LOCK_PRIORITY).toBe('P2')
      expect(env.WT_SUITE_LOCK_PRIORITY).not.toBe('undefined')
      expect(warning).not.toHaveBeenCalled()
    } finally { warning.mockRestore() }
  })
  it('accepts P0, P1 and P2 in any case, normalised to upper case; absent declares nothing', () => {
    expect(parse(base).lockPriority, 'no flag: the host resolves ambient WT_SUITE_LOCK_PRIORITY, else P2').toBeNull()
    expect([['P0'], ['p1'], ['p2']].map(([value]) => parse([...base, '--lock-priority', value!]).lockPriority)).toEqual(['P0', 'P1', 'P2'])
  })
  it.each([['release'], ['Release'], ['P3'], ['urgent'], [''], [null]])('refuses %j at parsing, naming --lock-priority', (value) => {
    const error = parse(value === null ? [...base, '--lock-priority'] : [...base, '--lock-priority', value]).error
    expect(error).toContain('--lock-priority must be P0, P1 or P2')
    if (value?.toLowerCase() === 'release') expect(error).toContain('release is reserved to the main session')
  })
  it('the worker env carries the declared level over an ambient one, and keeps an ambient pnpm choice', () => {
    const ambient = { PATH: '/bin', WT_SUITE_LOCK_PRIORITY: 'P2', pnpm_config_verify_deps_before_run: 'false' }
    expect(laneWorkerEnv(ambient, 'P0')).toEqual({ ...ambient, WT_SUITE_LOCK_CONTEXT: 'lane', WT_SUITE_LOCK_PRIORITY: 'P0' })
    expect(ambient.WT_SUITE_LOCK_PRIORITY, 'the launcher env itself is not mutated').toBe('P2')
    expect(laneWorkerEnv(ambient, null)).toEqual({ ...ambient, WT_SUITE_LOCK_CONTEXT: 'lane' })
    expect(laneWorkerEnv({ PATH: '/bin' }, null)).toEqual({ PATH: '/bin', pnpm_config_verify_deps_before_run: 'false', WT_SUITE_LOCK_CONTEXT: 'lane', WT_SUITE_LOCK_PRIORITY: 'P2' })
  })
  it('the worker env carries the declared level over an ambient one, else defaults to P2', () => {
    const ambient = { PATH: '/bin', WT_SUITE_LOCK_PRIORITY: 'P2' }
    expect(laneWorkerEnv(ambient, 'P0')).toEqual({ PATH: '/bin', pnpm_config_verify_deps_before_run: 'false', WT_SUITE_LOCK_CONTEXT: 'lane', WT_SUITE_LOCK_PRIORITY: 'P0' })
    expect(ambient.WT_SUITE_LOCK_PRIORITY, 'the launcher env itself is not mutated').toBe('P2')
    expect(laneWorkerEnv(ambient, null)).toEqual({ ...ambient, pnpm_config_verify_deps_before_run: 'false', WT_SUITE_LOCK_CONTEXT: 'lane' })
    expect(laneWorkerEnv({ PATH: '/bin' }, null)).toEqual({ PATH: '/bin', pnpm_config_verify_deps_before_run: 'false', WT_SUITE_LOCK_CONTEXT: 'lane', WT_SUITE_LOCK_PRIORITY: 'P2' })
  })
})

function setVerifyDepsEnv(env: NodeJS.ProcessEnv, value: string | undefined) {
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'pnpm_config_verify_deps_before_run') delete env[key]
  }
  if (value !== undefined) env.pnpm_config_verify_deps_before_run = value
}

describe('wt-lane pnpm dependency verification spellings', () => {
  it.each([undefined, 'true', 'false', ''])('the fixture replaces every inherited spelling with %j', (value) => {
    const env: NodeJS.ProcessEnv = { PATH: '/bin', PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: 'false', pnpm_config_verify_deps_before_run: 'false' }
    setVerifyDepsEnv(env, value)
    const spellings = Object.keys(env).filter(key => key.toLowerCase() === 'pnpm_config_verify_deps_before_run')
    expect(spellings).toEqual(value === undefined ? [] : ['pnpm_config_verify_deps_before_run'])
    if (value !== undefined) expect(env[spellings[0]!]).toBe(value)
    expect(env.PATH).toBe('/bin')
  })
  it.each(['pnpm_config_verify_deps_before_run', 'PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN'])('the model child env keeps a caller %s and gains no other spelling', (name) => {
    const caller = { PATH: '/bin', [name]: 'true' }
    const child = laneWorkerEnv(laneOpencodeChildEnv(caller, 'openai/example'), null)
    expect(child[name]).toBe('true')
    expect(Object.keys(child).filter((key) => key.toLowerCase() === 'pnpm_config_verify_deps_before_run')).toEqual([name])
  })
})

// A launch case runs the launcher to completion, then waits up to waitFor's 15 s bound for the lane's EXIT line.
// On Windows the launcher also reads process identity through PowerShell, each read bounded at 10 s, so the 20 s
// default sat below the case's own bounds: 8 to 11 s per case was typical on a hosted Windows runner, 23.6 s was seen.
const LAUNCH_THEN_EXIT_TEST_TIMEOUT_MS = 60_000

describe('wt-lane --lock-priority reaches the processes the launcher starts', () => {
  it.each([undefined, 'true', 'false', ''])('passes pnpm dependency verification through every child env filter (%j)', (value) => {
    const f = fixture('pnpm-verify-deps-env')
    setVerifyDepsEnv(f.env, value)
    const res = run(f, ['--timeout', '1'])
    const diagnostic = `verify-deps env keys=${JSON.stringify(Object.keys(f.env).filter(key => /verify.deps/i.test(key)))}; stderr=${res.stderr}`
    expect(res.status, diagnostic).toBe(0)
    waitFor(join(f.dir, '.lane', 'run.log'))
    expect(readFileSync(join(f.dir, 'pnpm-verify-deps-env'), 'utf8'), diagnostic).toBe(value ?? 'false')
  }, LAUNCH_THEN_EXIT_TEST_TIMEOUT_MS)

  it.each([[['--lock-priority', 'p0'], 'P2', 'P0'], [['--lock-priority', 'p1'], 'P0', 'P1'], [['--lock-priority', 'p2'], 'P0', 'P2'], [[], undefined, 'P2'], [[], 'P0', 'P0'], [[], 'P1', 'P1'], [[], 'P2', 'P2']] as const)('the opencode child env carries the effective level on every platform (%j, ambient %s -> %s), so a gate with no host broker queues at it', (extra, ambient, expected) => {
    const f = fixture('lock-priority-env')
    // The host resolves the priority before the child environment allow-list is applied.
    if (ambient) f.env.WT_SUITE_LOCK_PRIORITY = ambient
    const res = run(f, ['--timeout', '1', ...extra]); expect(res.status, res.stderr).toBe(0)
    waitFor(join(f.dir, '.lane', 'run.log'))
    expect(readFileSync(join(f.dir, 'lock-priority-env'), 'utf8')).toBe(expected)
  }, LAUNCH_THEN_EXIT_TEST_TIMEOUT_MS)
  it('a worker environment carries the declared level, else P2, and disables dependency verification', () => {
    expect(workerEnvironmentReceipt('P0')).toEqual({ WT_SUITE_LOCK_CONTEXT: 'lane', WT_SUITE_LOCK_PRIORITY: 'P0', pnpm_config_verify_deps_before_run: 'false' })
    expect(workerEnvironmentReceipt(null)).toEqual({ WT_SUITE_LOCK_CONTEXT: 'lane', WT_SUITE_LOCK_PRIORITY: 'P2', pnpm_config_verify_deps_before_run: 'false' })
  }, 60_000)
})

function workerEnvironmentReceipt(priority: string | null) {
  let environment: NodeJS.ProcessEnv | undefined
  const child = { pid: 42, spawnargs: ['/node', '--worker'] }
  const stdio = ['ignore', 'ignore', 'pipe']
  const functions = sourceFunctions(LAUNCHER, ['spawnDetachedLaneWorker'], {
    process: { execPath: '/node', platform: 'linux', env: {} }, Date: { now: () => 1234 }, laneWorkerEnv,
    spawnWithLaneLogStderr: (file: string, run: (streams: string[]) => unknown) => {
      expect(file).toBe('/log')
      return run(stdio)
    },
    spawn: (command: string, args: string[], options: { detached: boolean, stdio: string[], env: NodeJS.ProcessEnv }) => {
      expect([command, args, options.detached, options.stdio]).toEqual(['/node', ['--worker'], true, stdio])
      environment = options.env
      return child
    },
    writeLaneStage: () => undefined,
    publishDetachedLaneWorker: () => 0,
  })
  const inspectStartedProcess = (inspect: unknown, pid: number, options: unknown) => {
    expect([inspect, pid, options]).toEqual(['inspect', 42, { expectedCommand: '/node', expectedArgv: child.spawnargs, spawnedAt: 1234 }])
    return { identity: { pid: 42 } }
  }
  expect(functions.spawnDetachedLaneWorker({ log: '/log', lockPriority: priority }, {
    inspectProcess: 'inspect', inspectStartedProcess,
  }, {}, '42-1', '/brief', ['--worker'])).toBe(0)
  return environment
}

const SPAWNED = 'echo spawned > "$PWD/spawned"'
const LOCK = 'lockfileVersion: 9.0\nimporters: {}\n'
const spawned = (f: ReturnType<typeof fixture>) => { waitForFile(join(f.dir, 'spawned')); return existsSync(join(f.dir, 'spawned')) }
const notSpawned = (f: ReturnType<typeof fixture>) => expect(existsSync(join(f.dir, 'spawned'))).toBe(false)
function pnpmProject(dir: string, installed: string | null) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'pnpm-lock.yaml'), LOCK)
  if (installed !== null) { mkdirSync(join(dir, 'node_modules', '.pnpm'), { recursive: true }); writeFileSync(join(dir, 'node_modules', '.pnpm', 'lock.yaml'), installed) }
}
function lockedProject(f: ReturnType<typeof fixture>, name: string, lockfile: string, modules: string | null) {
  const dir = join(f.dir, name)
  mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, lockfile), '')
  if (modules !== null) mkdirSync(join(dir, 'node_modules', ...modules.split('/').filter(Boolean)), { recursive: true })
  return dir
}
function refusedFor(result: ReturnType<typeof run>, dir: string, command: string) {
  expect(result.status, result.stderr).toBe(1)
  expect(result.stderr).toContain(`wt-lane: Refused: dependencies of ${dir} are not installed`)
  expect(result.stderr).toContain('a lane cannot install them inside its sandbox')
  expect(result.stderr).toContain(`Run on the host first: (cd ${dir} && ${command})`)
  expect(result.stderr).toContain('--allow-missing-install')
}

function registerPnpmRefusals() {
  it('refuses a pnpm project with no install, naming the directory and the exact command, and spawns nothing', () => {
    const f = fixture(SPAWNED)
    pnpmProject(join(f.dir, 'toolkit'), null)
    const result = run(f)
    refusedFor(result, join(f.dir, 'toolkit'), 'pnpm install --frozen-lockfile')
    expect(result.stderr).toContain('node_modules/.pnpm/lock.yaml is missing')
    notSpawned(f)
  })
  it('refuses a pnpm install made from another lockfile', () => {
    const f = fixture(SPAWNED)
    pnpmProject(join(f.dir, 'toolkit'), 'lockfileVersion: 9.0\nimporters: { old: {} }\n')
    const result = run(f)
    refusedFor(result, join(f.dir, 'toolkit'), 'pnpm install --frozen-lockfile')
    expect(result.stderr).toContain('node_modules/.pnpm/lock.yaml differs from pnpm-lock.yaml')
    notSpawned(f)
  })
  it('refuses the lane directory itself when it is the pnpm project', () => {
    const f = fixture(SPAWNED)
    pnpmProject(f.dir, null)
    refusedFor(run(f), f.dir, 'pnpm install --frozen-lockfile')
  })
  it('refuses a pnpm project whose node_modules exists but is empty', () => {
    const f = fixture(SPAWNED)
    const dir = lockedProject(f, 'toolkit', 'pnpm-lock.yaml', '')
    refusedFor(run(f), dir, 'pnpm install --frozen-lockfile')
    notSpawned(f)
  })
  it('still refuses a CRLF lockfile whose content differs from the installed copy', () => {
    const f = fixture(SPAWNED)
    const dir = join(f.dir, 'toolkit')
    pnpmProject(dir, LOCK)
    writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\r\nimporters: { other: {} }\r\n')
    refusedFor(run(f), dir, 'pnpm install --frozen-lockfile')
  })
}

function registerOtherManagerRefusals() {
  it('refuses an npm project with no install and names npm ci', () => {
    const f = fixture(SPAWNED)
    mkdirSync(join(f.dir, 'app')); writeFileSync(join(f.dir, 'app', 'package-lock.json'), '{}\n')
    const result = run(f)
    refusedFor(result, join(f.dir, 'app'), 'npm ci')
    expect(result.stderr).toContain('node_modules/.package-lock.json is missing')
  })
  it.each([
    ['yarn.lock', 'yarn install --frozen-lockfile'],
    ['bun.lock', 'bun install --frozen-lockfile'],
    ['bun.lockb', 'bun install --frozen-lockfile'],
  ])('refuses a %s project with no node_modules, naming its command, and spawns nothing', (lockfile, command) => {
    const f = fixture(SPAWNED)
    const dir = lockedProject(f, 'app', lockfile, null)
    const result = run(f)
    refusedFor(result, dir, command)
    expect(result.stderr).toContain('node_modules is missing or empty')
    notSpawned(f)
  })
  it('refuses a yarn project whose node_modules is empty', () => {
    const f = fixture(SPAWNED)
    const dir = lockedProject(f, 'app', 'yarn.lock', '')
    refusedFor(run(f), dir, 'yarn install --frozen-lockfile')
  })
  it.each([
    ['yarn.lock', 'yarn install --frozen-lockfile'],
    ['bun.lock', 'bun install --frozen-lockfile'],
  ])('refuses a %s project whose node_modules holds only dot entries', (lockfile, command) => {
    const f = fixture(SPAWNED)
    const dir = lockedProject(f, 'app', lockfile, '.cache')
    writeFileSync(join(dir, 'node_modules', '.DS_Store'), '')
    const result = run(f)
    refusedFor(result, dir, command)
    expect(result.stderr).toContain('node_modules is missing or empty')
    notSpawned(f)
  })
}

function registerLaunchesPastCheck() {
  it('launches when every lockfile has its matching install, and ignores hidden and node_modules directories', () => {
    const f = fixture(SPAWNED)
    pnpmProject(join(f.dir, 'toolkit'), LOCK)
    mkdirSync(join(f.dir, 'app', 'node_modules'), { recursive: true }); writeFileSync(join(f.dir, 'app', 'package-lock.json'), '{}\n'); writeFileSync(join(f.dir, 'app', 'node_modules', '.package-lock.json'), '{}\n')
    pnpmProject(join(f.dir, '.cache-project'), null)
    pnpmProject(join(f.dir, 'node_modules'), null)
    const result = run(f)
    expect(result.status, result.stderr).toBe(0)
    expect(spawned(f)).toBe(true)
  })
  it('launches when pnpm-lock.yaml is checked out with CRLF line ends and pnpm\'s own copy is LF', () => {
    const f = fixture(SPAWNED)
    const dir = join(f.dir, 'toolkit')
    pnpmProject(dir, LOCK)
    writeFileSync(join(dir, 'pnpm-lock.yaml'), LOCK.replace(/\n/g, '\r\n'))
    const result = run(f)
    expect(result.status, result.stderr).toBe(0)
    expect(spawned(f)).toBe(true)
  })
}

function registerLaunchesPastOtherManagers() {
  it('launches when a yarn or bun project has a non-empty node_modules', () => {
    const f = fixture(SPAWNED)
    lockedProject(f, 'y', 'yarn.lock', 'dep'); lockedProject(f, 'b', 'bun.lock', 'dep')
    const result = run(f)
    expect(result.status, result.stderr).toBe(0)
    expect(spawned(f)).toBe(true)
  })
  it.each(['.pnp.cjs', '.pnp.js'])('launches a yarn Plug\'n\'Play project (%s, no node_modules)', (pnp) => {
    const f = fixture(SPAWNED)
    const dir = lockedProject(f, 'app', 'yarn.lock', null)
    writeFileSync(join(dir, pnp), '')
    const result = run(f)
    expect(result.status, result.stderr).toBe(0)
    expect(spawned(f)).toBe(true)
  })
  it('does not scan a node_modules directory of another case as a project', () => {
    const f = fixture(SPAWNED)
    pnpmProject(join(f.dir, 'NODE_MODULES'), null)
    const result = run(f)
    expect(result.status, result.stderr).toBe(0)
    expect(spawned(f)).toBe(true)
  })
  it('does not refuse a repository with no lockfile at all', () => {
    const f = fixture(SPAWNED)
    mkdirSync(join(f.dir, 'app')); writeFileSync(join(f.dir, 'app', 'package.json'), '{}\n')
    const result = run(f)
    expect(result.status, result.stderr).toBe(0)
    expect(spawned(f)).toBe(true)
  })
  it('launches past a missing install under --allow-missing-install', () => {
    const f = fixture(SPAWNED)
    pnpmProject(join(f.dir, 'toolkit'), null)
    const result = run(f, ['--allow-missing-install'])
    expect(result.status, result.stderr).toBe(0)
    expect(spawned(f)).toBe(true)
  })
}

describe.skipIf(process.platform === 'win32')('wt-lane refuses a worktree whose dependencies are not installed (a sandboxed lane cannot install them)', () => {
  registerPnpmRefusals()
  registerOtherManagerRefusals()
  registerLaunchesPastCheck()
  registerLaunchesPastOtherManagers()
  it('refuses --owner pilot without a token at launch with exit 2 and spawns nothing', () => {
    const f = fixture(SPAWNED)
    const result = run(f, ['--owner', 'pilot'])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('--owner pilot requires --owner-token <token>')
    notSpawned(f)
  })
})

function registerUnknownPriorityCase() {
  it('refuses an unknown --priority with exit 2 naming the flag', () => {
    const f = fixture(LOW_PRIORITY_RECORD)
    const result = run(f, ['--priority', 'urgent'])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('--priority')
  })
}
function registerBriefMessageCase(ok: (result: ReturnType<typeof run>) => void, readLog: (dir: string) => string) {
  it('passes the brief message as the only argument after run, with no -f attachment', () => {
    const f = fixture(LOW_PRIORITY_RECORD)
    ok(run(f))
    readLog(f.dir)
    const argv = waitForContent(join(f.dir, 'argv'), /\n--model\n[^\n]+\n$/).split('\n').slice(0, -1)
    expect(argv[0]).toBe('run'); expect(argv[1]).toMatch(/^Read and execute the complete brief at .+[/\\]brief\.md\.$/)
    expect(argv).not.toContain('-f')
  })
}
describe.skipIf(process.platform === 'win32')('wt-lane low priority', () => {
  const ok = (result: ReturnType<typeof run>) => expect(result.status, result.stderr).toBe(0)
  const parentNice = () => String(getPriority())
  const hasIonice = process.platform === 'linux' && spawnSync('ionice', ['-p', String(process.pid)], { stdio: 'ignore' }).status === 0
  const readLog = (dir: string) => { const log = join(dir, '.lane', 'run.log'); waitFor(log); return readFileSync(log, 'utf8') }

  // Holds at any parent niceness, 19 included. At 19 the lowering itself cannot be observed here; the injected
  // setPriority seam in lane-priority.test.ts locks that call at any niceness.
  it('runs the lane at niceness 19 by default, idles its I/O class where ionice exists, and logs the priority stage', () => {
    const f = fixture(LOW_PRIORITY_RECORD)
    ok(run(f))
    const log = readLog(f.dir)
    expect(readFileSync(join(f.dir, 'nice'), 'utf8').trim()).toBe('19')
    if (!assertsSandboxIoniceRefusal(log) && hasIonice) {
      expect(log).toContain('stage=priority nice=19 ionice=idle')
      expect(readFileSync(join(f.dir, 'ionice'), 'utf8')).toMatch(/^idle/)
    } else expect(log).toMatch(/stage=priority nice=19 ionice=(unavailable \(.+\)|unsupported-platform)/)
  })
  it('leaves the niceness alone under --priority normal and says so', () => {
    const f = fixture(LOW_PRIORITY_RECORD)
    ok(run(f, ['--priority', 'normal']))
    const log = readLog(f.dir)
    expect(readFileSync(join(f.dir, 'nice'), 'utf8').trim()).toBe(parentNice())
    expect(log).toContain('stage=priority normal')
  })
  registerUnknownPriorityCase()
  it('exits 2 on --attach (both forms) with the removal remedy and spawns nothing', () => {
    const f = fixture(LOW_PRIORITY_RECORD)
    for (const args of [['--attach', join(f.root, 'note.md')], [`--attach=${join(f.root, 'note.md')}`]]) {
      const result = run(f, args)
      expect(result.status).toBe(2)
      expect(result.stderr).toContain('--attach was removed')
      expect(result.stderr).toContain('compose the extra text into the brief file')
      expect(result.stderr).toContain('WT_LANE_SANDBOX_READ')
    }
    expect(existsSync(join(f.dir, 'nice'))).toBe(false)
  })
  registerBriefMessageCase(ok, readLog)
})

// Launch admission observed through the real launcher path (main -> launchAndObserve -> admission).
const ADMISSION_PROBE = join(ROOT, 'toolkit/packages/build/test/fixtures/launcher-counter/admission-probe.mjs')

it.skipIf(process.platform === 'win32').each([false, true])('consumes a termination queued during synchronous preflight before accepting the launch (unknown count=%s)', async (unknown) => {
  const f = fixture('true')
  f.env.WT_SLOW_PREFLIGHT_AT_COUNT = '1'
  if (unknown) f.env.WT_LAUNCHER_UNKNOWN_COUNT = '1'
  const child = spawnChild(process.execPath, [LAUNCHER, '--dir', f.dir, '--model', 'openai/gpt-5.6-luna', '--brief', join(f.dir, 'brief.md'), '--allow-no-git'], { env: f.env, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  child.stdout!.on('data', (bytes) => { stdout += String(bytes) })
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve))
  waitForContent(join(f.dir, '.lane', 'preflight-count'), /^1$/)
  child.kill('SIGTERM')
  expect(await exited, 'queued termination must refuse the unknown-count launch').toBe(143)
  const pid = Number(readFileSync(join(f.dir, '.lane', 'pid'), 'utf8'))
  const identity = inspectProcess(pid)
  if (identity) waitForIdentityExit(identity, 5_000)
  expect(inspectProcess(pid), 'cancelled launch must not leave its original worker alive').toBeNull()
  expect(stdout).not.toMatch(/^pid=/m)
}, 30_000)
type AdmissionProbe = { code: number | null, error: string | null, stops: number[], warnings: string[] }
function admissionProbe(f: ReturnType<typeof fixture>, extra: string[], env: NodeJS.ProcessEnv = {}) {
  const result = nativeSpawnSync(process.execPath, [ADMISSION_PROBE, '--dir', f.dir, '--model', 'openai/gpt-5.6-luna', '--brief', join(f.dir, 'brief.md'), '--allow-no-git', ...extra], { encoding: 'utf8', env: { ...f.env, ...env } })
  const line = result.stdout.split('\n').find((entry) => entry.startsWith('ADMISSION-PROBE '))
  return { result, probe: line ? JSON.parse(line.slice('ADMISSION-PROBE '.length)) as AdmissionProbe : null }
}
function killRecordedOpencode(f: ReturnType<typeof fixture>) {
  try { process.kill(Number(readFileSync(join(f.dir, 'opencode.pid'), 'utf8')), 'SIGKILL') } catch {}
}

describe.skipIf(process.platform !== 'linux')('wt-lane launch admission through the launcher', () => {
  it('a visibility timeout stops its spawned worker once and reports only that outcome', () => {
    const f = fixture('echo $$ > "$PWD/opencode.pid"; sleep 30')
    const { result, probe } = admissionProbe(f, [])
    try {
      expect(probe, result.stderr).not.toBeNull()
      expect(probe!.error).toMatch(/new lane was not visible to the counter within 1500ms; worker cleanup: ended \(force-stop of worker pid \d+ accepted/)
      const worker = Number(/worker pid (\d+)/.exec(probe!.error!)![1])
      expect(probe!.stops).toEqual([worker])
      expect(probe!.warnings.filter((line) => line.includes('NOT CONFIRMED'))).toEqual([])
      expect(result.stdout, 'a failed visibility wait must not publish a success pid').not.toMatch(/^pid=/m)
    } finally { killRecordedOpencode(f) }
  }, 30_000)

  it('never tracks a still-running foreign worker that rewrote the record under the same run id after this launch spawned', async () => {
    const f = fixture('true')
    const runId = '424242-1'
    const foreign = nativeSpawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { detached: true, stdio: 'ignore' })
    spawnedChildren.push(foreign)
    await new Promise((resolve) => foreign.once('spawn', resolve))
    const identity = inspectStartedProcess(inspectProcess, foreign.pid).identity
    expect(identity).toBeTruthy()
    const paths = supervisionPaths(f.dir, runId)
    const prepared = join(f.root, 'prepared')
    mkdirSync(prepared)
    writeFileSync(join(prepared, 'record.json'), JSON.stringify({ version: 1, runId, state: 'running', owner: 'session', workerPid: foreign.pid,
      workerArgv: identity.argv, workerStartTime: identity.startTime, childPid: null, childArgv: null, childStartTime: null,
      worktree: f.dir, timeoutAt: new Date(Date.now() + 60_000).toISOString(), timeoutSeconds: 60 }))
    writeFileSync(join(prepared, 'pointer.json'), JSON.stringify({ runId }))
    // The launcher's first opencode preflight runs after its current-lane check and before its worker spawn:
    // the foreign worker publishes its record and pointer there, so this launch's exclusive write hits EEXIST.
    const opencode = join(f.root, 'bin', 'opencode')
    writeFileSync(opencode, `#!/bin/sh\nif [ -f ${JSON.stringify(join(prepared, 'record.json'))} ]; then\n  mkdir -p ${JSON.stringify(paths.dir)}\n  mv ${JSON.stringify(join(prepared, 'record.json'))} ${JSON.stringify(paths.record)}\n  mv ${JSON.stringify(join(prepared, 'pointer.json'))} ${JSON.stringify(paths.pointer)}\nfi\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_OPENCODE)} opencode "$@"\n`)
    const { result, probe } = admissionProbe(f, ['--run-id', runId], { WT_ADMISSION_PROBE_STOP: 'record' })
    expect(probe, result.stderr).not.toBeNull()
    // Control readable in both outcomes: this launch did spawn its worker and was refused at the record write.
    expect(result.stderr).toContain(`Refused: supervision record ${paths.record} already exists`)
    expect(probe!.code).toBe(1)
    expect(probe!.stops, 'a foreign record must never authorize worker cleanup').toEqual([])
  }, 30_000)
})
