import { spawn, spawnSync, HOOK_SPAWN_TIMEOUT_MS, type ChildProcess } from '../../../test-support/bounded-hook-spawn.mjs'
import { once } from 'node:events'
import { setTimeout as nodeSetTimeout, clearTimeout as nodeClearTimeout } from 'node:timers'
import { createServer, request as httpRequest, type Server, type ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, utimesSync, watch, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
// @ts-expect-error standalone Node selftest shares its regression cases with Vitest
import { registerArtifactCspTests } from './artifact-server-csp.selftest.mjs'
// @ts-expect-error runtime .mjs helper shipped by the plugin has no TypeScript declaration
import { artifactUrl, assignArtifactMounts, atomicWriteJson, checkArtifactUrl, chooseRemoteUrl, deriveArtifactPort, detectTailscale, parseTailscaleServeUrl, parseWindowsCheck, probeArtifactServer, registrationPidStatus, windowsCheckScript } from '../../../../plugin/bin/lib/artifact-server.mjs'
// @ts-expect-error runtime .mjs helper shipped by the plugin has no TypeScript declaration
import { inspectProcess, sameIdentity } from '../../../../plugin/bin/lib/lane-supervisor-core.mjs'
import { wslCheckFixture } from './helpers/wsl-check-fixture.js'
import { artifactPageRequest, registerArtifactPage, resetArtifactPages } from './helpers/artifact-page.js'
import * as privateFs from 'node:fs'
import * as privatePath from 'node:path'
import { isolatedModule } from './helpers/isolated-module.js'

// How the discovery file looks to the server on each OS. Windows keeps no POSIX mode bits (a mode-0600
// write reads back as 0666), stats every file as uid 0 and has no process.getuid. The fixture's files are
// real, so their stat is reshaped to the simulated OS: the platform and the filesystem always agree.
const URL_HOSTS = [
  { platform: 'linux', mode: 0o600, uid: 1000 },
  { platform: 'darwin', mode: 0o600, uid: 501 },
  { platform: 'win32', mode: 0o666, uid: null },
] as const
type UrlHost = (typeof URL_HOSTS)[number]

function hostFilesystem(host: UrlHost): typeof privateFs {
  const statSync = ((file: privateFs.PathLike, options?: privateFs.StatSyncOptions) => {
    const info = privateFs.statSync(file, options)
    if (!info) return info
    return Object.assign(Object.create(Object.getPrototypeOf(info) as object) as privateFs.Stats, info,
      { mode: (Number(info.mode) & ~0o777) | host.mode, uid: host.uid ?? 0 })
  }) as typeof privateFs.statSync
  return { ...privateFs, statSync }
}

async function privateUrlFixture(remoteUrl: string | null, host: UrlHost) {
  const root = temporaryDir('url-unit'), artifact = join(root, 'reports', 'plan.html')
  mkdirSync(join(root, 'reports')); writeFileSync(artifact, '<p>plan</p>')
  const env = { HOME: join(root, 'home'), XDG_STATE_HOME: root }
  const output = { code: 0, stdout: '', stderr: '' }, files = hostFilesystem(host), uid = host.uid
  const process = { env, platform: host.platform, pid: 123, ...(uid === null ? {} : { getuid: () => uid }),
    argv: ['node', SERVER], stdout: { write: (text: string) => { output.stdout += text } },
    stderr: { write: (text: string) => { output.stderr += text } },
    get exitCode() { return output.code }, set exitCode(code: number) { output.code = code } }
  const globals = { process, URL, Buffer, Date: class extends Date { static override now() { return 1800000000000 } } }
  const lib = await isolatedModule(new URL('../../../../plugin/bin/lib/artifact-server.mjs', import.meta.url), {
    'node:fs': files, 'node:child_process': {}, 'node:crypto': {}, 'node:path': privatePath,
    'node:os': { homedir: () => env.HOME }, './lane-supervisor-core.mjs': {},
    './host/process-signal-boundary.mjs': { retainProcessOwner: (pid: number) => { expect(pid).toBe(123); return true } },
    './plugin-options.mjs': {}, './host/artifact-binaries.mjs': {}, './host/adapter.mjs': {},
  }, globals)
  mkdirSync(serverStateDir(root))
  const file = statePath(root)
  writeFileSync(file, JSON.stringify({ version: 'x', pid: 123, port: 48001,
    baseUrl: 'http://localhost:48001', remoteUrl, roots: [{ name: 'reports', path: join(root, 'reports') }],
    startedAt: '2027-01-15T08:00:00.000Z' }), { mode: 0o600 })
  return { artifact, file, command: async (args: string[]) => {
    Object.assign(output, { code: 0, stdout: '', stderr: '' }); process.argv = ['node', SERVER, ...args]
    await isolatedModule(pathToFileURL(SERVER), privateUrlImports(lib, files), globals)
    return { ...output }
  } }
}

function privateUrlImports(lib: object, files: typeof privateFs) {
  return { 'node:child_process': {}, 'node:crypto': {}, 'node:http': {}, 'node:fs': files,
    'node:fs/promises': {}, 'node:path': privatePath, 'node:url': { fileURLToPath },
    './lib/artifact-server.mjs': lib, './lib/cli-help.mjs': { handleHelpFlag: () => {} },
    './lib/artifact-markdown-title.mjs': {}, './lib/artifact-mermaid.mjs': {}, './lib/host/artifact-assets.mjs': {},
    './lib/artifact-tailnet.mjs': {}, './lib/artifact-tailnet-admission.mjs': {}, './lib/host/procfs.mjs': {},
    './lib/host/adapter.mjs': {}, './lib/host/artifact-control-claim.mjs': {}, './lib/plugin-options.mjs': {},
    './lib/host/process-signal-boundary.mjs': {}, './lib/host/entry-guard.mjs': { isInvokedDirectly: () => true } }
}

// Six sequential fixture phases, with teardown after the last containment failure.
const CONTAINMENT_TEST_BUDGET_MS = HOOK_SPAWN_TIMEOUT_MS * 6 + 5000

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const SERVER = join(REPO_ROOT, 'plugin/bin/wt-artifact-server.mjs')
const ENSURE = join(REPO_ROOT, 'plugin/bin/wt-artifact-server-ensure.mjs')
const MONITORS = join(REPO_ROOT, 'plugin/monitors/monitors.json')
// Capture before fake timers can replace either globals or node:timers exports.
const containmentTimer = nodeSetTimeout
const clearContainmentTimer = nodeClearTimeout
const temporaryDirs: string[] = []
const children = new class extends Set<ChildProcess> {
  override add(child: ChildProcess) { trackChildClose(child); return super.add(child) }
}()
const childOutputs = new WeakMap<ChildProcess, ReturnType<typeof captureChildOutput>>()
const ensureOutputs = new Map<string, Array<ReturnType<typeof captureChildOutput>>>()
type ProcessIdentity = { pid: number, argv: string[], startTime: number, startTimeApproximate?: boolean, image?: { name: string, path: string | null }, cwd?: string | null }
type DetachedProcess = { identity: ProcessIdentity | null, state: Discovery | null }
const detachedProcesses = new Map<number, DetachedProcess>()
const serverProcessLogs = new Map<string, { captured: Set<number>, timer: ReturnType<typeof setInterval> }>()
const FALLBACK_READINESS_MS = 5_000
const FALLBACK_DISCOVERY_MARGIN_MS = 2_000
// Test startup cap chosen equal to RETRY_WINDOW_MS in plugin/bin/wt-artifact-server-ensure.mjs;
// deferrals and the overall retry cap can keep the real monitor working beyond this test budget.
const MONITORED_SERVER_STARTUP_CAP_MS = 60_000
const STOP_CHILD_WAIT_MS = HOOK_SPAWN_TIMEOUT_MS
const STOP_DETACHED_WAIT_MS = HOOK_SPAWN_TIMEOUT_MS
// One monitor and up to four spawned servers (initial attempt plus three retries) stop sequentially.
const MONITORED_SERVER_TEARDOWN_BOUND_MS = STOP_CHILD_WAIT_MS + 4 * STOP_DETACHED_WAIT_MS + FALLBACK_DISCOVERY_MARGIN_MS
const MONITORED_SERVER_TEST_BOUND_MS = MONITORED_SERVER_STARTUP_CAP_MS + MONITORED_SERVER_TEARDOWN_BOUND_MS
// Mirrors the production retry policy in plugin/bin/wt-artifact-server-ensure.mjs when test mode is off:
// RETRY_ATTEMPTS spawns, each after SERVER_READINESS_MS of readiness wait, a 2 s monitor tick and up to
// 3 s of attached-server exit wait. The former 30 s bound was first exceeded on a Windows runner.
const PRODUCTION_RETRY_ATTEMPTS = 3
const MONITOR_RETRY_TICK_MS = 2_000
const ATTACHED_EXIT_WAIT_MS = 3_000
const PRODUCTION_RETRY_SPAWNS_BOUND_MS = PRODUCTION_RETRY_ATTEMPTS * (FALLBACK_READINESS_MS + MONITOR_RETRY_TICK_MS + ATTACHED_EXIT_WAIT_MS) + HOOK_SPAWN_TIMEOUT_MS
// The selftest includes three deliberate 5 s command timeouts; its worst isolated run was ~21 s.
// A 75 s bound exceeds three times the full-precision measured total plus 12 s of startup/cleanup margin.
const TAILNET_SELFTEST_BOUND_MS = 75_000
const FALLBACK_DISCOVERY_BOUND_MS = HOOK_SPAWN_TIMEOUT_MS
const PAUSED_CLAIM_HOLD_MS = 7_000
const OLD_CLAIM_STALE_BOUND_MS = 3_000
const CLAIM_OBSERVATION_MARGIN_MS = 1_000
const CONTENDER_OBSERVATION_MS = 500
const PAUSED_HOLDER_COMPLETION_BOUND_MS = PAUSED_CLAIM_HOLD_MS + FALLBACK_DISCOVERY_BOUND_MS
const PAUSED_HOLDER_TEST_BOUND_MS = HOOK_SPAWN_TIMEOUT_MS + OLD_CLAIM_STALE_BOUND_MS + CLAIM_OBSERVATION_MARGIN_MS + CONTENDER_OBSERVATION_MS + PAUSED_HOLDER_COMPLETION_BOUND_MS + FALLBACK_DISCOVERY_MARGIN_MS
const SIX_MONITOR_TEST_BUDGET_MS = HOOK_SPAWN_TIMEOUT_MS + MONITORED_SERVER_STARTUP_CAP_MS + 5000
// Claim publication, the four-second observation input, server discovery, then two-session attachment.
const HEARTBEATING_CLAIM_TEST_BUDGET_MS = HOOK_SPAWN_TIMEOUT_MS * 2 + 4000 + PAUSED_HOLDER_COMPLETION_BOUND_MS + 5000
// Canonical-root runner budget: two sequential 30 s containment waits plus 5 s, so 65 s. Measured history: the
// Windows worst case was 19422 ms on cross-os runs 36967768077/36971793287/36974201587; the earlier fixed budget
// was 49000 ms (about 2.5x that worst case; 20000 ms before it), too short for two full containment waits.
const CANONICAL_ROOT_SETUP_ASSERTION_CLEANUP_ALLOWANCE_MS = 5_000
const CANONICAL_ROOT_TEST_BUDGET_MS = HOOK_SPAWN_TIMEOUT_MS * 2 + CANONICAL_ROOT_SETUP_ASSERTION_CLEANUP_ALLOWANCE_MS
// Hosted Windows completed the six-monitor race but retained a process handle beyond the old 2 s removal window.
const WINDOWS_TEMP_REMOVE_RETRIES = { maxRetries: 100, retryDelay: 100 }
// Linux can exercise all adapter branches with real processes; other hosts exercise their native refusal.
const CONTROL_PLATFORMS = process.platform === 'linux' ? ['linux', 'darwin', 'win32'] : [process.platform]

describe('HTML CSP opt-ins', () => {
  registerArtifactCspTests({ before: beforeAll, after: afterAll, test: it })
})

it('keeps the canonical-root runner alive through both sequential containment waits', () => {
  const remainingAfterDiscovery = CANONICAL_ROOT_TEST_BUDGET_MS - HOOK_SPAWN_TIMEOUT_MS
  expect(remainingAfterDiscovery, 'HTTP policy containment must finish before the runner deadline').toBeGreaterThan(HOOK_SPAWN_TIMEOUT_MS)
})

function temporaryDir(tag: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `wt-artifact-${tag}-`)))
  temporaryDirs.push(dir)
  return dir
}

function pidAlive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function detachedIdentity(pid: number): ProcessIdentity | null {
  const recordedArgv = [process.execPath, SERVER, 'serve']
  // Destructive checks must not reuse lane supervision's short process-read cache.
  return inspectProcess(pid, { captureCwd: false, recordedArgv, spawnSync: spawnSync.bind(null) })
}

function trackDetached(pid: number, state: Discovery | null = null) {
  const previous = detachedProcesses.get(pid)
  const identity = previous?.identity ?? detachedIdentity(pid)
  detachedProcesses.set(pid, { identity, state: state ?? previous?.state ?? null })
}

function detachedIdentityMatches(expected: ProcessIdentity, inspect = detachedIdentity) {
  const actual = inspect(expected.pid)
  // Receipt polling can capture the command before process.title changes it. Linux exposes
  // separate argv entries; Darwin's ps adapter exposes the whole command as one entry.
  const serverArgv = [process.execPath, SERVER, 'serve']
  const startedAsServer = JSON.stringify(expected.argv) === JSON.stringify(serverArgv) ||
    (expected.argv.length === 1 && expected.argv[0] === serverArgv.join(' '))
  const serverTitleChanged = startedAsServer &&
    actual?.argv.length === 1 && actual.argv[0] === 'wt-artifact-srv'
  return sameIdentity(expected, serverTitleChanged ? { ...actual, argv: expected.argv } : actual)
}

function killWindowsTree(pid: number, run = spawnSync, includeTree = true) {
  const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
  return run(taskkill, ['/PID', String(pid), ...(includeTree ? ['/T'] : []), '/F'], { timeout: HOOK_SPAWN_TIMEOUT_MS, windowsHide: true, stdio: 'ignore' })
}

function sweepDiagnostic(stateHome: string) {
  const file = join(stateHome, 'sweep-diagnostic.jsonl')
  try { return readFileSync(file, 'utf8').trim() || '<empty>' } catch { return '<missing>' }
}

async function requestCleanMonitorStop(child: ChildProcess, shutdownFile: string) {
  if (!child.pid || !pidAlive(child.pid)) return
  writeFileSync(shutdownFile, '')
  await waitForChildClose(child)
}

async function withinContainment<T>(waiting: Promise<T>, witness: string): Promise<T> {
  let timer: ReturnType<typeof containmentTimer> | undefined
  const stalled = new Promise<never>((_resolve, reject) => {
    timer = containmentTimer(() => reject(new Error(`containment ceiling: awaiting ${witness}`)), HOOK_SPAWN_TIMEOUT_MS)
  })
  try { return await Promise.race([waiting, stalled]) }
  finally { clearContainmentTimer(timer) }
}

function waitForChildClose(child: ChildProcess) {
  // 'close' follows exit AND pipe drainage. Cache it at spawn time so an already
  // delivered close event cannot be missed, including a signal-only termination.
  return withinContainment(childCloses.get(child) ?? once(child, 'close'), `child pid=${child.pid} close`)
}

const childCloses = new WeakMap<ChildProcess, Promise<unknown>>()
function trackChildClose(child: ChildProcess) {
  const closed = new Promise((resolve) => child.once('close', resolve))
  childCloses.set(child, closed)
  return child
}

async function waitFor<T>(read: () => T | null | Promise<T | null>, timeoutMs: number = HOOK_SPAWN_TIMEOUT_MS): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await read()
    if (value !== null) return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`timed out waiting for condition; predicate=${JSON.stringify(read.toString())}`)
}

function serverStateDir(stateHome: string) {
  return join(stateHome, 'wt-artifact-server')
}

function statePath(stateHome: string) {
  return join(serverStateDir(stateHome), 'server.json')
}

function registrationsPath(stateHome: string) {
  return join(stateHome, 'wt-artifact-server', 'registrations')
}

function startupClaimPath(stateHome: string) {
  return join(stateHome, 'wt-artifact-server', 'startup.claim')
}

// The holder publishes its claim owner with atomicWriteJson: a `.<token>.json.tmp-…` staging file sits
// in the claim directory until it is renamed to `<token>.json`. A wait satisfied by "one entry" can
// wake inside that window and act on a claim with no owner yet. If the rename lands after the test
// listed the staging name and before its rmdir, the force-remove misses and rmdir meets the published
// owner (the macOS CI ENOTEMPTY); if the test removes the staging file first, the owner is never
// published. A contender started in the window reads no valid owner either. The event every claim test
// means is the PUBLISHED owner, so that is the one waited on.
const CLAIM_OWNER_FILE = /^[0-9a-f-]+\.json$/

async function waitForPublishedClaimOwner(stateHome: string): Promise<string> {
  return waitFor(() => {
    try {
      const files = readdirSync(startupClaimPath(stateHome))
      return files.length === 1 && CLAIM_OWNER_FILE.test(files[0]!) ? files[0]! : null
    } catch { return null }
  })
}

function spawnReceipts(file: string) {
  try { return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) } catch { return [] }
}

function jsonReceipts<T>(file: string): T[] {
  return spawnReceipts(file).map((line) => JSON.parse(line) as T)
}

function captureChildOutput(child: ChildProcess) {
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk) => { stdout += String(chunk) })
  child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
  return { stdout: () => stdout, stderr: () => stderr }
}

function childOutput(child: ChildProcess) {
  let output = childOutputs.get(child)
  if (!output) {
    output = captureChildOutput(child)
    childOutputs.set(child, output)
  }
  return output
}

function captureSpawnedServers(file: string, captured: Set<number>) {
  for (const value of spawnReceipts(file)) {
    const pid = Number(value)
    if (!Number.isSafeInteger(pid) || pid <= 1 || captured.has(pid)) continue
    trackDetached(pid)
    if (detachedProcesses.get(pid)?.identity) captured.add(pid)
  }
}

function watchSpawnedServers(file: string) {
  if (serverProcessLogs.has(file)) return
  const captured = new Set<number>()
  const timer = setInterval(() => captureSpawnedServers(file, captured), 250)
  timer.unref()
  serverProcessLogs.set(file, { captured, timer })
}

function lastOutputLine(value: string) {
  return value.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? '<none>'
}

function monitorStateFailure(stateHome: string, monitor: ChildProcess, reason: string) {
  const output = childOutput(monitor)
  const processes = spawnReceipts(join(stateHome, 'server-processes.log'))
    .map((pid) => `${pid}: ${pidAlive(Number(pid)) ? 'alive' : 'dead'}`)
  return new Error(`${reason}; last stdout=${JSON.stringify(lastOutputLine(output.stdout()))}; last stderr=${JSON.stringify(lastOutputLine(output.stderr()))}; server-processes=${JSON.stringify(processes)}; last state=${JSON.stringify(readState(stateHome))}`)
}

type RootRecord = { name: string, path: string }
type Discovery = {
  version: string
  pid: number
  port: number
  baseUrl: string
  remoteUrl: string | null
  tailnetDetection?: { status: 'available' | 'no-serve-route' | 'no-tailnet' | 'unavailable', reason: string | null }
  tailnetVia?: 'native' | 'windows-interop' | null
  roots: RootRecord[]
  mounts?: RootRecord[]
  startedAt: string
}

const CHROME = process.env.CHROME_BIN ?? ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(existsSync)

type BrowserCommand = { command: string, args: string[] }
type RenderResult = {
  // completed: the browser printed the whole --dump-dom serialization. stoppedAfterDump: it had not exited
  // EXIT_GRACE_MS after that, so the helper stopped it and its exit code says nothing about the page.
  completed: boolean, stoppedAfterDump: boolean, code: number | null, pid: number | undefined, stdout: string, stderr: string
}
// Per-render bound. Not derived from a tail distribution (none is recorded): green runs of the whole test took up to
// 10.3 s on hosted Ubuntu (cross-OS runs 36747716994 and 36811210122) and one render 0.7-3.9 s locally under CPU load;
// the bound is about twice the slowest green, and its message names the render stage when it fires.
const RENDER_BOUND_MS = 20_000
// A browser still alive this long after printing its complete DOM is stopped, and the test log says so.
const EXIT_GRACE_MS = 2_000
// The renders run in parallel, but their Windows tree-termination commands run synchronously in sequence.
// Include both command ceilings so the render diagnosis arrives before the runner's own timeout.
const STATE_WAIT_MS = 15_000
const SECURITY_MATRIX_TEST_BOUND_MS = STATE_WAIT_MS + RENDER_BOUND_MS + HOOK_SPAWN_TIMEOUT_MS * 2 + 3_000
// A render can exhaust its stage bound before Windows tree termination consumes its own ceiling.
const BROWSER_CONTROL_TEST_BUDGET_MS = RENDER_BOUND_MS + HOOK_SPAWN_TIMEOUT_MS + 5000

function dumpComplete(stdout: string) {
  return stdout.trimEnd().endsWith('</html>')
}

// Counts the signals stopBrowser actually sends, so a lock can prove an exited browser was never signalled: a
// SIGKILLed process can still answer kill(pid, 0) as a zombie until it is reaped, so liveness cannot prove it.
let browserSignals = 0

function stopBrowser(child: ChildProcess) {
  // Once the browser has exited its pid may be reused: signalling that pid's group or tree could reach an
  // unrelated process, so an exited browser is never signalled.
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  browserSignals += 1
  // POSIX: the browser leads its own process group, so its renderer and utility processes go with it. SIGKILL,
  // because a browser stuck in its own shutdown is the case being stopped. Windows: the process tree.
  if (process.platform === 'win32') { killWindowsTree(child.pid); return }
  try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
}

function renderInChrome(url: string, options: { browser?: BrowserCommand, boundMs?: number, exitGraceMs?: number } = {}) {
  const browser = options.browser ?? (CHROME ? { command: CHROME, args: [] } : null)
  if (!browser) throw new Error('Chrome/Chromium is unavailable')
  const boundMs = options.boundMs ?? RENDER_BOUND_MS
  const exitGraceMs = options.exitGraceMs ?? EXIT_GRACE_MS
  return new Promise<RenderResult>((resolve, reject) => {
    const profile = temporaryDir('chrome-profile')
    const child = spawn(browser.command, [
      ...browser.args, '--headless=new', '--no-sandbox', '--disable-gpu', `--user-data-dir=${profile}`,
      '--dump-dom', '--virtual-time-budget=2000', url,
    ], { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
    children.add(child)
    let stdout = ''
    let stderr = ''
    let stdoutEnded = false
    let settled = false
    let grace: ReturnType<typeof setTimeout> | undefined
    const finish = () => { settled = true; clearTimeout(bound); clearTimeout(grace) }
    const settle = (result: Omit<RenderResult, 'pid' | 'stdout' | 'stderr'>) => {
      if (settled) return
      finish()
      resolve({ ...result, pid: child.pid, stdout, stderr })
    }
    // Headless Chrome can print its complete serialization and then never exit. The dump is the browser's own
    // completion signal: a browser that has not exited shortly after it is stopped, and the log records it.
    const stopAfterDump = (waitedMs: number) => {
      console.error(`renderInChrome: ${url} printed its complete DOM and had not exited after ${waitedMs} ms; stopping it. stderr tail:\n${stderr.slice(-2_000)}`)
      settle({ completed: true, stoppedAfterDump: true, code: null })
      stopBrowser(child)
    }
    let dumpedAt = 0
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk)
      if (!settled && dumpComplete(stdout)) {
        if (grace) return
        dumpedAt = Date.now()
        grace = setTimeout(() => stopAfterDump(exitGraceMs), exitGraceMs)
      }
    })
    child.stdout?.once('end', () => { stdoutEnded = true })
    child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
    const bound = setTimeout(() => {
      if (settled) return
      // A dump completed inside the exit grace is a complete render, even when the bound comes first.
      if (dumpedAt) { stopAfterDump(Date.now() - dumpedAt); return }
      finish()
      stopBrowser(child)
      reject(new Error(`Chrome produced no complete DOM for ${url} within ${boundMs} ms (stdout ${stdout.length} bytes, ${child.exitCode !== null || child.signalCode !== null ? 'browser exited, stdout still open' : 'exit not seen'}); stderr tail:\n${stderr.slice(-2_000)}`))
    }, boundMs)
    child.once('error', (error) => {
      if (settled) return
      finish()
      reject(error)
    })
    child.once('exit', (code) => {
      children.delete(child)
      // 'exit' can fire while stdout is still open; the dump is read once stdout has ended (bounded by the render).
      const done = () => settle({ completed: dumpComplete(stdout), stoppedAfterDump: false, code })
      if (stdoutEnded || !child.stdout) done()
      else child.stdout.once('end', done)
    })
  })
}

function readState(stateHome: string): Discovery | null {
  try { return JSON.parse(readFileSync(statePath(stateHome), 'utf8')) as Discovery } catch { return null }
}

function baseEnv(stateHome: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const bin = temporaryDir('tailscale-default-absent')
  const preload = join(bin, 'no-host-standard-installs.cjs')
  writeFileSync(preload, `
const fs = require('node:fs')
const { syncBuiltinESMExports } = require('node:module')
const exists = fs.existsSync
const hostInstalls = new Set([
  '/mnt/c/Program Files/Tailscale/tailscale.exe',
  '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
])
fs.existsSync = (file) => hostInstalls.has(String(file)) ? false : exists(file)
syncBuiltinESMExports()
`)
  return {
    ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`, XDG_STATE_HOME: stateHome,
    WT_ARTIFACT_SERVER_TAILSCALE_BINARY: process.execPath,
    // Interop fixtures replace PATH and must declare WSL independently of the real host.
    WSL_DISTRO_NAME: extra.PATH ? 'fixture' : process.env.WSL_DISTRO_NAME,
    WT_ARTIFACT_SERVER_REGISTRATION_POLL_MS: '25', WT_ARTIFACT_SERVER_TEST_MODE: '1',
    WT_ARTIFACT_SERVER_TEST_PORT_ATTEMPTS: '1', ...extra,
    NODE_OPTIONS: `${extra.NODE_OPTIONS ?? process.env.NODE_OPTIONS ?? ''} --require=${JSON.stringify(preload)}`,
  }
}

async function reservePort(host = '127.0.0.1') {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, host, resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('listener has no TCP port')
  return { port: address.port, server }
}

async function listenWithReservedFallback(first: Server) {
  while (true) {
    const fallback = await reservePort()
    if (fallback.port <= 1) { await closeServer(fallback.server); continue }
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => reject(error)
        first.once('error', onError)
        first.listen(fallback.port - 1, '127.0.0.1', () => {
          first.removeListener('error', onError)
          resolve()
        })
      })
      return { port: fallback.port - 1, fallback }
    } catch {
      await closeServer(fallback.server)
    }
  }
}

async function closeServer(server: Server) {
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

async function listenWhenReleased(server: Server, port: number, timeoutMs = HOOK_SPAWN_TIMEOUT_MS) {
  await waitFor(async () => {
    const listening = await new Promise<boolean>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException) => {
        if (error.code === 'EADDRINUSE') resolve(false)
        else reject(error)
      }
      server.once('error', onError)
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', onError)
        resolve(true)
      })
    })
    return listening ? true : null
  }, timeoutMs)
}

async function stopChild(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM', includeWindowsTree = true) {
  if (!child.pid || !pidAlive(child.pid)) return
  const pid = child.pid
  if (process.platform === 'win32') killWindowsTree(pid, spawnSync, includeWindowsTree)
  else child.kill(signal)
  await waitForChildClose(child)
}

async function detachedServerMatches(expected: Discovery) {
  try {
    const actual = await health(expected)
    return actual.pid === expected.pid && actual.port === expected.port && actual.version === expected.version &&
      actual.uid === (typeof process.getuid === 'function' ? process.getuid() : userInfo().username)
  } catch {
    return false
  }
}

async function stopDetached(pid: number, record: DetachedProcess) {
  if (!pidAlive(pid)) {
    detachedProcesses.delete(pid)
    return
  }
  const processMatches = record.identity ? detachedIdentityMatches(record.identity) : false
  // A loaded hosted Windows runner can time out the PowerShell identity refresh. The live server's
  // authenticated protocol identity is the bounded fallback; no identity evidence still means no kill.
  const serverMatches = process.platform === 'win32' && record.state ? await detachedServerMatches(record.state) : false
  if (!processMatches && !serverMatches) {
    detachedProcesses.delete(pid)
    return
  }
  try {
    if (process.platform === 'win32') {
      killWindowsTree(pid)
    } else {
      process.kill(pid, 'SIGTERM')
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    detachedProcesses.delete(pid)
    return
  }
  await waitFor(() => pidAlive(pid) ? null : true, STOP_DETACHED_WAIT_MS).catch(() => {
    throw new Error(`timed out waiting for detached artifact server pid=${pid} to exit before teardown`)
  })
  detachedProcesses.delete(pid)
}

// Every process that can write into, or hold as its cwd, a directory this test created must have EXITED
// before the directory is removed. A detached server started by an ensure monitor outlives the monitor:
// its next registration poll rewrites server.json (atomicWriteJson recreates the state directory), which
// made the recursive removal fail with ENOTEMPTY on macOS whenever the test never called waitForState.
async function stopTestProcesses() {
  // Monitors first: a live monitor can still spawn a server, so the spawn logs are final only afterwards.
  for (const child of [...children]) {
    children.delete(child)
    await stopChild(child)
  }
  for (const [file, record] of serverProcessLogs) {
    clearInterval(record.timer)
    captureSpawnedServers(file, record.captured)
  }
  serverProcessLogs.clear()
  for (const stateHome of ensureOutputs.keys()) {
    const state = readState(stateHome)
    if (state && pidAlive(state.pid)) trackDetached(state.pid, state)
  }
  for (const [pid, record] of [...detachedProcesses]) await stopDetached(pid, record)
}

afterEach(async () => {
  await stopTestProcesses()
  resetArtifactPages()
  for (const dir of temporaryDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, ...(process.platform === 'win32' ? WINDOWS_TEMP_REMOVE_RETRIES : {}) })
  }
  ensureOutputs.clear()
}, MONITORED_SERVER_TEARDOWN_BOUND_MS)

function spawnEnsure(cwd: string, env: NodeJS.ProcessEnv) {
  const stateHome = env.XDG_STATE_HOME
  // Every platform: teardown must know each server pid a monitor spawned, even one the test never discovered.
  const processLog = stateHome ? join(stateHome, 'server-processes.log') : null
  const child = spawn(process.execPath, [ENSURE], {
    cwd,
    env: processLog ? { ...env, WT_ARTIFACT_SERVER_TEST_SERVER_PROCESS_LOG: processLog } : env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.add(child)
  if (stateHome) {
    const output = childOutput(child)
    ensureOutputs.set(stateHome, [...ensureOutputs.get(stateHome) ?? [], output])
  }
  if (processLog) watchSpawnedServers(processLog)
  return child
}

function runCli(args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
  return new Promise<{ code: number | null, stdout: string, stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [SERVER, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
    child.once('exit', (code) => resolve({ code, stdout, stderr }))
  })
}

async function waitForState(stateHome: string, predicate: (state: Discovery) => boolean = () => true, timeoutMs: number = HOOK_SPAWN_TIMEOUT_MS,
  options: { monitor?: ChildProcess, track?: boolean } = {}) {
  const deadline = Date.now() + timeoutMs
  const state = await new Promise<Discovery>((resolve, reject) => {
    let watcher: ReturnType<typeof watch> | null = null
    let poller: ReturnType<typeof setInterval> | null = null
    const monitor = options.monitor
    const output = monitor ? childOutput(monitor) : null
    const stopWaiting = () => stopStateWaiting(timer, poller, watcher, monitor, onOutput, onExit)
    const timer = setTimeout(() => { stopWaiting(); rejectStateTimeout(stateHome, predicate, timeoutMs, monitor, reject) }, timeoutMs)
    const inspect = () => {
      const value = readState(stateHome)
      if (!value || !predicate(value)) return false
      stopWaiting()
      resolve(value)
      return true
    }
    const fail = (reason: string) => failStateMonitor(stateHome, monitor!, reason, inspect, stopWaiting, reject)
    let terminalReason: string | null = null
    const onOutput = () => readStateMonitorOutput(output, (reason) => { terminalReason = reason; fail(terminalReason) })
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      terminalReason ??= `monitor exited code=${code} signal=${signal}`
      fail(terminalReason)
    }
    const arm = () => armStateWatch(stateHome, deadline, inspect, () => watcher, (next) => { watcher = next }, arm)
    // fs.watch is the fast path, not the correctness boundary: events may be coalesced or
    // dropped on every supported platform. Poll the state predicate as a bounded backstop.
    poller = setInterval(() => {
      if (!inspect() && terminalReason) fail(terminalReason)
    }, 50)
    monitor?.stdout?.on('data', onOutput)
    monitor?.on('exit', onExit)
    arm()
    if (monitor && (monitor.exitCode !== null || monitor.signalCode !== null)) onExit(monitor.exitCode, monitor.signalCode)
    else onOutput()
  })
  if (options.track !== false) trackDetached(state.pid, state)
  return state
}

function stopStateWaiting(timer: ReturnType<typeof setTimeout>, poller: ReturnType<typeof setInterval> | null,
  watcher: ReturnType<typeof watch> | null, monitor: ChildProcess | undefined, onOutput: () => void,
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void) {
  clearTimeout(timer)
  if (poller) clearInterval(poller)
  watcher?.close()
  monitor?.stdout?.removeListener('data', onOutput)
  monitor?.removeListener('exit', onExit)
}

function readStateMonitorOutput(output: ReturnType<typeof childOutput> | null, fail: (reason: string) => void) {
  const terminal = output?.stdout().match(/^ARTIFACT SERVER (?:NOT STARTED|RETRY STOPPED):[^\r\n]*\r?\n/m)?.[0]
  if (terminal) fail(`monitor reported ${terminal.trimEnd()}`)
}

function rejectStateTimeout(stateHome: string, predicate: (state: Discovery) => boolean, timeoutMs: number,
  monitor: ChildProcess | undefined, reject: (error: Error) => void) {
  if (monitor) {
    reject(monitorStateFailure(stateHome, monitor, `timed out waiting for monitor state after ${timeoutMs} ms`))
    return
  }
  const outputs = ensureOutputs.get(stateHome) ?? []
  const stdout = outputs.map((output) => lastOutputLine(output.stdout())).at(-1) ?? '<none>'
  const stderr = outputs.map((output) => lastOutputLine(output.stderr())).at(-1) ?? '<none>'
  reject(new Error(`timed out waiting for artifact server state; predicate=${JSON.stringify(predicate.toString())}; last state=${JSON.stringify(readState(stateHome))}; last stdout=${JSON.stringify(stdout)}; last stderr=${JSON.stringify(stderr)}`))
}

function failStateMonitor(stateHome: string, monitor: ChildProcess, reason: string, inspect: () => boolean,
  stopWaiting: () => void, reject: (error: Error) => void) {
  if (inspect()) return
  // A monitor can give up while an already-spawned server is still starting.
  // Only reject once every recorded server has also lost its chance to publish.
  if (spawnReceipts(join(stateHome, 'server-processes.log')).some((pid) => pidAlive(Number(pid)))) return
  stopWaiting()
  reject(monitorStateFailure(stateHome, monitor, reason))
}

function armStateWatch(stateHome: string, deadline: number, inspect: () => boolean,
  current: () => ReturnType<typeof watch> | null, publish: (watcher: ReturnType<typeof watch>) => void, arm: () => void) {
  if (inspect()) return
  if (Date.now() >= deadline) return
  current()?.close()
  const stateDir = join(stateHome, 'wt-artifact-server')
  // Canonical spelling before libuv: fs.watch on an 8.3 short name can abort a Windows worker.
  const watchTarget = realpathSync.native(existsSync(stateDir) ? stateDir : stateHome)
  publish(watch(watchTarget, { persistent: false }, () => {
    if (!inspect() && existsSync(stateDir)) arm()
  }))
  inspect()
}

// Every request opens its own socket (`agent: false`), never a pooled keep-alive socket of Node's global agent
// (keep-alive by default since Node 19). Tests kill servers and reuse ports, so a pooled socket can belong to a dead
// or closing server and the next request on it reads `ECONNRESET` (the suspected cause of the bare `read ECONNRESET`
// failures on hosted Windows runners; not reproduced locally).
function rawRequest(port: number, pathname: string, host?: string, connectHost = '127.0.0.1', method = 'GET'): Promise<{ status: number, body: string, headers: Record<string, string | string[] | undefined> }> {
  const page = artifactPageRequest(port, pathname)
  if (page) return page
  return new Promise((resolvePromise, reject) => {
    const headers = host === undefined ? {} : { Host: host }
    const req = httpRequest({ host: connectHost, port, path: pathname, method, headers, setHost: host !== undefined, agent: false }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { body += chunk })
      response.on('end', () => resolvePromise({ status: response.statusCode ?? 0, body, headers: response.headers }))
    })
    req.once('error', reject)
    req.end()
  })
}

async function health(state: Discovery) {
  const response = await rawRequest(state.port, '/__wt-artifact-server/health', `localhost:${state.port}`)
  return JSON.parse(response.body) as { service: string, version: string, uid: number | string, pid: number, port: number, registeredSessions: number }
}

// The stand-in must stay silent whatever the runner's NODE_OPTIONS: the CI diagnostic step sets --trace-exit,
// which makes any node child print its exit stack on stderr.
function envWithoutNodeOptions() {
  const env = { ...process.env }
  delete env.NODE_OPTIONS
  return env
}

type Handler = Parameters<typeof createServer>[1]
function eventBarrier() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

async function probeAgainst(handler: Handler, timeout: number, drive: () => Promise<void> = async () => {}) {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as { port: number }
  // Socket I/O stays real, but its independent idle clock must not race fixture
  // arrival on a loaded host. Drive the probe's whole-budget timer virtually.
  const idleTimeout = vi.spyOn(Socket.prototype, 'setTimeout').mockImplementation(function (this: Socket, _ms, callback) {
    if (callback) this.once('timeout', callback)
    return this
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const pending = probeArtifactServer(port, timeout)
    await withinContainment(drive(), 'probe fixture event')
    const result = await withinContainment(pending, 'health probe settlement')
    expect(vi.getTimerCount(), 'probe must clear its whole-budget timer').toBe(0)
    return { result }
  } finally {
    vi.useRealTimers()
    idleTimeout.mockRestore()
    server.closeAllConnections()
    await closeServer(server)
  }
}

function pausedStopPreload(stateHome: string, pid: number) {
  const preload = join(stateHome, 'pause-on-term.cjs')
  const spawns = join(stateHome, 'replacement-spawns.log')
  writeFileSync(preload, `
const { appendFileSync } = require('node:fs')
const childProcess = require('node:child_process')
const { syncBuiltinESMExports } = require('node:module')
const kill = process.kill.bind(process)
process.kill = (pid, signal) => kill(pid, pid === ${pid} && signal === 'SIGTERM' ? 'SIGSTOP' : signal)
const spawn = childProcess.spawn
childProcess.spawn = (...args) => {
  appendFileSync(${JSON.stringify(spawns)}, 'spawn\\n')
  return spawn(...args)
}
syncBuiltinESMExports()
`)
  return { preload, spawns }
}

function controlPlatformEnv(stateHome: string, env: NodeJS.ProcessEnv, platform: string) {
  const preload = join(stateHome, 'control-platform.mjs')
  const spawns = join(stateHome, 'control-spawns.log')
  const identities = join(stateHome, 'control-identities.jsonl')
  const adapterUrl = new URL('../../../../plugin/bin/lib/host/adapter.mjs', import.meta.url).href
  writeFileSync(preload, `
import { appendFileSync } from 'node:fs'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { createHostAdapter, hostAdapter } from ${JSON.stringify(adapterUrl)}
Object.assign(hostAdapter, createHostAdapter({ platform: ${JSON.stringify(platform)} }))
const identity = hostAdapter.readProcessIdentity
hostAdapter.readProcessIdentity = (pid) => {
  const result = identity(pid)
  appendFileSync(${JSON.stringify(identities)}, JSON.stringify(result) + '\\n')
  return result
}
const spawn = childProcess.spawn
childProcess.spawn = (...args) => {
  appendFileSync(${JSON.stringify(spawns)}, 'spawn\\n')
  return spawn(...args)
}
syncBuiltinESMExports()
`)
  return { env: { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(preload).href}` }, spawns, identities }
}

function expectIdentityRefusal(result: Awaited<ReturnType<typeof runCli>>, control: ReturnType<typeof controlPlatformEnv>, platform: string) {
  expect(result.code).toBe(1)
  expect(result.stdout).toBe('')
  expect(result.stderr).toBe("artifact server: could not verify the server's identity; nothing was stopped\n")
  expect(jsonReceipts(control.identities).at(-1)).toEqual({ status: 'unknown', reason: `PROCESS_IDENTITY_UNAVAILABLE on ${platform}` })
  expect(spawnReceipts(control.spawns), 'identity refusal must not spawn a second server').toHaveLength(0)
}

describe.each(CONTROL_PLATFORMS)('artifact stop confirmation with a real paused process (%s adapter)', { timeout: CONTAINMENT_TEST_BUDGET_MS }, (platform) => {
  it.each(['stop', 'restart'])('%s respects platform identity availability while the original PID lives', async (command) => {
    const stateHome = temporaryDir('paused-stop-state')
    const reservation = await reservePort()
    await closeServer(reservation.server)
    const env = baseEnv(stateHome, { WT_ARTIFACT_SERVER_PORT: String(reservation.port) })
    const server = spawn(process.execPath, [SERVER, 'serve'], { env, stdio: 'ignore' })
    children.add(server)
    const state = await waitForState(stateHome, () => true, STATE_WAIT_MS, { track: false })
    const { preload, spawns } = pausedStopPreload(stateHome, state.pid)
    const control = controlPlatformEnv(stateHome, env, platform)
    try {
      const result = await runCli([command, '--force'], { ...control.env, NODE_OPTIONS: `${control.env.NODE_OPTIONS} --require=${JSON.stringify(preload)}` })
      expect(pidAlive(state.pid)).toBe(true)
      if (platform !== 'linux') {
        expectIdentityRefusal(result, control, platform)
        expect((await health(state)).pid).toBe(state.pid)
        expect(readState(stateHome)?.pid).toBe(state.pid)
        return
      }
      expect((await probeArtifactServer(state.port, 200)).kind).toBe('unknown')
      expect(result.stdout, 'a live paused server must not be reported stopped').toBe('')
      expect(result.stderr).toBe(`artifact server: verified PID ${state.pid} did not stop\n`)
      expect(result.code).toBe(1)
      expect(existsSync(spawns), 'restart must not spawn while the verified PID lives').toBe(false)
    } finally {
      if (platform === 'linux') {
        process.kill(state.pid, 'SIGCONT')
        const stopped = await runCli(['stop', '--force'], control.env)
        expect(stopped.code, stopped.stderr).toBe(0)
        expect(stopped.stdout).toBe('artifact server: stopped\n')
        await waitFor(() => pidAlive(state.pid) ? null : true)
      } else await stopChild(server)
    }
  }, CONTAINMENT_TEST_BUDGET_MS)
})

function drainingResponsePreload(stateHome: string) {
  const preload = join(stateHome, 'draining-response.cjs')
  writeFileSync(preload, `
const { Server } = require('node:http')
const emit = Server.prototype.emit
Server.prototype.emit = function (event, ...args) {
  if (event === 'request' && args[0].url === '/drain') {
    args[1].writeHead(200)
    args[1].write('unfinished response')
    return true
  }
  return emit.call(this, event, ...args)
}
`)
  return preload
}

async function holdDrainingResponse(port: number) {
  const request = httpRequest({ host: '127.0.0.1', port, path: '/drain', agent: false })
  await new Promise<void>((resolve, reject) => {
    request.once('response', (response) => { response.resume(); resolve() })
    request.once('error', reject)
    request.end()
  })
  return request
}

describe.each(CONTROL_PLATFORMS)('artifact stop confirmation with a real draining response (%s adapter)', { timeout: CONTAINMENT_TEST_BUDGET_MS }, (platform) => {
  it.each(['stop', 'restart'])('%s respects platform identity availability while the original response drains', async (command) => {
    const stateHome = temporaryDir('draining-stop-state')
    const reservation = await reservePort()
    await closeServer(reservation.server)
    const env = baseEnv(stateHome, { WT_ARTIFACT_SERVER_PORT: String(reservation.port) })
    const preload = drainingResponsePreload(stateHome)
    const server = spawn(process.execPath, [SERVER, 'serve'], {
      env: { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS ?? ''} --require=${JSON.stringify(preload)}` }, stdio: 'ignore',
    })
    children.add(server)
    const state = await waitForState(stateHome, () => true, STATE_WAIT_MS, { track: false })
    const request = await holdDrainingResponse(state.port)
    const control = controlPlatformEnv(stateHome, env, platform)
    try {
      const result = await runCli([command, '--force'], control.env)
      if (platform !== 'linux') {
        expectIdentityRefusal(result, control, platform)
        expect((await health(state)).pid).toBe(state.pid)
        expect(pidAlive(state.pid)).toBe(true)
        expect(readState(stateHome)?.pid).toBe(state.pid)
        return
      }
      expect((await probeArtifactServer(state.port, 200)).kind).toBe('free')
      expect(pidAlive(state.pid), 'the old process must still be draining').toBe(true)
      expect(result.code, 'a closed listener is not process-exit evidence').toBe(1)
      expect(result.stdout).toBe('')
      expect(result.stderr).toBe(`artifact server: verified PID ${state.pid} did not stop\n`)
      expect(readState(stateHome)?.pid).toBe(state.pid)
      expect(spawnReceipts(control.spawns), 'a draining process must not get a replacement').toHaveLength(0)
    } finally {
      request.destroy()
      if (platform === 'linux') await waitFor(() => pidAlive(state.pid) ? null : true)
      else await stopChild(server)
    }
  }, CONTAINMENT_TEST_BUDGET_MS)
})

describe('health probe settles on a broken reply', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('settles as unknown as soon as the server dies after sending headers and part of the body', async () => {
    const cut: Handler = (_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': '200' })
      response.write('{"service":', () => response.socket?.destroy())
    }
    const { result } = await probeAgainst(cut, 2_000)
    expect(result).toEqual({ kind: 'unknown' })
    // No virtual time advanced: the broken-response event, not a timer, settled it.
  }, MONITORED_SERVER_TEST_BOUND_MS)

  it('settles as unknown within its timeout and closes the socket when the server trickles bytes without finishing', async () => {
    let bytes = 0
    let reply: ServerResponse
    const arrived = eventBarrier()
    const closed = eventBarrier()
    const trickle: Handler = (_request, response) => {
      reply = response
      response.writeHead(200, { 'content-type': 'application/json' })
      response.once('close', () => closed.resolve())
      response.write(' ', () => { bytes++; arrived.resolve() })
    }
    const settleWindow = async () => {
      await arrived.promise
      for (let chunk = 0; chunk < 2; chunk++) {
        await vi.advanceTimersByTimeAsync(50)
        await new Promise<void>((resolve) => reply.write(' ', () => { bytes++; resolve() }))
      }
      await vi.advanceTimersByTimeAsync(200)
      await closed.promise // Only the probe can close it before fixture cleanup.
    }
    const { result } = await probeAgainst(trickle, 300, settleWindow)
    expect(result).toEqual({ kind: 'unknown' })
    expect(bytes, 'the unfinished reply delivered all fixture chunks before the deadline').toBe(3)
  }, MONITORED_SERVER_TEST_BOUND_MS)
})

describe('health probe budget', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('honours the timeout as the whole budget: a complete slow reply reads within it, and unknown past it', async () => {
    for (const expire of [false, true]) {
      const arrived = eventBarrier()
      let reply: ServerResponse
      const slow: Handler = (_request, response) => {
        reply = response
        response.writeHead(200, { 'content-type': 'application/json' })
        response.write('{', () => arrived.resolve())
      }
      const drive = async () => {
        await arrived.promise
        await vi.advanceTimersByTimeAsync(120)
        await new Promise<void>((resolve) => reply.write('"service":"x"', () => resolve()))
        if (expire) await vi.advanceTimersByTimeAsync(80)
        else { await vi.advanceTimersByTimeAsync(120); reply.end('}') }
      }
      expect((await probeAgainst(slow, expire ? 200 : 1_000, drive)).result).toEqual({ kind: expire ? 'unknown' : 'foreign' })
    }
  }, MONITORED_SERVER_TEST_BOUND_MS)

  it('settles as unknown when a connected server never answers', async () => {
    const arrived = eventBarrier()
    const drive = async () => { await arrived.promise; await vi.advanceTimersByTimeAsync(300) }
    const { result } = await probeAgainst(() => arrived.resolve(), 300, drive)
    expect(result).toEqual({ kind: 'unknown' })
  }, MONITORED_SERVER_TEST_BOUND_MS)

  registerInvalidHealthPort.call(this)
})

function registerInvalidHealthPort() {
  it('rejects an invalid port at once and leaves no timer that throws or holds the process', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await expect(probeArtifactServer(-1, 5000, 'fixture-user')).rejects.toMatchObject({ code: 'ERR_SOCKET_BAD_PORT' })
      expect(vi.getTimerCount()).toBe(0)
      await vi.runAllTimersAsync()
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  }, CONTAINMENT_TEST_BUDGET_MS)
}

describe('test requests and health probes open fresh connections', () => {
  async function connectionsFor(send: (port: number) => Promise<unknown>) {
    let connections = 0
    const server = createServer((_request, response) => response.end('{}'))
    server.on('connection', () => { connections++ })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const { port } = server.address() as { port: number }
    try {
      await send(port)
      await send(port)
      return connections
    } finally {
      server.closeAllConnections()
      await closeServer(server)
    }
  }

  it('opens a fresh connection for every test request', async () => {
    expect(await connectionsFor((port) => rawRequest(port, '/')), 'a second request reused a pooled keep-alive socket').toBe(2)
  })

  it('opens a fresh connection for every health probe', async () => {
    expect(await connectionsFor((port) => probeArtifactServer(port, 2_000)), 'a second probe reused a pooled keep-alive socket').toBe(2)
  })
})

function latePublishedState(stateHome: string): Discovery {
  const server = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'pipe'] })
  children.add(server)
  if (!server.pid) throw new Error('stand-in server has no pid')
  writeFileSync(join(stateHome, 'server-processes.log'), `${server.pid}\n`)
  return {
    version: 'test', pid: server.pid, port: 48765, baseUrl: 'http://127.0.0.1:48765',
    remoteUrl: null, roots: [], startedAt: new Date().toISOString(),
  }
}

function publishState(stateHome: string, state: Discovery) {
  mkdirSync(serverStateDir(stateHome), { recursive: true })
  writeFileSync(statePath(stateHome), JSON.stringify(state))
}

function waitForMonitorLine(monitor: ChildProcess, line: string | RegExp): Promise<void> {
  const output = childOutput(monitor)
  let cleanup = () => {}
  const pending = new Promise<void>((resolve, reject) => {
    cleanup = () => {
      monitor.stdout?.removeListener('data', onData)
      monitor.removeListener('exit', onExit)
      monitor.removeListener('error', onError)
    }
    const onData = () => {
      if (typeof line === 'string' ? !output.stdout().includes(line) : !line.test(output.stdout())) return
      cleanup()
      resolve()
    }
    const onExit = () => {
      cleanup()
      reject(new Error(`monitor exited before writing ${JSON.stringify(String(line))}`))
    }
    const onError = (error: Error) => {
      cleanup()
      reject(error)
    }
    monitor.stdout?.on('data', onData)
    monitor.once('exit', onExit)
    monitor.once('error', onError)
    onData()
    if (monitor.exitCode !== null || monitor.signalCode !== null) onExit()
  })
  return withinContainment(pending, `monitor output ${String(line)}`).finally(cleanup)
}

function waitForMonitorExit(monitor: ChildProcess): Promise<void> {
  if (monitor.exitCode !== null || monitor.signalCode !== null) return Promise.resolve()
  return new Promise((resolve, reject) => {
    monitor.once('exit', () => {
      monitor.removeListener('error', reject)
      resolve()
    })
    monitor.once('error', reject)
  })
}

function darwinDetachedIdentity(command: string, start = 'Fri Nov 27 07:00:00 2026'): ProcessIdentity {
  const identity = inspectProcess(123, {
    platform: 'darwin', captureCwd: false,
    spawnSync: () => ({ status: 0, stdout: `123 ${start} 123 S ${command}\n` }),
  })
  if (!identity) throw new Error('Darwin ps fixture must produce a process identity')
  return identity
}

describe('detached server title identity', () => {
  it('matches a detached server captured by Darwin ps before its title change', () => {
    const captured = darwinDetachedIdentity(`${process.execPath} ${SERVER} serve`)
    const titled = darwinDetachedIdentity('wt-artifact-srv')
    expect(detachedIdentityMatches(captured, () => titled),
      'Darwin pre-title identity must authorize teardown after the server title changes').toBe(true)
  })

  it('preserves Darwin identity checks outside the exact server title transition', () => {
    const captured = darwinDetachedIdentity(`${process.execPath} ${SERVER} serve`)
    const titled = darwinDetachedIdentity('wt-artifact-srv')
    const cases: Array<[ProcessIdentity, ProcessIdentity | null]> = [
      [captured, darwinDetachedIdentity('wt-artifact-srv', 'Fri Nov 27 07:00:01 2026')],
      [captured, { ...titled, pid: 124 }],
      [captured, null],
      [captured, darwinDetachedIdentity('wt-artifact-srv extra')],
      [captured, darwinDetachedIdentity('unrelated-server')],
      [darwinDetachedIdentity(`${process.execPath} ${ENSURE} serve`), titled],
      [darwinDetachedIdentity(`${process.execPath} ${SERVER} stop`), titled],
      [darwinDetachedIdentity(`${process.execPath} ${SERVER} serve extra`), titled],
    ]
    for (const [before, after] of cases) expect(detachedIdentityMatches(before, () => after)).toBe(false)
  })
})

describe('detached server title identity', () => {
  const expected: ProcessIdentity = { pid: 123, argv: [process.execPath, SERVER, 'serve'], startTime: 10 }

  it('matches a detached server captured before its title change', () => {
    expect(detachedIdentityMatches(expected, () => ({ ...expected, argv: ['wt-artifact-srv'] }))).toBe(true)
  })

  it('refuses a recycled detached PID even after the server title change', () => {
    expect(detachedIdentityMatches(expected, () => ({ ...expected, argv: ['wt-artifact-srv'], startTime: 11 }))).toBe(false)
  })

  it('preserves identity checks outside the exact server title transition', () => {
    const titled = { ...expected, argv: ['wt-artifact-srv'] }
    const cases: Array<[ProcessIdentity, ProcessIdentity | null]> = [
      [expected, { ...titled, pid: 124 }],
      [expected, null],
      [expected, { ...titled, argv: ['unrelated-server'] }],
      [expected, { ...titled, argv: ['wt-artifact-srv', 'extra'] }],
      [{ ...expected, argv: [process.execPath, ENSURE, 'serve'] }, titled],
      [{ ...expected, argv: [process.execPath, SERVER, 'stop'] }, titled],
      [{ ...expected, argv: [...expected.argv, 'extra'] }, titled],
      [{ ...expected, image: { name: 'node', path: null } }, titled],
      [{ ...expected, cwd: '/expected-cwd' }, { ...titled, cwd: '/different-cwd' }],
    ]
    for (const [captured, actual] of cases) expect(detachedIdentityMatches(captured, () => actual)).toBe(false)
    expect(detachedIdentityMatches(titled, () => titled)).toBe(true)
    expect(detachedIdentityMatches(expected, () => expected)).toBe(true)
  })
})

describe('review test infrastructure', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('[B-01] retries awaited async predicates', async () => {
    let calls = 0
    const result = await waitFor(async () => ++calls === 3 ? 'ready' : null)
    expect(result).toBe('ready')
    expect(calls).toBe(3)
  })

  it('refuses to stop a recycled detached PID', () => {
    const expected: ProcessIdentity = { pid: 123, argv: ['node', SERVER, 'serve'], startTime: 10 }
    expect(detachedIdentityMatches(expected, () => ({ ...expected, startTime: 11 }))).toBe(false)
  })

  it('stops a monitor-spawned server the test never discovered before its directories are deleted', async () => {
    const { project } = projectWithRoots('undiscovered-server')
    const stateHome = temporaryDir('undiscovered-server-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    // A slow registration poll keeps the server alive long after its monitor exits, so only teardown
    // itself can have stopped it by the time the directories are removed.
    const monitor = spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_REGISTRATION_POLL_MS: '60000',
    }))
    const state = await waitForState(stateHome, () => true, MONITORED_SERVER_STARTUP_CAP_MS, { monitor, track: false })
    expect(pidAlive(state.pid)).toBe(true)

    await stopTestProcesses()

    expect(pidAlive(state.pid)).toBe(false)
  }, MONITORED_SERVER_TEST_BOUND_MS)

  it('rejects an undiscovered server wait when a live monitor reports NOT STARTED', async () => {
    const stateHome = temporaryDir('monitor-not-started')
    const monitor = spawn(process.execPath, ['-e', 'process.stdout.write("ARTIFACT SERVER NOT STARTED: no available port\\n"); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'pipe'] })
    children.add(monitor)
    await expect(waitForState(stateHome, () => true, MONITORED_SERVER_STARTUP_CAP_MS, { monitor, track: false }))
      .rejects.toThrow(/monitor reported ARTIFACT SERVER NOT STARTED: no available port.*last stdout=.*ARTIFACT SERVER NOT STARTED: no available port.*server-processes=\[\].*last state=null/)
    expect(monitor.exitCode).toBeNull()
  }, MONITORED_SERVER_TEST_BOUND_MS)
})

describe('review test infrastructure', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('rejects an undiscovered server wait when a silent monitor exits', async () => {
    const stateHome = temporaryDir('monitor-silent-exit')
    const monitor = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: ['ignore', 'pipe', 'pipe'], env: envWithoutNodeOptions() })
    children.add(monitor)
    await expect(waitForState(stateHome, () => true, MONITORED_SERVER_STARTUP_CAP_MS, { monitor, track: false }))
      .rejects.toThrow(/monitor exited code=0 signal=null; last stdout="<none>"; last stderr="<none>"; server-processes=\[\]; last state=null/)
  }, MONITORED_SERVER_TEST_BOUND_MS)

  it('accepts publication by a recorded live server after RETRY STOPPED', async () => {
    const stateHome = temporaryDir('retry-stopped-live-server')
    const state = latePublishedState(stateHome)
    const monitor = spawn(process.execPath, ['-e', 'process.stdout.write("ARTIFACT SERVER RETRY STOPPED: attempts exhausted\\n"); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'pipe'] })
    children.add(monitor)
    const waiting = expect(waitForState(stateHome, () => true, MONITORED_SERVER_STARTUP_CAP_MS, { monitor, track: false })).resolves.toEqual(state)
    await waitForMonitorLine(monitor, 'ARTIFACT SERVER RETRY STOPPED: attempts exhausted\n')
    publishState(stateHome, state)
    await waiting
  }, MONITORED_SERVER_TEST_BOUND_MS)

  it('rejects on the poll tick when the last recorded server dies after RETRY STOPPED', async () => {
    const stateHome = temporaryDir('retry-stopped-dead-server')
    const state = latePublishedState(stateHome)
    const monitor = spawn(process.execPath, ['-e', 'process.stdout.write("ARTIFACT SERVER RETRY STOPPED: attempts exhausted\\n"); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'pipe'] })
    children.add(monitor)
    const waiting = expect(waitForState(stateHome, () => true, MONITORED_SERVER_STARTUP_CAP_MS, { monitor, track: false }))
      .rejects.toThrow(/monitor reported ARTIFACT SERVER RETRY STOPPED: attempts exhausted;.*server-processes=.*dead/)
    await waitForMonitorLine(monitor, 'ARTIFACT SERVER RETRY STOPPED: attempts exhausted\n')
    const server = [...children].find((child) => child.pid === state.pid)
    if (!server) throw new Error('stand-in server was not tracked')
    await stopChild(server)
    await waiting
  }, MONITORED_SERVER_TEST_BOUND_MS)
})

describe('review test infrastructure', () => {
  it('accepts publication by a recorded live server after silent monitor exit', async () => {
    const stateHome = temporaryDir('exited-monitor-live-server')
    const state = latePublishedState(stateHome)
    const monitor = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: ['ignore', 'pipe', 'pipe'] })
    children.add(monitor)
    const waiting = expect(waitForState(stateHome, () => true, MONITORED_SERVER_STARTUP_CAP_MS, { monitor, track: false })).resolves.toEqual(state)
    await waitForMonitorExit(monitor)
    publishState(stateHome, state)
    await waiting
  }, MONITORED_SERVER_TEST_BOUND_MS)

  it('reports the complete reason from a split terminal line', async () => {
    const stateHome = temporaryDir('split-terminal-line')
    const monitor = spawn(process.execPath, ['-e', 'process.stdout.write("ARTIFACT SERVER NOT STARTED:"); setTimeout(() => process.stdout.write(" no available port\\n"), 150); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'pipe'] })
    children.add(monitor)
    await expect(waitForState(stateHome, () => true, MONITORED_SERVER_STARTUP_CAP_MS, { monitor, track: false }))
      .rejects.toThrow(/monitor reported ARTIFACT SERVER NOT STARTED: no available port;/)
  }, MONITORED_SERVER_TEST_BOUND_MS)

  it('uses taskkill to stop the verified Windows process tree', () => {
    const calls: unknown[][] = []
    killWindowsTree(123, ((...args: unknown[]) => {
      calls.push(args)
      return {} as ReturnType<typeof spawnSync>
    }) as typeof spawnSync)
    expect(calls).toEqual([[
      join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
      ['/PID', '123', '/T', '/F'],
      { timeout: HOOK_SPAWN_TIMEOUT_MS, windowsHide: true, stdio: 'ignore' },
    ]])
  })
})

describe('review test infrastructure', () => {
  it('classifies a Windows registration as gone only from conclusive absence evidence', () => {
    expect(registrationPidStatus(123, {
      platform: 'win32', signal: () => {}, inspect: () => null, processExists: () => false,
    })).toBe('gone')
    expect(registrationPidStatus(123, {
      platform: 'win32', signal: () => {}, inspect: () => null, processExists: () => null,
    })).toBe('unknown')
    expect(registrationPidStatus(123, {
      platform: 'win32', signal: () => { throw Object.assign(new Error('absent'), { code: 'ESRCH' }) },
      inspect: () => { throw new Error('must not query slower evidence after conclusive ESRCH') },
    })).toBe('gone')
    const identity = { pid: 123, argv: ['node', 'monitor'], startTime: 100 }
    expect(registrationPidStatus(123, {
      platform: 'win32', signal: () => {}, expectedIdentity: identity,
      inspect: () => ({ ...identity, startTime: 101 }), processExists: () => true,
    })).toBe('gone')
    expect(registrationPidStatus(123, {
      platform: 'win32', signal: () => {}, expectedIdentity: identity,
      inspect: () => identity, processExists: () => true,
    })).toBe('running')
    expect(registrationPidStatus(123, {
      platform: 'win32', signal: () => {}, expectedIdentity: identity,
      inspect: () => null, processExists: () => null,
    })).toBe('unknown')
    const approximateIdentity = { ...identity, startTimeApproximate: true, startTimeToleranceMs: 250 }
    expect(registrationPidStatus(123, {
      platform: 'win32', signal: () => {}, expectedIdentity: approximateIdentity,
      inspect: () => ({ ...identity, startTime: 200 }), processExists: () => true,
    })).toBe('running')
    expect(registrationPidStatus(123, {
      platform: 'win32', signal: () => {}, expectedIdentity: approximateIdentity,
      inspect: () => ({ ...identity, startTime: 500 }), processExists: () => true,
    })).toBe('gone')
  })
})

describe('review test infrastructure', () => {
  it('allows the shared Windows process-read precision for approximate registration starts', () => {
    const identity = { pid: 123, argv: ['node', 'monitor'], startTime: 100, startTimeApproximate: true }
    expect(registrationPidStatus(123, {
      platform: 'win32', signal: () => {}, expectedIdentity: identity,
      inspect: () => ({ ...identity, startTime: 1_600 }), processExists: () => true,
    })).toBe('running')
  })
})

async function artifactPage(source: string, file = 'document.md') {
  const root = temporaryDir('page-title-root')
  writeFileSync(join(root, file), source)
  return registerArtifactPage(root, file)
}

describe('artifact page titles', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it.each([1, 2, 3, 4, 5, 6])('uses the first ATX heading at level %i', async (level) => {
    const { title } = await artifactPage(`Intro\n${'#'.repeat(level)} First heading\n# Later heading`)
    expect(title).toBe('First heading')
  })

  it('strips inline Markdown and closing hashes, then trims the heading', async () => {
    const { title } = await artifactPage('##   **bold** *em* _other_ __strong__ `code` [text](https://example.com)   ###  ')
    expect(title).toBe('bold em other strong code text')
  })

  it.each([
    'Just prose', '#hashtag', '```md\n# Code heading\n```\nMore prose',
    '~~~~\n# Code heading\n~~~\n## Still code\n~~~~',
  ])('falls back to the basename without a heading: %s', async (source) => {
    const { title } = await artifactPage(source, 'fallback.md')
    expect(title).toBe('fallback.md')
  })

  it('skips fenced headings before selecting the first real heading', async () => {
    const { title } = await artifactPage('```\n# Code heading\n```\n   ### Real heading ###')
    expect(title).toBe('Real heading')
  })

  it('escapes HTML-special characters exactly once', async () => {
    const { title } = await artifactPage('# A & B <tag> "quoted" \'single\'')
    expect(title).toBe('A &amp; B &lt;tag&gt; &quot;quoted&quot; &#39;single&#39;')
  })

  it('caps the trimmed title at 120 code points without splitting a surrogate pair', async () => {
    const { title } = await artifactPage(`# \`   ${'a'.repeat(119)}🚀Z   \`   ###`)
    expect(title).toBe(`${'a'.repeat(119)}🚀`)
    expect([...title!]).toHaveLength(120)
  })

  it.each(['txt', 'log', 'json'])('uses the basename for a %s file', async (extension) => {
    expect((await artifactPage('plain text', `notes.${extension}`)).title).toBe(`notes.${extension}`)
  })
})

describe('artifact directory titles', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('puts the directory name before its path in a directory listing title', async () => {
    const { port } = await artifactPage('plain text')
    const response = await rawRequest(port, '/artifacts/', `localhost:${port}`)
    expect(response.status).toBe(200)
    expect(response.body).toContain('<title>artifacts/ — /artifacts/</title>')
    expect(response.body).toContain('<h1>Index of /artifacts/</h1>')
  })

  it('uses a slash as the root index title', async () => {
    const { port } = await artifactPage('plain text')
    const response = await rawRequest(port, '/', `localhost:${port}`)
    expect(response.status).toBe(200)
    expect(response.body).toContain('<title>/</title>')
  })

  it('distinguishes differently named directories including a nested directory', async () => {
    const { port, root } = await artifactPage('plain text')
    mkdirSync(join(root, 'a', 'b'), { recursive: true })
    const titles = []
    for (const directory of ['a', 'a/b']) {
      const response = await rawRequest(port, `/artifacts/${directory}/`, `localhost:${port}`)
      expect(response.status).toBe(200)
      titles.push(response.body.match(/<title>(.*?)<\/title>/)?.[1])
      expect(response.body).toContain(`<h1>Index of /artifacts/${directory}/</h1>`)
    }
    expect(titles).toEqual(['a/ — /artifacts/a/', 'b/ — /artifacts/a/b/'])
  })
})

function projectWithRoots(tag: string) {
  const project = temporaryDir(tag)
  const reports = join(project, '.claude', 'reports')
  const worktrees = join(project, '.claude', 'worktrees')
  mkdirSync(reports, { recursive: true })
  mkdirSync(worktrees, { recursive: true })
  return { project, reports, worktrees }
}

describe('owner decision 1: default enablement', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('[B-02] starts by default and only WT_ARTIFACT_SERVER=0 disables it', async () => {
    const { project } = projectWithRoots('default-on')
    const stateHome = temporaryDir('default-on-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)

    const monitor = spawnEnsure(project, baseEnv(stateHome, { WT_ARTIFACT_SERVER_PORT: String(port) }))
    const state = await waitForState(stateHome)
    expect(state.port).toBe(port)
    await waitFor(async () => (await health(state)).registeredSessions === 1 ? true : null)
    await stopChild(monitor)

    const offState = temporaryDir('explicit-off-state')
    const off = spawnSync(process.execPath, [ENSURE], {
      cwd: project,
      encoding: 'utf8',
      env: baseEnv(offState, { WT_ARTIFACT_SERVER: '0', WT_ARTIFACT_SERVER_PORT: String(port) }),
    })
    expect(off.status).toBe(0)
    expect(readState(offState)).toBeNull()
    const monitors = JSON.parse(readFileSync(MONITORS, 'utf8')) as Array<{ name: string, description: string }>
    expect(monitors.find((entry) => entry.name === 'artifact-server')?.description).not.toMatch(/opt-in/i)
  })
})

describe('owner decision 2: discovery and one instance', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  registerDiscovery1.call(this)
  registerDiscovery2.call(this)
  registerDiscovery3.call(this)
  registerDiscovery4.call(this)
  registerDiscovery5.call(this)
  registerDiscovery6.call(this)
  registerDiscovery7.call(this)
  registerDiscovery8.call(this)
  registerDiscovery9.call(this)
  registerDiscovery10.call(this)
  registerDiscovery11.call(this)
  registerDiscovery12.call(this)
  registerDiscovery13.call(this)
  registerDiscovery14.call(this)
  registerDiscovery15.call(this)
  registerDiscovery16.call(this)
  registerDiscovery17.call(this)
  registerDiscovery18.call(this)
  registerDiscovery19.call(this)
  registerDiscovery20.call(this)
  registerDiscovery21.call(this)
  registerDiscovery22.call(this)
  registerDiscovery23.call(this)
  registerDiscovery24.call(this)
  registerDiscovery25.call(this)
  registerDiscovery26.call(this)
  registerDiscovery27.call(this)
  registerDiscovery28.call(this)
})

function registerDiscovery1() {
  it('[A-02] derives a stable per-user port outside Atrium range', () => {
    const username = userInfo().username
    expect(deriveArtifactPort(username)).toBe(deriveArtifactPort(username))
    expect(deriveArtifactPort(username)).toBeGreaterThanOrEqual(48_000)
    expect(deriveArtifactPort(username)).toBeLessThan(49_000)
    expect(deriveArtifactPort(`${username}-other`)).not.toBe(deriveArtifactPort(username))
  })

}

function registerDiscovery2() {
  it('[E-01] lets two concurrent monitors attach to one server', async () => {
    const { project } = projectWithRoots('race')
    const stateHome = temporaryDir('race-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const env = baseEnv(stateHome, { WT_ARTIFACT_SERVER_PORT: String(port) })
    spawnEnsure(project, env)
    spawnEnsure(project, env)
    const state = await waitForState(stateHome)
    await waitFor(async () => (await health(state)).registeredSessions === 2 ? true : null)
    expect((await health(state)).pid).toBe(state.pid)
    expect((await health(state)).version).toBe(state.version)
    expect((await health(state)).uid).toBe(typeof process.getuid === 'function' ? process.getuid() : userInfo().username)
    if (process.platform !== 'win32') expect(statSync(statePath(stateHome)).mode & 0o777).toBe(0o600)
  })

}

function registerDiscovery3() {
  it.skipIf(process.platform === 'win32')('runs the shared server from its state directory, never the starting session project [requires a readable process cwd]', async () => {
    const { project } = projectWithRoots('server-cwd')
    const stateHome = temporaryDir('server-cwd-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    spawnEnsure(project, baseEnv(stateHome, { WT_ARTIFACT_SERVER_PORT: String(port) }))
    const state = await waitForState(stateHome)

    const server = inspectProcess(state.pid, { captureCwd: true, spawnSync: spawnSync.bind(null) }) as ProcessIdentity | null
    expect(server?.cwd).toBe(realpathSync(serverStateDir(stateHome)))
  })

}

function registerDiscovery4() {
  it('starts exactly one server when concurrent monitors ensure an empty state', async () => {
    const { project } = projectWithRoots('startup-claim-race')
    const stateHome = temporaryDir('startup-claim-race-state')
    const spawnLog = join(temporaryDir('startup-claim-race-log'), 'spawns.log')
    const contentionLog = join(temporaryDir('startup-claim-contention-log'), 'contention.log')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const env = baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_SPAWN_LOG: spawnLog,
      WT_ARTIFACT_SERVER_TEST_CONTENTION_LOG: contentionLog,
      WT_ARTIFACT_SERVER_TEST_CLAIM_HOLD_MS: '150',
    })

    for (let index = 0; index < 6; index += 1) spawnEnsure(project, env)

    const state = await waitForState(stateHome)
    // Six PowerShell-backed process identity checks can exceed the Linux-sized bound on Windows CI.
    await waitFor(async () => (await health(state)).registeredSessions === 6 ? true : null, MONITORED_SERVER_STARTUP_CAP_MS)
    expect(spawnReceipts(spawnLog)).toHaveLength(1)
    expect(spawnReceipts(contentionLog).length).toBeGreaterThan(0)
  }, SIX_MONITOR_TEST_BUDGET_MS)

}

function registerDiscovery5() {
  it('retains its registration when an occupied candidate is temporarily unresponsive', async () => {
    const { project } = projectWithRoots('unresponsive-candidate')
    const stateHome = temporaryDir('unresponsive-candidate-state')
    const occupied = createServer(() => {})
    await new Promise<void>((resolve, reject) => {
      occupied.once('error', reject)
      occupied.listen(0, '127.0.0.1', resolve)
    })
    const address = occupied.address()
    if (!address || typeof address === 'string') throw new Error('listener has no TCP port')
    try {
      const monitor = spawnEnsure(project, baseEnv(stateHome, { WT_ARTIFACT_SERVER_PORT: String(address.port) }))
      await waitForMonitorLine(monitor, 'ARTIFACT SERVER STARTUP PENDING')
      expect(monitor.exitCode).toBeNull()
      expect(readdirSync(registrationsPath(stateHome))).toHaveLength(1)
    } finally {
      await closeServer(occupied)
    }
  }, MONITORED_SERVER_TEST_BOUND_MS)

}

function registerDiscovery6() {
  it('ignores all test controls unless master test mode is enabled', async () => {
    const { project } = projectWithRoots('test-mode-gate')
    const stateHome = temporaryDir('test-mode-gate-state')
    const testLog = join(temporaryDir('test-mode-gate-log'), 'spawns.log')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_MODE: '0',
      WT_ARTIFACT_SERVER_TEST_SPAWN_LOG: testLog, WT_ARTIFACT_SERVER_TEST_CLAIM_HOLD_MS: String(HOOK_SPAWN_TIMEOUT_MS),
      WT_ARTIFACT_SERVER_TEST_PORT_ATTEMPTS: '1', WT_ARTIFACT_SERVER_TEST_HOLDER_BOUND_MS: '1',
      WT_ARTIFACT_SERVER_TEST_RETRY_ATTEMPTS: '1', WT_ARTIFACT_SERVER_TEST_RETRY_WINDOW_MS: '1',
      WT_ARTIFACT_SERVER_TEST_RETRY_OVERALL_CAP_MS: '1',
      WT_ARTIFACT_SERVER_TEST_READINESS_MS: '1',
    }))

    await waitForState(stateHome)
    expect(spawnReceipts(testLog)).toEqual([])
  })

}

function registerDiscovery7() {
  it('names every active test control in one startup banner', () => {
    const { project } = projectWithRoots('test-mode-banner')
    const stateHome = temporaryDir('test-mode-banner-state')
    const result = spawnSync(process.execPath, [ENSURE], {
      cwd: project,
      encoding: 'utf8',
      env: baseEnv(stateHome, {
        WT_ARTIFACT_SERVER: '0',
        WT_ARTIFACT_SERVER_TEST_CLAIM_STALE_MS: '60000',
      }),
    })

    expect(result.status).toBe(0)
    expect(result.stderr).toContain('ARTIFACT SERVER TEST MODE')
    expect(result.stderr).toContain('WT_ARTIFACT_SERVER_TEST_MODE=1')
    expect(result.stderr).toContain('WT_ARTIFACT_SERVER_TEST_CLAIM_STALE_MS=60000')
  })

}

function registerDiscovery8() {
  it('ignores hostile retry and readiness controls when test mode is disabled', async () => {
    const { project } = projectWithRoots('retry-test-mode-gate')
    const stateHome = temporaryDir('retry-test-mode-gate-state')
    const preloadDir = temporaryDir('retry-test-mode-gate-preload')
    const preload = join(preloadDir, 'freeze-server.cjs')
    const frozenLog = join(preloadDir, 'frozen.log')
    writeFileSync(preload, `if (process.argv[1]?.endsWith('wt-artifact-server.mjs') && process.argv[2] === 'serve') { require('node:fs').appendFileSync(${JSON.stringify(frozenLog)}, JSON.stringify({ pid: process.pid, argv: process.argv }) + '\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${HOOK_SPAWN_TIMEOUT_MS}) }\n`)
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const monitor = spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_MODE: '0',
      WT_ARTIFACT_SERVER_TEST_RETRY_ATTEMPTS: '1', WT_ARTIFACT_SERVER_TEST_RETRY_WINDOW_MS: '1',
      WT_ARTIFACT_SERVER_TEST_RETRY_OVERALL_CAP_MS: '1',
      WT_ARTIFACT_SERVER_TEST_READINESS_MS: '1', NODE_OPTIONS: `--require=${preload}`,
    }))
    const output = childOutput(monitor)

    await waitForMonitorLine(monitor, /did not become ready/i)
    expect(output.stdout()).toContain('spawned server did not become ready within 5000 ms; registration retained.')
    expect(output.stderr()).not.toContain('ARTIFACT SERVER TEST MODE')
    expect(output.stdout()).not.toMatch(/overall cap reached.*cap 1 ms/i)
    const receipts = await waitFor(() => {
      const values = jsonReceipts<{ pid: number, argv: string[] }>(frozenLog)
      return values.length >= 3 ? values : null
    }, PRODUCTION_RETRY_SPAWNS_BOUND_MS)
    for (const receipt of receipts) {
      expect(receipt.argv).toEqual([process.execPath, SERVER, 'serve'])
      trackDetached(receipt.pid)
    }
    expect(output.stdout()).toMatch(/retry attempt 2\/3/i)
    expect(monitor.exitCode).toBeNull()
    expect(readdirSync(registrationsPath(stateHome))).toHaveLength(1)
  }, MONITORED_SERVER_TEST_BOUND_MS)

}

function registerDiscovery9() {
  it('recovers an aged empty claim left by an interrupted holder', async () => {
    const { project } = projectWithRoots('empty-startup-claim')
    const stateHome = temporaryDir('empty-startup-claim-state')
    const spawnLog = join(temporaryDir('empty-startup-claim-log'), 'spawns.log')
    const claimPath = startupClaimPath(stateHome)
    mkdirSync(claimPath, { recursive: true, mode: 0o700 })
    const staleTime = new Date(Date.now() - 16_000)
    utimesSync(claimPath, staleTime, staleTime)
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)

    spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_SPAWN_LOG: spawnLog,
    }))
    const state = await waitForState(stateHome)
    expect(state.port).toBe(port)
    expect(spawnReceipts(spawnLog)).toHaveLength(1)
  })

}

function registerDiscovery10() {
  it.skipIf(process.platform === 'win32')('does not evict a live holder paused beyond the old three-second bound', async () => {
    const { project } = projectWithRoots('paused-startup-claim')
    const stateHome = temporaryDir('paused-startup-claim-state')
    const spawnLog = join(temporaryDir('paused-startup-claim-spawns'), 'spawns.log')
    const acquisitionLog = join(temporaryDir('paused-startup-claim-acquisitions'), 'acquisitions.log')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const common = {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_SPAWN_LOG: spawnLog,
      WT_ARTIFACT_SERVER_TEST_ACQUISITION_LOG: acquisitionLog,
      WT_ARTIFACT_SERVER_TEST_CLAIM_STALE_MS: '60000',
    }
    const holder = spawnEnsure(project, baseEnv(stateHome, {
      ...common, WT_ARTIFACT_SERVER_TEST_CLAIM_HOLD_MS: String(PAUSED_CLAIM_HOLD_MS),
    }))
    if (!holder.pid) throw new Error('startup claim holder has no pid')
    await waitFor(() => spawnReceipts(acquisitionLog).length === 1 ? true : null)
    process.kill(holder.pid, 'SIGSTOP')
    try {
      await new Promise((resolve) => setTimeout(resolve, OLD_CLAIM_STALE_BOUND_MS + CLAIM_OBSERVATION_MARGIN_MS))
      spawnEnsure(project, baseEnv(stateHome, common))
      await new Promise((resolve) => setTimeout(resolve, CONTENDER_OBSERVATION_MS))
      expect(spawnReceipts(acquisitionLog)).toHaveLength(1)
    } finally {
      if (pidAlive(holder.pid)) process.kill(holder.pid, 'SIGCONT')
    }

    await waitFor(async () => {
      const state = readState(stateHome)
      if (!state) return null
      try { return (await health(state)).registeredSessions === 2 ? true : null } catch { return null }
    }, PAUSED_HOLDER_COMPLETION_BOUND_MS)
    expect(spawnReceipts(acquisitionLog)).toHaveLength(1)
    expect(spawnReceipts(spawnLog)).toHaveLength(1)
  }, PAUSED_HOLDER_TEST_BOUND_MS)

}

function registerDiscovery11() {
  it('keeps a live, heartbeating claim whose creation is over 30 seconds old', async () => {
    const { project } = projectWithRoots('long-startup-claim')
    const stateHome = temporaryDir('long-startup-claim-state')
    const spawnLog = join(temporaryDir('long-startup-claim-spawns'), 'spawns.log')
    const acquisitionLog = join(temporaryDir('long-startup-claim-acquisitions'), 'acquisitions.log')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const env = baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_SPAWN_LOG: spawnLog,
      WT_ARTIFACT_SERVER_TEST_ACQUISITION_LOG: acquisitionLog,
      WT_ARTIFACT_SERVER_TEST_CLAIM_HOLD_MS: '31000',
    })
    const holder = spawnEnsure(project, env)
    if (!holder.pid) throw new Error('startup claim holder has no pid')
    await waitFor(() => spawnReceipts(acquisitionLog).length === 1 ? true : null)
    spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_SPAWN_LOG: spawnLog,
      WT_ARTIFACT_SERVER_TEST_ACQUISITION_LOG: acquisitionLog,
      WT_ARTIFACT_SERVER_TEST_HOLDER_BOUND_MS: '40000',
    }))

    await new Promise((resolve) => setTimeout(resolve, 4_000))
    expect(spawnReceipts(acquisitionLog)).toHaveLength(1)
    const state = await waitForState(stateHome, () => true, PAUSED_HOLDER_COMPLETION_BOUND_MS)
    await waitFor(async () => (await health(state)).registeredSessions === 2 ? true : null, HOOK_SPAWN_TIMEOUT_MS)
    expect(spawnReceipts(acquisitionLog)).toHaveLength(1)
    expect(spawnReceipts(spawnLog)).toHaveLength(1)
    // Windows worst 33677 ms on cross-os runs 36967768077/36971793287/36974201587; budget about 2.5x (was 45000 ms).
  }, HEARTBEATING_CLAIM_TEST_BUDGET_MS)

}

function registerDiscovery12() {
  it('releases only its token file and cannot delete a replacement claim', async () => {
    const { project } = projectWithRoots('owned-startup-claim')
    const stateHome = temporaryDir('owned-startup-claim-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const holder = spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_CLAIM_HOLD_MS: '5000',
    }))
    if (!holder.pid) throw new Error('startup claim holder has no pid')
    const claimPath = startupClaimPath(stateHome)
    const ownerFile = await waitForPublishedClaimOwner(stateHome)
    rmSync(join(claimPath, ownerFile), { force: true })
    rmdirSync(claimPath)
    mkdirSync(claimPath, { mode: 0o700 })
    writeFileSync(join(claimPath, 'replacement.json'), '{}', { mode: 0o600 })

    await stopChild(holder)
    expect(readdirSync(claimPath)).toEqual(['replacement.json'])
  })

}

function registerDiscovery13() {
  it('reports a contention timeout and preserves its registration while the holder starts', async () => {
    const { project } = projectWithRoots('startup-contention-timeout')
    const stateHome = temporaryDir('startup-contention-timeout-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const holder = spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_CLAIM_HOLD_MS: '5000',
    }))
    await waitForPublishedClaimOwner(stateHome)
    const contender = spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_HOLDER_BOUND_MS: '400',
    }))
    const output = childOutput(contender)
    await waitForMonitorLine(contender, /startup claim holder did not finish/i)

    expect(output.stdout()).not.toMatch(/no available port/i)
    expect(contender.exitCode).toBeNull()
    expect(readdirSync(registrationsPath(stateHome))).toHaveLength(2)
    await stopChild(holder)
  }, MONITORED_SERVER_TEST_BOUND_MS)

}

function registerDiscovery14() {
  it('retries discovery after a contending holder dies and becomes served', async () => {
    const { project } = projectWithRoots('startup-retry-after-dead-holder')
    const stateHome = temporaryDir('startup-retry-after-dead-holder-state')
    const spawnLog = join(temporaryDir('startup-retry-after-dead-holder-spawns'), 'spawns.log')
    const acquisitionLog = join(temporaryDir('startup-retry-after-dead-holder-acquisitions'), 'acquisitions.log')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const common = {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_SPAWN_LOG: spawnLog,
      WT_ARTIFACT_SERVER_TEST_ACQUISITION_LOG: acquisitionLog,
    }
    const holder = spawnEnsure(project, baseEnv(stateHome, {
      ...common, WT_ARTIFACT_SERVER_TEST_CLAIM_HOLD_MS: String(HOOK_SPAWN_TIMEOUT_MS),
    }))
    if (!holder.pid) throw new Error('startup claim holder has no pid')
    expect(holder.spawnargs).toEqual([process.execPath, ENSURE])
    await waitFor(() => spawnReceipts(acquisitionLog).length === 1 ? true : null)
    const contender = spawnEnsure(project, baseEnv(stateHome, {
      ...common, WT_ARTIFACT_SERVER_TEST_HOLDER_BOUND_MS: '300',
      WT_ARTIFACT_SERVER_TEST_RETRY_WINDOW_MS: '10000',
    }))
    if (!contender.pid) throw new Error('startup contender has no pid')
    const output = childOutput(contender)
    await waitForMonitorLine(contender, /startup claim holder did not finish/i)

    await stopChild(holder, 'SIGKILL')
    children.delete(holder)
    const state = await waitForState(stateHome, () => true, HOOK_SPAWN_TIMEOUT_MS)
    expect((await health(state)).service).toBe('workflow-toolbox-artifact-server')
    expect(spawnReceipts(spawnLog)).toEqual([`${contender.pid} ${port}`])
    expect(output.stdout()).toMatch(/retry attempt 1\/3/i)
    await waitFor(() => /attached.*startup retry/i.test(output.stdout()) ? true : null)
  }, MONITORED_SERVER_TEST_BOUND_MS)

}

function registerDiscovery15() {
  it('defers retry to a live startup holder instead of racing it', async () => {
    const { project } = projectWithRoots('startup-retry-live-holder')
    const stateHome = temporaryDir('startup-retry-live-holder-state')
    const spawnLog = join(temporaryDir('startup-retry-live-holder-spawns'), 'spawns.log')
    const acquisitionLog = join(temporaryDir('startup-retry-live-holder-acquisitions'), 'acquisitions.log')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const common = {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_SPAWN_LOG: spawnLog,
      WT_ARTIFACT_SERVER_TEST_ACQUISITION_LOG: acquisitionLog,
    }
    const holder = spawnEnsure(project, baseEnv(stateHome, {
      ...common, WT_ARTIFACT_SERVER_TEST_CLAIM_HOLD_MS: '7000',
    }))
    if (!holder.pid) throw new Error('startup claim holder has no pid')
    await waitFor(() => spawnReceipts(acquisitionLog).length === 1 ? true : null)
    const contender = spawnEnsure(project, baseEnv(stateHome, {
      ...common, WT_ARTIFACT_SERVER_TEST_HOLDER_BOUND_MS: '300',
      WT_ARTIFACT_SERVER_TEST_RETRY_WINDOW_MS: '12000',
    }))
    childOutput(contender)
    await waitForMonitorLine(contender, /retry deferred.*live startup claim holder/i)

    await waitForState(stateHome, () => true, HOOK_SPAWN_TIMEOUT_MS)
    await waitForMonitorLine(contender, /attached.*startup retry/i)
    // Attachment is a later positive witness: throughout deferral and discovery,
    // only the holder acquired the claim and spawned, regardless of host speed.
    expect(spawnReceipts(spawnLog)).toEqual([`${holder.pid} ${port}`])
    expect(spawnReceipts(acquisitionLog)).toHaveLength(1)
  }, MONITORED_SERVER_TEST_BOUND_MS)

}

function registerDiscovery16() {
  it('stops retrying at the attempt budget while retaining registration', async () => {
    const { project } = projectWithRoots('startup-retry-attempt-bound')
    const stateHome = temporaryDir('startup-retry-attempt-bound-state')
    const preloadDir = temporaryDir('startup-retry-attempt-bound-preload')
    const preload = join(preloadDir, 'freeze-server.cjs')
    const frozenLog = join(preloadDir, 'frozen.log')
    const spawnLog = join(preloadDir, 'spawns.log')
    writeFileSync(preload, `if (process.argv[1]?.endsWith('wt-artifact-server.mjs') && process.argv[2] === 'serve') { require('node:fs').appendFileSync(${JSON.stringify(frozenLog)}, JSON.stringify({ pid: process.pid, argv: process.argv }) + '\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${HOOK_SPAWN_TIMEOUT_MS}) }\n`)
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const monitor = spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_SPAWN_LOG: spawnLog,
      WT_ARTIFACT_SERVER_TEST_READINESS_MS: '100', WT_ARTIFACT_SERVER_TEST_RETRY_WINDOW_MS: '600000',
      NODE_OPTIONS: `--require=${preload}`,
    }))
    if (!monitor.pid) throw new Error('startup monitor has no pid')
    const output = childOutput(monitor)

    await waitFor(() => /retry stopped.*3\/3 attempts/i.test(output.stdout()) ? true : null, HOOK_SPAWN_TIMEOUT_MS)
    const receipts = jsonReceipts<{ pid: number, argv: string[] }>(frozenLog)
    expect(receipts).toHaveLength(4)
    for (const receipt of receipts) {
      expect(receipt.argv).toEqual([process.execPath, SERVER, 'serve'])
      trackDetached(receipt.pid)
    }
    expect(spawnReceipts(spawnLog)).toEqual(Array(4).fill(`${monitor.pid} ${port}`))
    expect(output.stdout().match(/retry attempt [123]\/3/gi)).toHaveLength(3)
    await new Promise((resolve) => setTimeout(resolve, 6_500))
    expect(spawnReceipts(spawnLog)).toHaveLength(4)
    expect(output.stdout().match(/retry stopped/gi)).toHaveLength(1)
    expect(monitor.exitCode).toBeNull()
    expect(readdirSync(registrationsPath(stateHome))).toHaveLength(1)
    // Windows worst 14940 ms on cross-os runs 36967768077/36971793287/36974201587; budget about 2.5x (was 22000 ms).
  }, 38_000)

}

function registerDiscovery17() {
  it('preserves the retry window while deferring, then serves after the holder dies', async () => {
    const { project } = projectWithRoots('startup-retry-window-bound')
    const stateHome = temporaryDir('startup-retry-window-bound-state')
    const spawnLog = join(temporaryDir('startup-retry-window-bound-spawns'), 'spawns.log')
    const acquisitionLog = join(temporaryDir('startup-retry-window-bound-acquisitions'), 'acquisitions.log')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const common = {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_SPAWN_LOG: spawnLog,
      WT_ARTIFACT_SERVER_TEST_ACQUISITION_LOG: acquisitionLog,
    }
    const holder = spawnEnsure(project, baseEnv(stateHome, {
      ...common, WT_ARTIFACT_SERVER_TEST_CLAIM_HOLD_MS: String(HOOK_SPAWN_TIMEOUT_MS),
    }))
    if (!holder.pid) throw new Error('startup claim holder has no pid')
    await waitFor(() => spawnReceipts(acquisitionLog).length === 1 ? true : null)
    const contender = spawnEnsure(project, baseEnv(stateHome, {
      ...common, WT_ARTIFACT_SERVER_TEST_HOLDER_BOUND_MS: '300',
      WT_ARTIFACT_SERVER_TEST_RETRY_WINDOW_MS: '3000',
    }))
    const output = childOutput(contender)

    await waitForMonitorLine(contender, /retry deferred/i)
    await new Promise((resolve) => setTimeout(resolve, 3_500))
    await stopChild(holder, 'SIGKILL')
    children.delete(holder)

    const state = await waitForState(stateHome, () => true, HOOK_SPAWN_TIMEOUT_MS)
    expect(spawnReceipts(spawnLog)).toEqual([`${contender.pid} ${port}`])
    expect(output.stdout()).toMatch(/retry attempt 1\/3/i)
    await waitFor(() => /attached.*startup retry/i.test(output.stdout()) ? true : null)
    expect(contender.exitCode).toBeNull()
    expect((await health(state)).registeredSessions).toBe(1)
  }, MONITORED_SERVER_TEST_BOUND_MS)

}

function registerDiscovery18() {
  it('ends live-holder deferral at the absolute overall cap', async () => {
    const { project } = projectWithRoots('startup-retry-overall-cap')
    const stateHome = temporaryDir('startup-retry-overall-cap-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const holder = spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_CLAIM_HOLD_MS: String(HOOK_SPAWN_TIMEOUT_MS),
    }))
    await waitForPublishedClaimOwner(stateHome)
    const contender = spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_HOLDER_BOUND_MS: '300',
      WT_ARTIFACT_SERVER_TEST_RETRY_WINDOW_MS: '1000', WT_ARTIFACT_SERVER_TEST_RETRY_OVERALL_CAP_MS: '3000',
    }))
    const output = childOutput(contender)

    await waitForMonitorLine(contender, /overall cap reached after 0\/3 attempts and \d+ ms total wait \(cap 3000 ms\)/i)
    expect(output.stdout()).not.toMatch(/retry attempt/i)
    expect(contender.exitCode).toBeNull()
    await stopChild(holder)
  }, MONITORED_SERVER_TEST_BOUND_MS)

}

function registerDiscovery19() {
  it('attaches to a slow healthy server during retry pre-scan without journalling an attempt', async () => {
    const { project } = projectWithRoots('startup-retry-slow-health')
    const stateHome = temporaryDir('startup-retry-slow-health-state')
    const preloadDir = temporaryDir('startup-retry-slow-health-preload')
    const preload = join(preloadDir, 'freeze-server.cjs')
    const frozenLog = join(preloadDir, 'frozen.log')
    writeFileSync(preload, `if (process.argv[1]?.endsWith('wt-artifact-server.mjs') && process.argv[2] === 'serve') { require('node:fs').appendFileSync(${JSON.stringify(frozenLog)}, JSON.stringify({ pid: process.pid }) + '\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${HOOK_SPAWN_TIMEOUT_MS}) }\n`)
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const monitor = spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_READINESS_MS: '100',
      WT_ARTIFACT_SERVER_TEST_RETRY_WINDOW_MS: '10000', NODE_OPTIONS: `--require=${preload}`,
    }))
    const output = childOutput(monitor)
    await waitForMonitorLine(monitor, /did not become ready/i)
    const [frozen] = await waitFor(() => {
      const receipts = jsonReceipts<{ pid: number }>(frozenLog)
      return receipts.length === 1 ? receipts : null
    })
    if (!frozen) throw new Error('frozen artifact server receipt is missing')
    trackDetached(frozen.pid)

    const slowHealthy = slowHealthyServer()
    await new Promise<void>((resolve, reject) => {
      slowHealthy.once('error', reject)
      slowHealthy.listen(port, '127.0.0.1', resolve)
    })
    try {
      await waitForMonitorLine(monitor, /attached.*startup retry/i)
      expect(output.stdout()).not.toMatch(/retry attempt/i)
    } finally {
      await closeServer(slowHealthy)
    }
  }, MONITORED_SERVER_TEST_BOUND_MS)

}

function registerDiscovery20() {
  it('journals retry spawn failures and remains bounded and registered', async () => {
    const { project } = projectWithRoots('startup-retry-error')
    const stateHome = temporaryDir('startup-retry-error-state')
    const preloadDir = temporaryDir('startup-retry-error-preload')
    const marker = join(preloadDir, 'fail-spawn')
    const preload = join(preloadDir, 'fail-spawn.cjs')
    writeFileSync(preload, `const cp = require('node:child_process'); const original = cp.spawn; cp.spawn = function(command, args, options) { if (args?.[0]?.endsWith('wt-artifact-server.mjs') && args?.[1] === 'serve' && require('node:fs').existsSync(${JSON.stringify(marker)})) { const child = new (require('node:events').EventEmitter)(); process.nextTick(() => child.emit('error', new Error('forced retry spawn failure'))); return child } return original.call(this, command, args, options) }\n`)
    const acquisitionLog = join(preloadDir, 'acquisitions.log')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const common = {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_ACQUISITION_LOG: acquisitionLog,
      NODE_OPTIONS: `--require=${preload}`,
    }
    const holder = spawnEnsure(project, baseEnv(stateHome, {
      ...common, WT_ARTIFACT_SERVER_TEST_CLAIM_HOLD_MS: String(HOOK_SPAWN_TIMEOUT_MS),
    }))
    if (!holder.pid) throw new Error('startup claim holder has no pid')
    await waitFor(() => spawnReceipts(acquisitionLog).length === 1 ? true : null)
    const contender = spawnEnsure(project, baseEnv(stateHome, {
      ...common, WT_ARTIFACT_SERVER_TEST_HOLDER_BOUND_MS: '300',
      WT_ARTIFACT_SERVER_TEST_RETRY_ATTEMPTS: '2', WT_ARTIFACT_SERVER_TEST_RETRY_WINDOW_MS: String(HOOK_SPAWN_TIMEOUT_MS),
    }))
    const output = childOutput(contender)
    await waitForMonitorLine(contender, /startup claim holder did not finish/i)
    writeFileSync(marker, 'fail')
    await stopChild(holder, 'SIGKILL')
    children.delete(holder)

    await waitForMonitorLine(contender, /retry stopped.*2\/2 attempts/i)
    expect(output.stdout().match(/retry error.*forced retry spawn failure/gi)).toHaveLength(2)
    await new Promise((resolve) => setTimeout(resolve, 4_500))
    expect(output.stdout().match(/retry attempt/gi)).toHaveLength(2)
    expect(output.stdout().match(/retry stopped/gi)).toHaveLength(1)
    expect(contender.exitCode).toBeNull()
    const registeredPids = registeredSessionPids(stateHome)
    expect(registeredPids).toContain(contender.pid)
    // Windows worst 11458 ms on cross-os runs 36967768077/36971793287/36974201587; budget about 2.5x (was 18000 ms).
  }, MONITORED_SERVER_TEST_BOUND_MS)

}

function slowHealthyServer() {
  return createServer((_request, response) => {
    setTimeout(() => {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ service: 'workflow-toolbox-artifact-server', uid: typeof process.getuid === 'function' ? process.getuid() : userInfo().username }))
    }, 500)
  })
}

function registeredSessionPids(stateHome: string) {
  return readdirSync(registrationsPath(stateHome)).map((file) => {
    return (JSON.parse(readFileSync(join(registrationsPath(stateHome), file), 'utf8')) as { pid: number }).pid
  })
}

function registerDiscovery21() {
  it('reports a lost claim and preserves its registration and keepalive', async () => {
    const { project } = projectWithRoots('startup-claim-lost')
    const stateHome = temporaryDir('startup-claim-lost-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const holder = spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_CLAIM_HOLD_MS: '500',
    }))
    const output = childOutput(holder)
    const claimPath = startupClaimPath(stateHome)
    const ownerFile = await waitForPublishedClaimOwner(stateHome)
    rmSync(join(claimPath, ownerFile), { force: true })
    rmdirSync(claimPath)
    mkdirSync(claimPath, { mode: 0o700 })
    writeFileSync(join(claimPath, 'replacement.json'), '{}', { mode: 0o600 })

    await waitFor(() => /startup claim was lost/i.test(output.stdout()) ? true : null)
    expect(output.stdout()).not.toMatch(/no available port/i)
    expect(holder.exitCode).toBeNull()
    expect(readdirSync(registrationsPath(stateHome))).toHaveLength(1)
  })

}

function registerDiscovery22() {
  it('reports shutdown without claiming port exhaustion', async () => {
    const { project } = projectWithRoots('startup-shutdown')
    const stateHome = temporaryDir('startup-shutdown-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const shutdownFile = join(temporaryDir('startup-shutdown-request'), 'shutdown')
    const holder = spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_CLAIM_HOLD_MS: String(HOOK_SPAWN_TIMEOUT_MS),
      ...(process.platform === 'win32' ? { WT_ARTIFACT_SERVER_TEST_SHUTDOWN_FILE: shutdownFile } : {}),
    }))
    const output = childOutput(holder)
    await waitForPublishedClaimOwner(stateHome)
    if (process.platform === 'win32') writeFileSync(shutdownFile, 'shutdown\n')
    else holder.kill('SIGTERM')
    await waitFor(() => /startup stopped during shutdown/i.test(output.stdout()) ? true : null)
    expect(output.stdout()).not.toMatch(/no available port/i)
    await new Promise<void>((resolve) => {
      if (holder.exitCode !== null || holder.signalCode !== null) resolve()
      else holder.once('close', () => resolve())
    })
    children.delete(holder)
    expect(holder.exitCode).toBe(0)
  })

}

function registerDiscovery23() {
  it('reports a spawned server that was not ready without claiming port exhaustion', async () => {
    const { project } = projectWithRoots('startup-not-ready')
    const stateHome = temporaryDir('startup-not-ready-state')
    const preloadDir = temporaryDir('startup-not-ready-preload')
    const preload = join(preloadDir, 'delay-server.cjs')
    const delayedProcess = join(preloadDir, 'delayed-process.json')
    writeFileSync(preload, `if (process.argv[1]?.endsWith('wt-artifact-server.mjs') && process.argv[2] === 'serve') { require('node:fs').writeFileSync(${JSON.stringify(delayedProcess)}, JSON.stringify({ pid: process.pid, argv: process.argv })); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${HOOK_SPAWN_TIMEOUT_MS}) }\n`)
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const holder = spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), NODE_OPTIONS: `--require=${preload}`,
      // Keep this legacy assertion isolated from the monitor's later retry spawns.
      WT_ARTIFACT_SERVER_TEST_RETRY_WINDOW_MS: '1',
    }))
    const output = childOutput(holder)
    const delayed = await waitFor(() => {
      try { return JSON.parse(readFileSync(delayedProcess, 'utf8')) as { pid: number, argv: string[] } } catch { return null }
    })
    expect(delayed.argv).toEqual([process.execPath, SERVER, 'serve'])
    trackDetached(delayed.pid)

    await waitFor(() => /did not become ready/i.test(output.stdout()) ? true : null, HOOK_SPAWN_TIMEOUT_MS)
    expect(output.stdout()).not.toMatch(/no available port/i)
    expect(holder.exitCode).toBeNull()
    expect(readdirSync(registrationsPath(stateHome))).toHaveLength(1)
  }, CONTAINMENT_TEST_BUDGET_MS)

}

function registerDiscovery24() {
  it('still reports no available port when candidate ports are occupied', async () => {
    const { project } = projectWithRoots('startup-no-port')
    const stateHome = temporaryDir('startup-no-port-state')
    const foreign = createServer((_request, response) => response.end('foreign'))
    await new Promise<void>((resolve, reject) => {
      foreign.once('error', reject)
      foreign.listen(0, '127.0.0.1', resolve)
    })
    const address = foreign.address()
    if (!address || typeof address === 'string') throw new Error('listener has no TCP port')
    let monitor: ChildProcess | null = null
    try {
      monitor = spawnEnsure(project, baseEnv(stateHome, {
        WT_ARTIFACT_SERVER_PORT: String(address.port), WT_ARTIFACT_SERVER_TEST_PORT_ATTEMPTS: '1',
      }))
      const output = childOutput(monitor)
      await waitForMonitorLine(monitor, /no available port/i)
      expect(output.stdout()).not.toMatch(/startup claim holder did not finish/i)
    } finally {
      if (monitor) {
        children.delete(monitor)
        await stopChild(monitor)
      }
      await closeServer(foreign)
    }
  }, MONITORED_SERVER_TEST_BOUND_MS)

}

function registerDiscovery25() {
  it('recovers a startup claim after its holder is killed', async () => {
    const { project } = projectWithRoots('stale-startup-claim')
    const stateHome = temporaryDir('stale-startup-claim-state')
    const spawnLog = join(temporaryDir('stale-startup-claim-log'), 'spawns.log')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const env = baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_SPAWN_LOG: spawnLog,
      WT_ARTIFACT_SERVER_TEST_CLAIM_HOLD_MS: String(HOOK_SPAWN_TIMEOUT_MS),
    })
    const holder = spawnEnsure(project, env)
    if (!holder.pid) throw new Error('startup claim holder has no pid')
    expect(holder.spawnargs).toEqual([process.execPath, ENSURE])
    await waitFor(() => {
      try {
        const [ownerFile] = readdirSync(startupClaimPath(stateHome))
        if (!ownerFile) return null
        const owner = JSON.parse(readFileSync(join(startupClaimPath(stateHome), ownerFile), 'utf8')) as { pid?: number }
        return owner.pid === holder.pid ? true : null
      } catch { return null }
    })
    const holderExited = new Promise<void>((resolve) => holder.once('exit', () => resolve()))
    holder.kill('SIGKILL')
    await holderExited
    children.delete(holder)

    spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_SPAWN_LOG: spawnLog,
    }))
    const state = await waitForState(stateHome)
    expect(state.port).toBe(port)
    expect(spawnReceipts(spawnLog)).toHaveLength(1)
  })

}

function registerDiscovery26() {
  it('reclaims a live holder that stops heartbeating', async () => {
    const { project } = projectWithRoots('frozen-startup-claim')
    const stateHome = temporaryDir('frozen-startup-claim-state')
    const spawnLog = join(temporaryDir('frozen-startup-claim-spawns'), 'spawns.log')
    const acquisitionLog = join(temporaryDir('frozen-startup-claim-acquisitions'), 'acquisitions.log')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const common = {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_SPAWN_LOG: spawnLog,
      WT_ARTIFACT_SERVER_TEST_ACQUISITION_LOG: acquisitionLog,
    }
    const holder = spawnEnsure(project, baseEnv(stateHome, {
      ...common, WT_ARTIFACT_SERVER_TEST_CLAIM_HOLD_MS: '20000',
      WT_ARTIFACT_SERVER_TEST_STOP_HEARTBEAT_AFTER_MS: '100',
    }))
    if (!holder.pid) throw new Error('startup claim holder has no pid')
    await waitFor(() => spawnReceipts(acquisitionLog).length === 1 ? true : null)
    spawnEnsure(project, baseEnv(stateHome, common))

    const state = await waitForState(stateHome, () => true, HOOK_SPAWN_TIMEOUT_MS)
    expect(pidAlive(holder.pid)).toBe(true)
    expect(spawnReceipts(acquisitionLog)).toHaveLength(2)
    expect(spawnReceipts(spawnLog)).toHaveLength(1)
    await stopChild(holder)
    expect(state.port).toBe(port)
    // Windows worst 18035 ms on cross-os runs 36967768077/36971793287/36974201587; budget about 2.5x (was 25000 ms).
  }, CONTAINMENT_TEST_BUDGET_MS)

}

function registerDiscovery27() {
  it('[A-02] probes all candidates before starting after a fallback port becomes free', async () => {
    const { project } = projectWithRoots('fallback')
    const stateHome = temporaryDir('fallback-state')
    const foreign = createServer((_request, response) => response.end('foreign'))
    const { port, fallback } = await listenWithReservedFallback(foreign)
    try {
      const env = baseEnv(stateHome, {
        WT_ARTIFACT_SERVER_PORT: String(port),
        WT_ARTIFACT_SERVER_TEST_PORT_ATTEMPTS: '2',
        WT_ARTIFACT_SERVER_TEST_READINESS_MS: String(FALLBACK_READINESS_MS),
      })
      await closeServer(fallback.server)
      spawnEnsure(project, env)
      const state = await waitForState(stateHome, () => true, FALLBACK_DISCOVERY_BOUND_MS)
      expect(state.port).toBe(port + 1)
      expect(foreign.listening).toBe(true)
      await closeServer(foreign)
      spawnEnsure(project, env)
      await waitFor(async () => (await health(state)).registeredSessions === 2 ? true : null)
      expect(readState(stateHome)?.pid).toBe(state.pid)
    } finally {
      if (fallback.server.listening) await closeServer(fallback.server)
      if (foreign.listening) await closeServer(foreign)
    }
  }, MONITORED_SERVER_TEST_BOUND_MS)

}

function registerDiscovery28() {
  it('[E-04] refuses uid mismatch attachment and same-process forged stop identity', async () => {
    const stateHome = temporaryDir('mismatch-state')
    const { serverDiagnostic, serverProcessLog, preload } = mismatchDiagnostics()
    const decoy = mismatchDecoy()
    const foreign = mismatchForeignServer(decoy, () => addressPort)
    let addressPort = 0
    const { fallback } = await listenWithReservedFallback(foreign)
    const address = foreign.address()
    if (!address || typeof address === 'string') throw new Error('foreign listener has no port')
    addressPort = address.port
    publishMismatchState(stateHome, address, decoy)
    const observation = observeMismatchCandidates(address)
    try {
      const stopped = await runCli(['stop', '--force'], baseEnv(stateHome))
      expect(stopped.code).not.toBe(0)
      expect(stopped.stderr).toMatch(/identity|mismatch/i)
      expect(foreign.listening).toBe(true)

      const { project } = projectWithRoots('uid-mismatch')
      await closeServer(fallback.server)
      const monitor = spawnEnsure(project, baseEnv(stateHome, {
        WT_ARTIFACT_SERVER_PORT: String(address.port),
        WT_ARTIFACT_SERVER_TEST_PORT_ATTEMPTS: '2',
        WT_ARTIFACT_SERVER_TEST_SERVER_PROCESS_LOG: serverProcessLog,
        NODE_OPTIONS: `--require=${preload}`,
      }))
      const output = childOutput(monitor)
      const own = await waitForState(stateHome, (value) => value.port !== address.port, HOOK_SPAWN_TIMEOUT_MS)
        .catch(() => readState(stateHome))
      const serverEvents = spawnReceipts(serverDiagnostic).map((line) => JSON.parse(line) as unknown)
      expect(own?.port, `ports=${address.port},${address.port + 1} candidate observations=${JSON.stringify(observation.candidateObservations)} server events=${JSON.stringify(serverEvents)} monitor pid=${monitor.pid} exit=${monitor.exitCode} signal=${monitor.signalCode} stdout=${output.stdout()} stderr=${output.stderr()}`).not.toBe(address.port)
    } finally {
      observation.stop()
      await observation.done
      if (fallback.server.listening) await closeServer(fallback.server)
      await closeServer(foreign)
    }
  }, 40_000)
}

function mismatchDiagnostics() {
    const diagnosticDir = temporaryDir('mismatch-diagnostic')
    const serverDiagnostic = join(diagnosticDir, 'server.jsonl')
    const serverProcessLog = join(diagnosticDir, 'server-processes.log')
    const preload = join(diagnosticDir, 'capture-server.cjs')
    writeFileSync(preload, `const cp = require('node:child_process'); const fs = require('node:fs'); const original = cp.spawn; const log = (value) => fs.appendFileSync(${JSON.stringify(serverDiagnostic)}, JSON.stringify({ at: new Date().toISOString(), ...value }) + '\\n'); cp.spawn = function(command, args, options) { if (!args?.[0]?.endsWith('wt-artifact-server.mjs') || args?.[1] !== 'serve') return original.call(this, command, args, options); const child = original.call(this, command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] }); log({ event: 'spawn', pid: child.pid, port: options?.env?.WT_ARTIFACT_SERVER_PORT }); child.stdout?.on('data', (chunk) => log({ event: 'stdout', pid: child.pid, text: String(chunk) })); child.stderr?.on('data', (chunk) => log({ event: 'stderr', pid: child.pid, text: String(chunk) })); child.once('error', (error) => log({ event: 'error', pid: child.pid, message: error.message, code: error.code })); child.once('exit', (code, signal) => log({ event: 'exit', pid: child.pid, code, signal })); return child }\n`)
    watchSpawnedServers(serverProcessLog)
    return { serverDiagnostic, serverProcessLog, preload }
}

function mismatchDecoy() {
    const decoy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    children.add(decoy)
    if (!decoy.pid) throw new Error('decoy process has no pid')
    return decoy
}

function mismatchForeignServer(decoy: ChildProcess, port: () => number) {
    return createServer((_request, response) => {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ service: 'workflow-toolbox-artifact-server', version: 'x', uid: 'foreign-user', pid: decoy.pid, port: port(), registeredSessions: 0 }))
    })
}

function publishMismatchState(stateHome: string, address: { port: number }, decoy: ChildProcess) {
    mkdirSync(join(stateHome, 'wt-artifact-server'), { recursive: true })
    writeFileSync(statePath(stateHome), JSON.stringify({
      version: 'x', pid: decoy.pid, port: address.port, baseUrl: `http://localhost:${address.port}`,
      remoteUrl: null, roots: [], startedAt: new Date().toISOString(),
    }))
    chmodSync(statePath(stateHome), 0o600)
}

function observeMismatchCandidates(address: { port: number }) {
    const candidateObservations: Array<{ port: number, kind: string, pid?: number, uid?: number | string }> = []
    let observing = true
    const observeCandidates = (async () => {
      const seen = new Set<string>()
      while (observing) {
        for (const port of [address.port, address.port + 1]) {
          const probe = await probeArtifactServer(port, 100)
          const observation = probe.kind === 'ours'
            ? { port, kind: probe.kind, pid: probe.health.pid, uid: probe.health.uid }
            : { port, kind: probe.kind }
          const key = JSON.stringify(observation)
          if (!seen.has(key)) { seen.add(key); candidateObservations.push(observation) }
        }
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
    })()
    return { candidateObservations, stop: () => { observing = false }, done: observeCandidates }
}

async function expectForcedControls(stateHome: string, first: Discovery, project: string, control: ReturnType<typeof controlPlatformEnv>, platform: string) {
  const restarted = await runCli(['restart', '--force'], control.env, project)
  if (platform !== 'linux') {
    expectIdentityRefusal(restarted, control, platform)
    expectIdentityRefusal(await runCli(['stop', '--force'], control.env), control, platform)
    expect(pidAlive(first.pid)).toBe(true)
    expect(readState(stateHome)?.pid).toBe(first.pid)
    expect((await health(first)).pid).toBe(first.pid)
    return
  }
  expect(restarted.code, restarted.stderr).toBe(0)
  expect(restarted.stdout).toBe(`artifact server: restarted on ${first.port}\n`)
  const second = await waitForState(stateHome, (state) => state.pid !== first.pid)
  expect(second.pid).not.toBe(first.pid)
  expect(pidAlive(first.pid)).toBe(false)
  expect(spawnReceipts(control.spawns), 'successful restart launches exactly one replacement').toHaveLength(1)
  const restartedServer = inspectProcess(second.pid, { captureCwd: true, spawnSync: spawnSync.bind(null) }) as ProcessIdentity | null
  expect(restartedServer?.cwd).toBe(realpathSync(serverStateDir(stateHome)))
  const stopped = await runCli(['stop', '--force'], control.env)
  expect(stopped.code, stopped.stderr).toBe(0)
  expect(stopped.stdout).toBe('artifact server: stopped\n')
  await waitFor(() => pidAlive(second.pid) ? null : true)
}

describe('owner decision 3: session lifetime and operator controls', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('reports EADDRINUSE on a taken port and serves successfully once that port is free', async () => {
    const stateHome = temporaryDir('serve-port-collision')
    const reservation = await reservePort()
    const env = baseEnv(stateHome, { WT_ARTIFACT_SERVER_PORT: String(reservation.port) })
    try {
      const result = await runCli(['serve'], env)
      expect(result.code).toBe(1)
      expect(result.stdout).toBe('')
      expect(result.stderr).toBe(`wt-artifact-server: port ${reservation.port} is already in use (EADDRINUSE)\n`)
      expect(readState(stateHome)).toBeNull()
    } finally {
      await closeServer(reservation.server)
    }

    const server = spawn(process.execPath, [SERVER, 'serve'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    children.add(server)
    const output = childOutput(server)
    const state = await waitForState(stateHome, () => true, STATE_WAIT_MS, { track: false })
    expect(state.port).toBe(reservation.port)
    expect(state.pid).toBe(server.pid)
    expect((await health(state)).service).toBe('workflow-toolbox-artifact-server')
    await stopChild(server)
    // POSIX delivers SIGTERM to the server's own shutdown handler, which exits 0. Windows has no such signal: the stop
    // terminates the process tree, so its exit code is the terminator's (1), not the server's.
    expect(server.exitCode).toBe(process.platform === 'win32' ? 1 : 0)
    expect(output.stderr()).toBe('')
  }, CONTAINMENT_TEST_BUDGET_MS)
})

describe('owner decision 3: session lifetime and operator controls', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('reports EADDRINUSE for a second serve without disrupting the live artifact server', async () => {
    const stateHome = temporaryDir('serve-existing-server')
    const reservation = await reservePort()
    await closeServer(reservation.server)
    const env = baseEnv(stateHome, { WT_ARTIFACT_SERVER_PORT: String(reservation.port) })
    const server = spawn(process.execPath, [SERVER, 'serve'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    children.add(server)
    childOutput(server)
    const state = await waitForState(stateHome, () => true, STATE_WAIT_MS, { track: false })
    const result = await runCli(['serve'], env)
    expect(result.code).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe(`wt-artifact-server: port ${reservation.port} is already in use (EADDRINUSE)\n`)
    expect(readState(stateHome)).toEqual(state)
    expect((await health(state)).pid).toBe(server.pid)
  }, CONTAINMENT_TEST_BUDGET_MS)
})

describe('owner decision 3: session lifetime and operator controls', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('tolerates a transient discovery miss and uses a bounded removal retry while the server stops', async () => {
    const stateHome = temporaryDir('removed-state-home')
    const witness = discoveryMissPreload(stateHome)
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const server = spawn(process.execPath, [SERVER, 'serve'], {
      env: baseEnv(stateHome, { WT_ARTIFACT_SERVER_PORT: String(port), NODE_OPTIONS: `--require=${JSON.stringify(witness.preload)}` }),
      stdio: 'ignore',
    })
    children.add(server)
    if (!server.pid) throw new Error('artifact server process has no pid')
    const state = await waitForState(stateHome)
    expect(state.pid).toBe(server.pid)

    const displacedState = `${statePath(stateHome)}.displaced`
    // Remove at the ownership read itself: an in-flight sweep could otherwise republish
    // discovery between a parent-side rename and the next ownership read.
    writeFileSync(witness.arm, '')
    try { await waitForDiscoveryWitness(server, witness.missed) }
    finally { if (existsSync(displacedState)) renameSync(displacedState, statePath(stateHome)) }
    await waitForDiscoveryWitness(server, witness.recovered)
    expect((await health(state)).pid).toBe(server.pid)

    rmSync(stateHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })

    await waitForChildClose(server)
    expect(server.exitCode).toBe(0)
  }, MONITORED_SERVER_TEST_BOUND_MS)
})

async function waitForDiscoveryWitness(server: ChildProcess, file: string) {
  try {
    await waitFor(() => {
      if (existsSync(file)) return true
      if (server.exitCode !== null || server.signalCode !== null) throw new Error('server exited before witness')
      return null
    })
  } catch (error) {
    const alive = server.pid !== undefined && pidAlive(server.pid)
    throw new Error(`${String(error)}; witness=${basename(file)} server alive=${alive} exitCode=${server.exitCode} signalCode=${server.signalCode}`)
  }
}

function discoveryMissPreload(stateHome: string) {
  const preload = join(stateHome, 'discovery-miss.cjs')
  const missed = join(stateHome, 'discovery-missed')
  const recovered = join(stateHome, 'discovery-recovered')
  const arm = join(stateHome, 'discovery-arm')
  writeFileSync(preload, `
const fs = require('node:fs'); const stat = fs.statSync;
const state = ${JSON.stringify(statePath(stateHome))}; let missing = false;
fs.statSync = function(file, ...args) {
  if (String(file) === state && fs.existsSync(${JSON.stringify(arm)})) {
    fs.rmSync(${JSON.stringify(arm)}); fs.renameSync(state, state + '.displaced');
  }
  try {
    const value = stat.call(this, file, ...args);
    if (String(file) === state && missing) { fs.writeFileSync(${JSON.stringify(recovered)}, ''); missing = false }
    return value;
  } catch (error) {
    if (String(file) === state && error.code === 'ENOENT' && fs.existsSync(state + '.displaced')) {
      missing = true; fs.writeFileSync(${JSON.stringify(missed)}, '');
      const deadline = Date.now() + ${HOOK_SPAWN_TIMEOUT_MS};
      while (fs.existsSync(state + '.displaced')) {
        if (Date.now() >= deadline) throw new Error('containment ceiling: awaiting discovery restoration');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    throw error;
  }
}; require('node:module').syncBuiltinESMExports();
`)
  return { preload, missed, recovered, arm }
}

describe('owner decision 3: session lifetime and operator controls', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('[V3-idle-registration][V3-last-deregistration] keeps an idle registered session alive past grace and stops immediately after clean removal', async () => {
    const { project } = projectWithRoots('clean-stop')
    const stateHome = temporaryDir('clean-stop-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    // Windows has no SIGTERM, and taskkill /T takes the detached server down with the monitor before
    // anything deregisters, so a clean removal there goes through the shutdown-file seam.
    const shutdown = join(stateHome, 'monitor.shutdown')
    const monitor = spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_IDLE_GRACE_S: '0.5',
      WT_ARTIFACT_SERVER_TEST_SWEEP_DIAGNOSTIC: join(stateHome, 'sweep-diagnostic.jsonl'),
      ...(process.platform === 'win32' ? { WT_ARTIFACT_SERVER_TEST_SHUTDOWN_FILE: shutdown } : {}),
    }))
    const state = await waitForState(stateHome)
    await new Promise((resolve) => setTimeout(resolve, 650))
    // If the server is gone here, the sweep diagnostic shows what it decided about the monitor's registration.
    expect(pidAlive(state.pid), `sweep diagnostic=${sweepDiagnostic(stateHome)}`).toBe(true)
    if (process.platform === 'win32') await requestCleanMonitorStop(monitor, shutdown)
    else await stopChild(monitor)
    // The server was spawned detached by the monitor, so no ChildProcess handle
    // exists here. Its disappearance is the witness; the bound only contains hangs.
    await waitFor(() => pidAlive(state.pid) ? null : true, HOOK_SPAWN_TIMEOUT_MS)
    expect(readdirSync(registrationsPath(stateHome))).toHaveLength(0)
  }, MONITORED_SERVER_TEST_BOUND_MS)
})

describe('owner decision 3: session lifetime and operator controls', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('[V3-dead-pid-grace] removes a dead registration and stops after grace', async () => {
    const { project } = projectWithRoots('dead-stop')
    const stateHome = temporaryDir('dead-stop-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const monitor = spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_IDLE_GRACE_S: '0.2',
      WT_ARTIFACT_SERVER_TEST_SWEEP_DIAGNOSTIC: join(stateHome, 'sweep-diagnostic.jsonl'),
    }))
    const state = await waitForState(stateHome)
    await waitFor(async () => (await health(state)).registeredSessions === 1 ? true : null)
    await stopChild(monitor, 'SIGKILL', false)
    await waitFor(() => pidAlive(state.pid) ? null : true, STATE_WAIT_MS).catch((error) => {
      throw new Error(`${String(error)}; sweep diagnostic=${sweepDiagnostic(stateHome)}`)
    })
    expect(readdirSync(registrationsPath(stateHome)), `sweep diagnostic=${sweepDiagnostic(stateHome)}`).toHaveLength(0)
  })
})

describe('owner decision 3: a registration left on disk by a killed server', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('[V3-dead-pid-grace] removes a registration a killed server left on disk once the next server starts', async () => {
    const { project } = projectWithRoots('tree-kill-leftover')
    const stateHome = temporaryDir('tree-kill-leftover-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const env = baseEnv(stateHome, { WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_IDLE_GRACE_S: '0.2' })
    const first = spawnEnsure(project, env)
    const state = await waitForState(stateHome)
    await waitFor(async () => (await health(state)).registeredSessions === 1 ? true : null)
    // What a Windows tree kill leaves: the server and its monitor both gone, the registration still on disk.
    process.kill(state.pid, 'SIGKILL')
    await stopChild(first, 'SIGKILL', false)
    await waitFor(() => pidAlive(state.pid) ? null : true)
    expect(registeredSessionPids(stateHome)).toEqual([first.pid])

    const second = spawnEnsure(project, env)
    const next = await waitForState(stateHome, (candidate) => candidate.pid !== state.pid)
    trackDetached(next.pid, next)
    await waitFor(() => {
      const pids = registeredSessionPids(stateHome)
      return pids.length === 1 && pids[0] === second.pid ? true : null
    }, STATE_WAIT_MS)
    await stopChild(second, 'SIGKILL', false)
  })
})

describe('owner decision 3: session lifetime and operator controls', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('restarts a lost server while its session registration remains live', async () => {
    const { project } = projectWithRoots('lost-server-restart')
    const stateHome = temporaryDir('lost-server-restart-state')
    const attachmentLog = join(temporaryDir('lost-server-restart-attachments'), 'attachments.log')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const monitor = spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_WATCH_MS: '50',
      WT_ARTIFACT_SERVER_TEST_RETRY_WINDOW_MS: '10000',
      WT_ARTIFACT_SERVER_TEST_ATTACHMENT_LOG: attachmentLog,
    }))
    const output = childOutput(monitor)
    const first = await waitForState(stateHome)
    trackDetached(first.pid, first)
    await waitFor(async () => (await health(first)).registeredSessions === 1 ? true : null)
    await waitFor(() => spawnReceipts(attachmentLog).includes(`${monitor.pid} ${port}`) ? true : null, FALLBACK_DISCOVERY_BOUND_MS)

    process.kill(first.pid, 'SIGKILL')
    await waitFor(() => pidAlive(first.pid) ? null : true)
    const second = await waitFor(async () => {
      const state = readState(stateHome)
      if (!state || state.pid === first.pid) return null
      try { return (await health(state)).pid === state.pid ? state : null } catch { return null }
    }, HOOK_SPAWN_TIMEOUT_MS)
    trackDetached(second.pid, second)
    await waitFor(() => /artifact server lost/i.test(output.stdout()) && /artifact server attached/i.test(output.stdout()) ? true : null)

    expect(second.pid).not.toBe(first.pid)
    expect(second.port).toBe(port)
    expect(output.stdout()).toContain(`ARTIFACT SERVER LOST: server on port ${port} is no longer answering; restarting; registration retained.`)
    expect(readdirSync(registrationsPath(stateHome)).some((file) => {
      const registration = JSON.parse(readFileSync(join(registrationsPath(stateHome), file), 'utf8')) as { pid: number }
      return registration.pid === monitor.pid
    })).toBe(true)
  }, MONITORED_SERVER_TEST_BOUND_MS)
})

describe('owner decision 3: session lifetime and operator controls', () => {
  it('reports one bounded retry stop when a lost server cannot restart', async () => {
    const { project } = projectWithRoots('lost-server-bounded')
    const stateHome = temporaryDir('lost-server-bounded-state')
    const attachmentLog = join(temporaryDir('lost-server-bounded-attachments'), 'attachments.log')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const monitor = spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_WATCH_MS: '4000',
      WT_ARTIFACT_SERVER_TEST_RETRY_ATTEMPTS: '2', WT_ARTIFACT_SERVER_TEST_RETRY_WINDOW_MS: String(HOOK_SPAWN_TIMEOUT_MS),
      WT_ARTIFACT_SERVER_TEST_ATTACHMENT_LOG: attachmentLog,
    }))
    const output = childOutput(monitor)
    const first = await waitForState(stateHome)
    trackDetached(first.pid, first)
    await waitFor(async () => (await health(first)).registeredSessions === 1 ? true : null)
    await waitFor(() => spawnReceipts(attachmentLog).includes(`${monitor.pid} ${port}`) ? true : null, FALLBACK_DISCOVERY_BOUND_MS)

    process.kill(first.pid, 'SIGKILL')
    await waitFor(() => pidAlive(first.pid) ? null : true)
    const foreign = createServer((_request, response) => response.end('foreign'))
    await listenWhenReleased(foreign, port)
    try {
      await waitFor(() => /artifact server retry stopped.*2\/2 attempts/i.test(output.stdout()) ? true : null, HOOK_SPAWN_TIMEOUT_MS)
      await new Promise((resolve) => setTimeout(resolve, 2_500))
      expect(output.stdout().match(/artifact server lost/gi) ?? []).toHaveLength(1)
      expect(output.stdout().match(/artifact server retry stopped/gi) ?? []).toHaveLength(1)
      expect(monitor.exitCode).toBeNull()
      expect(readdirSync(registrationsPath(stateHome)).some((file) => {
        const registration = JSON.parse(readFileSync(join(registrationsPath(stateHome), file), 'utf8')) as { pid: number }
        return registration.pid === monitor.pid
      })).toBe(true)
    } finally {
      await closeServer(foreign)
    }
    // Windows worst 13936 ms on cross-os runs 36967768077/36971793287/36974201587; budget about 2.5x (was 18000 ms).
  }, CONTAINMENT_TEST_BUDGET_MS)
})

describe('owner decision 3: session lifetime and operator controls', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it.each(CONTROL_PLATFORMS)('[V3-stop-refused][V3-force] respects registrations and platform identity availability (%s adapter)', async (platform) => {
    const { project } = projectWithRoots('controls')
    const stateHome = temporaryDir('controls-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const env = baseEnv(stateHome, { WT_ARTIFACT_SERVER_PORT: String(port) })
    const monitor = spawnEnsure(project, env)
    const first = await waitForState(stateHome)
    await waitFor(async () => (await health(first)).registeredSessions === 1 ? true : null)
    const control = controlPlatformEnv(stateHome, env, platform)

    for (const command of ['stop', 'restart']) {
      const refused = await runCli([command], control.env)
      expect(refused.code, command).not.toBe(0)
      expect(refused.stderr, command).toMatch(/registered session/i)
      expect(pidAlive(first.pid)).toBe(true)
    }

    await expectForcedControls(stateHome, first, project, control, platform)
    await stopChild(monitor)
  })
})

async function startRootIndexProxy(port: number) {
  // An upstream failure must be ANSWERED, never left as an unhandled rejection: the client below has no timeout, so an
  // unanswered request only ends at the test timeout (measured 20 s on a hosted Windows run, `read ECONNRESET`), with the
  // cause unnamed. The upstream request uses a fresh connection, not a pooled keep-alive socket.
  const proxy = createServer(async (_request, response) => {
    try {
      const upstream = await rawRequest(port, '/', `localhost:${port}`, '127.0.0.1', 'GET')
      response.writeHead(upstream.status, { 'content-type': 'text/html' })
      response.end(upstream.body)
    } catch (error) {
      response.writeHead(502, { 'content-type': 'text/plain' })
      response.end(`upstream request failed: ${(error as Error).message}`)
    }
  })
  await new Promise<void>((resolve, reject) => {
    proxy.once('error', reject)
    proxy.listen(0, '127.0.0.1', resolve)
  })
  const proxyAddress = proxy.address()
  if (!proxyAddress || typeof proxyAddress === 'string') throw new Error('proxy has no TCP port')
  return { proxy, proxyAddress }
}

function expectDuplicateRootNameRefused(project: string, reports: string, worktrees: string) {
  const duplicate = spawnSync(process.execPath, [ENSURE], {
    cwd: project, encoding: 'utf8', timeout: HOOK_SPAWN_TIMEOUT_MS,
    env: baseEnv(temporaryDir('duplicate-state'), {
      WT_ARTIFACT_SERVER_ROOTS: `same=${reports}${delimiter}same=${worktrees}`,
    }),
  })
  expect(duplicate.status).toBe(1)
  expect(duplicate.stderr).toMatch(/duplicate root name/i)
}

async function expectFirstProjectLeft(stateHome: string, expected: { projectOne: string, projectTwo: string, firstName: string, secondName: string | undefined }) {
  const left = await waitForState(stateHome, (state) => state.roots.length === 1 && state.roots[0]?.path === join(expected.projectTwo, '.claude', 'reports'))
    .catch((error) => { throw new Error(`${String(error)}; sweep diagnostic=${sweepDiagnostic(stateHome)}`) })
  expect(left.roots[0]!.name).toBe(expected.secondName)
  expect(left.mounts).toEqual(expect.arrayContaining([
    { name: expected.firstName, path: join(expected.projectOne, '.claude', 'reports') },
    { name: expected.secondName, path: join(expected.projectTwo, '.claude', 'reports') },
  ]))
  if (process.platform !== 'win32') expect(statSync(statePath(stateHome)).mode & 0o777).toBe(0o600)
}

async function expectRejoinedNames(stateHome: string, expected: { projectOne: string, projectTwo: string, firstName: string, secondName: string | undefined }) {
  const rejoined = await waitForState(stateHome, (state) => state.roots.length === 2)
  expect(rejoined.roots.find((root) => root.path === join(expected.projectOne, '.claude', 'reports'))?.name).toBe(expected.firstName)
  expect(rejoined.roots.find((root) => root.path === join(expected.projectTwo, '.claude', 'reports'))?.name).toBe(expected.secondName)
}

function twoProjectsWithOneReportEach() {
  const projectOne = join(temporaryDir('stable-one'), 'project')
  const projectTwo = join(temporaryDir('stable-two'), 'project')
  for (const project of [projectOne, projectTwo]) mkdirSync(join(project, '.claude', 'reports'), { recursive: true })
  const reportOne = join(projectOne, '.claude', 'reports', 'one.txt')
  const reportTwo = join(projectTwo, '.claude', 'reports', 'two.txt')
  writeFileSync(reportOne, 'one')
  writeFileSync(reportTwo, 'two')
  return { projectOne, projectTwo, reportOne }
}

describe('review decisions: filesystem roots and URLs', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('[V1] extends a colliding short hash instead of dropping a root', () => {
    const assignments = new Map<string, string>()
    const roots = assignArtifactMounts([
      { name: 'reports', canonical: '/projects/one/reports' },
      { name: 'reports', canonical: '/projects/two/reports' },
      { name: 'reports', canonical: '/projects/three/reports' },
    ], assignments, (canonical: string) => canonical.includes('/two/') ? 'abcdef1' : 'abcdef2')

    expect(roots.map((root: { name: string }) => root.name)).toEqual(['reports', 'reports-abcdef', 'reports-abcdef2'])
    expect(new Set(roots.map((root: { name: string }) => root.name)).size).toBe(3)
  })
})

describe('review decisions: filesystem roots and URLs', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('[E-01] registers with owner-only per-session files and exposes no HTTP controls', async () => {
    const project = temporaryDir('multi-project')
    const rootA = temporaryDir('root-a')
    const rootB = temporaryDir('root-b')
    writeFileSync(join(rootA, 'a.txt'), 'A')
    writeFileSync(join(rootB, 'b.txt'), 'B')
    const stateHome = temporaryDir('multi-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const common = { WT_ARTIFACT_SERVER_PORT: String(port) }
    spawnEnsure(project, baseEnv(stateHome, { ...common, WT_ARTIFACT_SERVER_ROOTS: `alpha=${rootA}` }))
    spawnEnsure(project, baseEnv(stateHome, { ...common, WT_ARTIFACT_SERVER_ROOTS: `beta=${rootB}` }))
    const state = await waitForState(stateHome, (value) => value.roots.length === 2)
    expect(state.roots.map((root) => root.name).sort()).toEqual(['alpha', 'beta'])
    if (process.platform !== 'win32') expect(statSync(join(stateHome, 'wt-artifact-server')).mode & 0o777).toBe(0o700)
    if (process.platform !== 'win32') expect(statSync(registrationsPath(stateHome)).mode & 0o777).toBe(0o700)
    const registrations = readdirSync(registrationsPath(stateHome))
    expect(registrations).toHaveLength(2)
    if (process.platform !== 'win32') expect(registrations.every((file) => (statSync(join(registrationsPath(stateHome), file)).mode & 0o777) === 0o600)).toBe(true)
    for (const file of registrations) {
      const registration = JSON.parse(readFileSync(join(registrationsPath(stateHome), file), 'utf8')) as Record<string, unknown>
      expect(registration).toEqual(expect.objectContaining({ pid: expect.any(Number), roots: expect.any(Array), deny: expect.any(Array), startedAt: expect.any(String) }))
    }
    expect((await rawRequest(port, '/alpha/a.txt', `localhost:${port}`)).status).toBe(200)
    expect((await rawRequest(port, '/beta/b.txt', `localhost:${port}`)).status).toBe(200)
    expect((await rawRequest(port, '/__wt-artifact-server/register?session=x', `localhost:${port}`)).status).toBe(404)
    expect((await rawRequest(port, '/__wt-artifact-server/deregister?session=x', `localhost:${port}`)).status).toBe(404)
    // Windows worst 14464 ms on cross-os runs 36967768077/36971793287/36974201587; budget about 2.5x (was 20000 ms).
  }, 37_000)
})

describe('review decisions: filesystem roots and URLs', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('keeps root-index links inside a proxy path while preserving the unprefixed destination', async () => {
    const project = temporaryDir('relative-index-project')
    const root = temporaryDir('relative-index-root')
    const stateHome = temporaryDir('relative-index-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_ROOTS: `reports=${root}`,
    }))
    await waitForState(stateHome, (state) => state.roots.length === 1)
    const { proxy, proxyAddress } = await startRootIndexProxy(port)
    try {
      const index = await rawRequest(proxyAddress.port, '/serve-mount/', `localhost:${proxyAddress.port}`)
      expect(index.status, index.body).toBe(200)
      const href = /<a href="([^"]+)">reports\/<\/a>/.exec(index.body)?.[1]
      expect(href).toBe('reports/')
      expect(new URL(href!, `http://localhost:${port}/`).href).toBe(`http://localhost:${port}/reports/`)
      expect(new URL(href!, 'https://host.tailnet.ts.net/serve-mount/').href)
        .toBe('https://host.tailnet.ts.net/serve-mount/reports/')
    } finally {
      await closeServer(proxy)
    }
  })
})

describe('review decisions: filesystem roots and URLs', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('[A-01] defaults to project-unique reports/worktrees names and chooses the longest URL root', async () => {
    const { project, reports, worktrees } = projectWithRoots('defaults')
    const nestedCwd = join(project, 'packages', 'nested')
    mkdirSync(nestedCwd, { recursive: true })
    const nested = join(reports, 'nested')
    mkdirSync(nested)
    const artifact = join(nested, 'report file.md')
    writeFileSync(artifact, '# Report')
    const stateHome = temporaryDir('defaults-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    spawnEnsure(nestedCwd, baseEnv(stateHome, { WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_TEST_GIT_ROOT: project }))
    const state = await waitForState(stateHome, (value) => value.roots.length === 2)
    const prefix = basename(project)
    expect(state.roots).toEqual(expect.arrayContaining([
      { name: `${prefix}-reports`, path: reports }, { name: `${prefix}-worktrees`, path: worktrees },
    ]))
    expect(state.roots.some((root) => root.path === process.env.HOME)).toBe(false)

    const env = baseEnv(stateHome)
    expect(artifactUrl(artifact, { env })).toBe(`${state.baseUrl}/${prefix}-reports/nested/report%20file.md`)
    atomicWriteJson(statePath(stateHome), {
      ...state, roots: [{ name: 'gone', path: join(project, 'removed-root') }, ...state.roots],
    })
    expect(artifactUrl(artifact, { env })).toBe(`${state.baseUrl}/${prefix}-reports/nested/report%20file.md`)
    const outside = join(project, 'outside.txt')
    writeFileSync(outside, 'outside')
    const outsideResult = spawnSync(process.execPath, [SERVER, 'url', outside], { encoding: 'utf8', env })
    expect(outsideResult.status).toBe(3)
    const status = spawnSync(process.execPath, [SERVER, 'status'], { encoding: 'utf8', env })
    expect(status.status).toBe(0)
    expect(status.stdout).toContain(`port: ${port}`)
    expect(status.stdout).toContain(`baseUrl: ${state.baseUrl}`)
    expect(status.stdout).toContain('remoteUrl: null')
    expect(status.stdout).toContain(`${prefix}-reports=${reports}`)
    expectDuplicateRootNameRefused(project, reports, worktrees)
  })
})

describe('review decisions: filesystem roots and URLs', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('[A-01] lets default roots from different projects coexist', async () => {
    const one = projectWithRoots('coexist-one')
    const two = projectWithRoots('coexist-two')
    writeFileSync(join(one.reports, 'one.txt'), 'one')
    writeFileSync(join(two.reports, 'two.txt'), 'two')
    const stateHome = temporaryDir('coexist-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const env = baseEnv(stateHome, { WT_ARTIFACT_SERVER_PORT: String(port) })
    spawnEnsure(one.project, env)
    spawnEnsure(two.project, env)
    const state = await waitForState(stateHome, (value) => value.roots.length === 4)
    const oneName = `${basename(one.project)}-reports`
    const twoName = `${basename(two.project)}-reports`
    expect((await rawRequest(port, `/${oneName}/one.txt`, `localhost:${port}`)).status).toBe(200)
    expect((await rawRequest(port, `/${twoName}/two.txt`, `localhost:${port}`)).status).toBe(200)
    expect(state.roots.map((root) => root.name)).toContain(oneName)
    expect(state.roots.map((root) => root.name)).toContain(twoName)
  })
})

describe('review decisions: filesystem roots and URLs', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('[A-01] adds stable hash suffixes when projects share a basename', async () => {
    const parentOne = temporaryDir('same-name-one')
    const parentTwo = temporaryDir('same-name-two')
    const projectOne = join(parentOne, 'project')
    const projectTwo = join(parentTwo, 'project')
    for (const project of [projectOne, projectTwo]) {
      mkdirSync(join(project, '.claude', 'reports'), { recursive: true })
      mkdirSync(join(project, '.claude', 'worktrees'), { recursive: true })
    }
    const stateHome = temporaryDir('same-name-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const common = { WT_ARTIFACT_SERVER_PORT: String(port) }
    spawnEnsure(projectOne, baseEnv(stateHome, { ...common, WT_ARTIFACT_SERVER_TEST_GIT_ROOT: projectOne }))
    spawnEnsure(projectTwo, baseEnv(stateHome, { ...common, WT_ARTIFACT_SERVER_TEST_GIT_ROOT: projectTwo }))
    const state = await waitForState(stateHome, (value) => value.roots.length === 4)
    const reportNames = state.roots.filter((root) => root.path.endsWith(join('.claude', 'reports'))).map((root) => root.name)
    expect(reportNames).toHaveLength(2)
    expect(new Set(reportNames).size).toBe(2)
    expect(reportNames).toContain('project-reports')
    expect(reportNames.filter((name) => /^project-reports-[0-9a-f]{6}$/.test(name))).toHaveLength(1)
  })
})

describe('review decisions: filesystem roots and URLs', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('[V2] keeps first-assigned mount URLs when projects join, leave, and rejoin', async () => {
    const { projectOne, projectTwo, reportOne } = twoProjectsWithOneReportEach()
    const stateHome = temporaryDir('stable-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const shutdownOne = join(stateHome, 'monitor-one.shutdown')
    const common = {
      WT_ARTIFACT_SERVER_PORT: String(port),
      WT_ARTIFACT_SERVER_TEST_SWEEP_DIAGNOSTIC: join(stateHome, 'sweep-diagnostic.jsonl'),
    }
    const monitorOne = spawnEnsure(projectOne, baseEnv(stateHome, {
      ...common, WT_ARTIFACT_SERVER_TEST_GIT_ROOT: projectOne,
      WT_ARTIFACT_SERVER_TEST_SHUTDOWN_FILE: shutdownOne,
    }))
    const first = await waitForState(stateHome, (state) => state.roots.length === 1)
    const firstName = first.roots[0]!.name
    const firstUrl = `${first.baseUrl}/${firstName}/one.txt`

    const monitorTwo = spawnEnsure(projectTwo, baseEnv(stateHome, { ...common, WT_ARTIFACT_SERVER_TEST_GIT_ROOT: projectTwo }))
    const joined = await waitForState(stateHome, (state) => state.roots.length === 2)
    const secondName = joined.roots.find((root) => root.path === join(projectTwo, '.claude', 'reports'))?.name
    expect(joined.roots.find((root) => root.path === join(projectOne, '.claude', 'reports'))?.name).toBe(firstName)
    expect(secondName).toBeTruthy()
    expect(secondName).not.toBe(firstName)

    await requestCleanMonitorStop(monitorOne, shutdownOne)
    await expectFirstProjectLeft(stateHome, { projectOne, projectTwo, firstName, secondName })

    spawnEnsure(projectOne, baseEnv(stateHome, { ...common, WT_ARTIFACT_SERVER_TEST_GIT_ROOT: projectOne }))
    await expectRejoinedNames(stateHome, { projectOne, projectTwo, firstName, secondName })
    expect(artifactUrl(reportOne, { env: baseEnv(stateHome) })).toBe(firstUrl)
    expect((await rawRequest(port, `/${secondName}/two.txt`, `localhost:${port}`)).status).toBe(200)
    await stopChild(monitorTwo)
  })
})

describe('review decisions: filesystem roots and URLs', () => {
  it.skipIf(process.platform === 'win32')('[E-01] refuses an insecure or foreign-owned state directory [POSIX mode-bit enforcement]', () => {
    const { project } = projectWithRoots('insecure-state')
    const stateHome = temporaryDir('insecure-state-home')
    const stateDir = join(stateHome, 'wt-artifact-server')
    mkdirSync(stateDir)
    chmodSync(stateDir, 0o777)
    const result = spawnSync(process.execPath, [ENSURE], { cwd: project, encoding: 'utf8', env: baseEnv(stateHome), timeout: HOOK_SPAWN_TIMEOUT_MS })
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/state directory.*writable|secure/i)
  }, CONTAINMENT_TEST_BUDGET_MS)
})

it('locks PATH-independent tailnet resolution, status and recovery', async () => {
  const file = fileURLToPath(new URL('./artifact-server-tailnet.selftest.mjs', import.meta.url))
  const child = spawn(process.execPath, ['--test', file], { stdio: ['ignore', 'pipe', 'pipe'] })
  children.add(child)
  const output = childOutput(child)
  const code = await new Promise((resolve) => child.once('close', resolve))
  expect(code, `${output.stdout()}\n${output.stderr()}`).toBe(0)
}, TAILNET_SELFTEST_BOUND_MS)

it.each(['', '  ', '.', undefined])('reports the missing hostname in a native partial result (%j)', (dnsName) => {
  const result = detectTailscale(48001, (_command: string, args: string[]) => {
    if (args[0] === 'ip') return '100.64.0.1\n'
    if (args[0] === 'status') return JSON.stringify({ Self: { DNSName: dnsName } })
    return 'No serve config'
  }, { platform: 'linux', wsl: false, env: {} })
  expect(result.ip).toBe('100.64.0.1')
  expect(result.dnsName).toBeNull()
  expect(result.remoteUrl).toBe('http://100.64.0.1:48001')
  expect(result.detection.status, 'an IP-only result must not claim hostname availability').toBe('unavailable')
  expect(result.detection.reason).toMatch(/hostname unavailable.*no DNS name/)
})

function tailscaleStub(mode: 'present' | 'https' | 'https-path' | 'https-port' | 'hijack' | 'no-tailnet' | 'absent', cwd: string) {
  const bin = temporaryDir(`tailscale-${mode}`)
  const serveStatus = mode === 'https'
    ? 'https://host.tailnet.ts.net\n|-- / proxy http://127.0.0.1:${process.env.WT_ARTIFACT_SERVER_PORT}\n'
    : mode === 'https-path'
      ? 'https://host.tailnet.ts.net\n|-- /reports proxy http://127.0.0.1:${process.env.WT_ARTIFACT_SERVER_PORT}\n'
      : mode === 'https-port'
        ? 'https://host.tailnet.ts.net:8443\n|-- / proxy http://127.0.0.1:${process.env.WT_ARTIFACT_SERVER_PORT}\n'
        : mode === 'hijack'
          ? 'https://host.tailnet.ts.net\n|-- / proxy http://127.0.0.1:9999\nhttps://other.tailnet.ts.net\n|-- / proxy http://127.0.0.1:${process.env.WT_ARTIFACT_SERVER_PORT}\n'
          : 'No serve config'
  // execFileSync cannot directly execute a Windows .cmd file. Every case pins Node as the real
  // executable and places its command scripts in the fixture cwd, preserving the Tailscale argv.
  // A spawned server runs from its state directory, so server-level cases pass that directory.
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  const failed = 'process.exitCode = 1\n'
  writeFileSync(join(cwd, 'ip'), mode === 'absent' ? failed : mode === 'no-tailnet' ? '' : "process.stdout.write('127.0.0.1\\n')\n")
  writeFileSync(join(cwd, 'status'), mode === 'absent' ? failed : "process.stdout.write(JSON.stringify({ Self: { DNSName: 'host.tailnet.ts.net.' } }))\n")
  writeFileSync(join(cwd, 'serve'), mode === 'absent' ? failed : `process.stdout.write(\`${serveStatus}\`)\n`)
  return {
    bin: realpathSync(bin),
    env: { WT_ARTIFACT_SERVER_TAILSCALE_BINARY: process.execPath },
  }
}

describe('owner decision 5: Tailscale access', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('parses the URL token from the captured Tailscale Serve header', () => {
    const served = [
      'https://desktop-ug8o6r2.tailc54ed8.ts.net (tailnet only)',
      '|-- /          proxy http://127.0.0.1:47375',
      '|-- /artifacts proxy http://127.0.0.1:48375',
    ].join('\n')

    expect(parseTailscaleServeUrl(served, 'desktop-ug8o6r2.tailc54ed8.ts.net', 48375))
      .toBe('https://desktop-ug8o6r2.tailc54ed8.ts.net/artifacts')
    expect(parseTailscaleServeUrl('https://% invalid\n|-- / proxy http://127.0.0.1:48375', 'desktop-ug8o6r2.tailc54ed8.ts.net', 48375))
      .toBeNull()
  })
})

describe('owner decision 5: Tailscale access', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('runs every Tailscale fixture through a real executable', () => {
    const cwd = temporaryDir('tailscale-windows-executable')
    const { env } = tailscaleStub('present', cwd)
    const result = spawnSync(env.WT_ARTIFACT_SERVER_TAILSCALE_BINARY, ['ip', '-4'], {
      cwd, encoding: 'utf8', env: { ...process.env, ...env },
    })
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe('127.0.0.1')
  })
})

describe('owner decision 5: Tailscale access', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('[B-02] accepts MagicDNS, rejects an evil Host, and reports the tailnet URL', async () => {
    const { project } = projectWithRoots('tailscale')
    const stateHome = temporaryDir('tailscale-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const { bin, env: tailscaleEnv } = tailscaleStub('present', serverStateDir(stateHome))
    spawnEnsure(project, baseEnv(stateHome, {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`, ...tailscaleEnv, WT_ARTIFACT_SERVER_PORT: String(port),
    }))
    const state = await waitForState(stateHome)
    expect(state.remoteUrl).toBe(`http://127.0.0.1:${port}`)
    expect(state.tailnetVia).toBe('native')
    expect(state.tailnetDetection).toEqual({ status: 'available', reason: null })
    expect((await rawRequest(port, '/__wt-artifact-server/health', 'host.tailnet.ts.net')).status).toBe(200)
    expect((await rawRequest(port, '/__wt-artifact-server/health', `127.0.0.1:${port}`, '127.0.0.1')).status).toBe(200)
    expect((await rawRequest(port, '/__wt-artifact-server/register?session=remote&roots=%5B%5D', 'host.tailnet.ts.net')).status).toBe(404)
    const refused = await rawRequest(port, '/__wt-artifact-server/health', 'evil.example')
    expect(refused.status).toBe(421)
    expect(refused.body).toContain('evil.example')
    expect(refused.body).toMatch(/not in the allow-list/i)
    expect(refused.body).not.toContain('host.tailnet.ts.net')
    expect(refused.body).not.toContain('127.0.0.1')
  })
})

describe('owner decision 5: Tailscale access', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('[B-02] sets remoteUrl to null when the stubbed tailscale binary is absent', async () => {
    const { project } = projectWithRoots('no-tailscale')
    const stateHome = temporaryDir('no-tailscale-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const { bin, env: tailscaleEnv } = tailscaleStub('absent', serverStateDir(stateHome))
    spawnEnsure(project, baseEnv(stateHome, {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`, ...tailscaleEnv, WT_ARTIFACT_SERVER_PORT: String(port),
    }))
    const state = await waitForState(stateHome)
    expect(state.remoteUrl).toBeNull()
    expect(state.tailnetDetection).toEqual({ status: 'unavailable', reason: expect.stringMatching(/configured tailscale binary failed after \d+ ms: exit=1/) })
    expect((await rawRequest(port, '/__wt-artifact-server/health', `localhost:${port}`)).status).toBe(200)
    const status = await runCli(['status'], baseEnv(stateHome))
    expect(status.stdout).toMatch(/tailnetDetection: unavailable.*configured tailscale binary failed.*exit=1/i)
  })
})

describe('owner decision 5: Tailscale access', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('reports the configured Tailscale timeout and measured elapsed time', async () => {
    const { project } = projectWithRoots('tailscale-timeout')
    const stateHome = temporaryDir('tailscale-timeout-state')
    const reservation = await reservePort()
    await closeServer(reservation.server)
    mkdirSync(serverStateDir(stateHome), { recursive: true, mode: 0o700 })
    writeFileSync(join(serverStateDir(stateHome), 'ip'), `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${HOOK_SPAWN_TIMEOUT_MS})\n`)
    const monitor = spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_TAILSCALE_BINARY: process.execPath,
      WT_ARTIFACT_SERVER_PORT: String(reservation.port),
    }))

    // The server runs the 5 s Tailscale command timeout before it listens, and the monitor's readiness
    // window is also 5 s, so the monitor can declare this server not-ready and retry while it is still
    // detecting. Wait on the monitor's own outcome, never a fixed deadline under that race.
    const state = await waitForState(stateHome, () => true, MONITORED_SERVER_STARTUP_CAP_MS, { monitor })
    expect(state.tailnetDetection).toEqual({
      status: 'unavailable',
      reason: expect.stringMatching(/configured tailscale binary failed after \d+ ms: exit=none, signal=SIGKILL, code=ETIMEDOUT, timeout=5000ms/),
    })
  }, MONITORED_SERVER_TEST_BOUND_MS)
})

describe('owner decision 5: Tailscale access', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('distinguishes a successful no-tailnet result from a failed lookup', async () => {
    const { project } = projectWithRoots('no-tailnet-result')
    const stateHome = temporaryDir('no-tailnet-result-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const { bin, env: tailscaleEnv } = tailscaleStub('no-tailnet', serverStateDir(stateHome))
    spawnEnsure(project, baseEnv(stateHome, { PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`, ...tailscaleEnv, WT_ARTIFACT_SERVER_PORT: String(port) }))
    const state = await waitForState(stateHome)
    expect(state.remoteUrl).toBeNull()
    expect(state.tailnetDetection).toEqual({ status: 'no-tailnet', reason: 'tailscale reported no IPv4 address' })
  })
})

describe('owner decision 5: Tailscale access', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('[B-02] uses the HTTPS MagicDNS URL only when the stub reports a matching Serve proxy', async () => {
    const { project, reports } = projectWithRoots('tailscale-https')
    const artifact = join(reports, 'phone.md')
    writeFileSync(artifact, '# Phone')
    const stateHome = temporaryDir('tailscale-https-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    const { bin, env: tailscaleEnv } = tailscaleStub('https', serverStateDir(stateHome))
    spawnEnsure(project, baseEnv(stateHome, {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`, ...tailscaleEnv, WT_ARTIFACT_SERVER_PORT: String(port),
    }))
    const state = await waitForState(stateHome, (value) => value.roots.length > 0)
    expect(state.remoteUrl).toBe('https://host.tailnet.ts.net')
    const remote = spawnSync(process.execPath, [SERVER, 'url', artifact, '--remote'], {
      encoding: 'utf8', env: baseEnv(stateHome),
    })
    expect(remote.status).toBe(0)
    expect(remote.stdout.trim()).toBe(`https://host.tailnet.ts.net/${basename(project)}-reports/phone.md`)
  })
})

describe('owner decision 5: Tailscale access', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('includes a path-mounted Serve mapping in the HTTPS artifact URL', async () => {
    const { project } = projectWithRoots('tailscale-https-path')
    const stateHome = temporaryDir('tailscale-https-path-state')
    const reservation = await reservePort()
    await closeServer(reservation.server)
    const { bin, env: tailscaleEnv } = tailscaleStub('https-path', serverStateDir(stateHome))
    spawnEnsure(project, baseEnv(stateHome, {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`, ...tailscaleEnv, WT_ARTIFACT_SERVER_PORT: String(reservation.port),
    }))
    const state = await waitForState(stateHome)
    expect(state.remoteUrl).toBe('https://host.tailnet.ts.net/reports')
  })
})

describe('owner decision 5: Tailscale access', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('preserves a non-default HTTPS port from the Serve mapping', async () => {
    const { project } = projectWithRoots('tailscale-https-port')
    const stateHome = temporaryDir('tailscale-https-port-state')
    const reservation = await reservePort()
    await closeServer(reservation.server)
    const { bin, env: tailscaleEnv } = tailscaleStub('https-port', serverStateDir(stateHome))
    spawnEnsure(project, baseEnv(stateHome, {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`, ...tailscaleEnv, WT_ARTIFACT_SERVER_PORT: String(reservation.port),
    }))
    const state = await waitForState(stateHome)
    expect(state.remoteUrl).toBe('https://host.tailnet.ts.net:8443')
  })
})

describe('owner decision 5: Tailscale access', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('does not claim a MagicDNS name whose mapping belongs to another service', async () => {
    const { project } = projectWithRoots('tailscale-hijack')
    const stateHome = temporaryDir('tailscale-hijack-state')
    const reservation = await reservePort()
    await closeServer(reservation.server)
    const { bin, env: tailscaleEnv } = tailscaleStub('hijack', serverStateDir(stateHome))
    spawnEnsure(project, baseEnv(stateHome, {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`, ...tailscaleEnv, WT_ARTIFACT_SERVER_PORT: String(reservation.port),
    }))
    const state = await waitForState(stateHome)
    expect(state.remoteUrl).toBe(`http://127.0.0.1:${reservation.port}`)
  })
})

// A Windows tailscale.exe reached from WSL, as shell stubs: `serve` prints `serveStatus`, `powershell.exe` resolves
// the executable and answers an Invoke-WebRequest check with `checkLine`, recording its arguments in `ps-args`.
// `failing` names one tailscale subcommand (`serve status`, `status --json`) that exits 1 instead of answering.
function wslInteropStub(serveStatus: string, checkLine = 'STATUS=200', failing = '') {
  const bin = temporaryDir('tailscale-wsl-bin')
  const windowsTailscale = join(bin, 'windows-tailscale.exe')
  writeFileSync(windowsTailscale, `#!/bin/sh\nif [ "$1 $2" = "${failing}" ]; then exit 1; fi\nif [ "$1 $2" = "ip -4" ]; then printf "127.0.0.2\\n"; exit 0; fi\nif [ "$1 $2" = "status --json" ]; then printf '{"Self":{"DNSName":"host.tailnet.ts.net."}}'; exit 0; fi\nif [ "$1 $2" = "serve status" ]; then printf '%s' "${serveStatus}"; exit 0; fi\nexit 1\n`)
  writeFileSync(join(bin, 'powershell.exe'), `#!/bin/sh\nfor arg in "$@"; do printf '%s\\n' "$arg"; done > ${JSON.stringify(join(bin, 'ps-args'))}\ncase "$*" in *Invoke-WebRequest*) printf '%s\\r\\n' ${JSON.stringify(checkLine)} ;; *) printf "C:\\\\Resolved\\\\tailscale.exe\\r\\n" ;; esac\n`)
  writeFileSync(join(bin, 'wslpath'), `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(windowsTailscale)}\n`)
  for (const file of readdirSync(bin)) chmodSync(join(bin, file), 0o755)
  return bin
}

// `configured` pins the Windows executable directly (as `Tailscale.EXE`) instead of resolving it through PowerShell.
async function startWslInteropServer(tag: string, serveStatus: (port: number) => string, options: { failing?: string, configured?: boolean } = {}) {
  const { project, reports } = projectWithRoots(tag)
  const artifact = join(reports, 'plan.html')
  writeFileSync(artifact, '<p>plan</p>')
  const stateHome = temporaryDir(`${tag}-state`)
  const reservation = await reservePort()
  await closeServer(reservation.server)
  const bin = wslInteropStub(serveStatus(reservation.port), 'STATUS=200', options.failing)
  let configured: string | undefined
  if (options.configured) {
    configured = join(bin, 'Tailscale.EXE')
    writeFileSync(configured, readFileSync(join(bin, 'windows-tailscale.exe')))
    chmodSync(configured, 0o755)
    rmSync(join(bin, 'powershell.exe'))
  }
  spawnEnsure(project, baseEnv(stateHome, {
    PATH: bin, WT_ARTIFACT_SERVER_TAILSCALE_BINARY: configured, WT_ARTIFACT_SERVER_PORT: String(reservation.port),
  }))
  const state = await waitForState(stateHome, (value) => value.roots.length > 0)
  return { artifact, stateHome, port: reservation.port, state }
}

describe('owner decision 5: Tailscale access', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it.skipIf(process.platform !== 'linux')('offers no URL under WSL interop without a serve route, and names the command that creates it', async () => {
    const { artifact, stateHome, port, state } = await startWslInteropServer('tailscale-wsl', () => 'No serve config')
    const route = `tailscale serve --bg --set-path /artifacts http://127.0.0.1:${port}`
    expect(state.remoteUrl).toBeNull()
    expect(state.tailnetVia).toBe('windows-interop')
    expect(state.tailnetDetection?.status).toBe('no-serve-route')
    expect(state.tailnetDetection?.reason).toContain(route)
    expect(state.tailnetDetection?.reason).toContain(`tailnet peers do not reach the WSL listener on 127.0.0.2:${port} without a Windows-side forward`)
    expect(state.tailnetDetection?.reason).toMatch(/, then restart the artifact server \(wt-artifact-server restart --force\)$/)
    const remote = await runCli(['url', artifact, '--remote'], baseEnv(stateHome))
    expect(remote.code).toBe(3)
    expect(remote.stdout).toBe('')
    expect(remote.stderr).toContain(route)
    const status = await runCli(['status'], baseEnv(stateHome))
    expect(status.stdout).toContain('tailnetVia: windows-interop')
  })
})

describe('owner decision 5: Tailscale access', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it.skipIf(process.platform !== 'linux')('keeps the HTTPS serve route under WSL interop without probing it from WSL', async () => {
    const { state } = await startWslInteropServer('tailscale-wsl-route',
      (port) => `https://host.tailnet.ts.net (tailnet only)\n|-- /artifacts proxy http://127.0.0.1:${port}\n`)
    expect(state.remoteUrl).toBe('https://host.tailnet.ts.net/artifacts')
    expect(state.tailnetVia).toBe('windows-interop')
    expect(state.tailnetDetection).toEqual({ status: 'available', reason: null })
  })
})

describe('owner decision 5: Tailscale access', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it.skipIf(process.platform !== 'linux')('classifies a configured Windows executable as Windows interop, whatever the case of .exe', async () => {
    const { state } = await startWslInteropServer('tailscale-wsl-configured', () => 'No serve config', { configured: true })
    expect(state.tailnetVia).toBe('windows-interop')
    expect(state.remoteUrl).toBeNull()
    expect(state.tailnetDetection?.status).toBe('no-serve-route')
  })
})

describe('owner decision 5: Tailscale access', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it.skipIf(process.platform !== 'linux')('offers no URL and no route advice under WSL interop when the serve or DNS status cannot be read', async () => {
    for (const { failing, reason } of [
      { failing: 'serve status', reason: 'could not read tailscale serve status (exit 1); no URL offered' },
      { failing: 'status --json', reason: 'could not read tailscale status --json (exit 1); no URL offered' },
    ]) {
      const { state } = await startWslInteropServer(`tailscale-wsl-unread-${failing.replace(/\W+/g, '-')}`, () => 'No serve config', { failing })
      expect(state.remoteUrl).toBeNull()
      expect(state.tailnetDetection).toEqual({ status: 'unavailable', reason })
    }
  })
})

// A configured Node tailscale stub whose `ip -4` answers an address this host does not own, so binding it fails.
function unownedAddressStub(cwd: string, serveStatus: string) {
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  writeFileSync(join(cwd, 'ip'), "process.stdout.write('192.0.2.1\\n')\n")
  writeFileSync(join(cwd, 'status'), "process.stdout.write(JSON.stringify({ Self: { DNSName: 'host.tailnet.ts.net.' } }))\n")
  writeFileSync(join(cwd, 'serve'), `process.stdout.write(${JSON.stringify(serveStatus)})\n`)
}

describe('owner decision 5: Tailscale access', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('keeps an HTTPS serve route when the tailnet address cannot be bound', async () => {
    const { project } = projectWithRoots('tailscale-unbound-https')
    const stateHome = temporaryDir('tailscale-unbound-https-state')
    const reservation = await reservePort()
    await closeServer(reservation.server)
    unownedAddressStub(serverStateDir(stateHome), `https://host.tailnet.ts.net\n|-- /artifacts proxy http://127.0.0.1:${reservation.port}\n`)
    spawnEnsure(project, baseEnv(stateHome, { WT_ARTIFACT_SERVER_PORT: String(reservation.port) }))
    const state = await waitForState(stateHome)
    expect(state.remoteUrl).toBe('https://host.tailnet.ts.net/artifacts')
    expect(state.tailnetDetection).toEqual({ status: 'available', reason: null })
  })
})

describe('owner decision 5: Tailscale access', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('drops the http tailnet URL, with its reason, when the tailnet address cannot be bound', async () => {
    const { project } = projectWithRoots('tailscale-unbound-http')
    const stateHome = temporaryDir('tailscale-unbound-http-state')
    const reservation = await reservePort()
    await closeServer(reservation.server)
    unownedAddressStub(serverStateDir(stateHome), 'No serve config')
    spawnEnsure(project, baseEnv(stateHome, { WT_ARTIFACT_SERVER_PORT: String(reservation.port) }))
    const state = await waitForState(stateHome)
    expect(state.remoteUrl).toBeNull()
    expect(state.tailnetDetection?.status).toBe('unavailable')
    expect(state.tailnetDetection?.reason).toContain(`could not listen on the tailnet address 192.0.2.1:${reservation.port}`)
  })
})

describe('owner decision 5: Tailscale access', () => {
  it('chooses the remote URL from the serve route, then the route the host can offer', () => {
    expect(chooseRemoteUrl({ httpsUrl: 'https://h.ts.net/artifacts', ip: '100.1.2.3', port: 48375, via: 'windows-interop' }))
      .toEqual({ remoteUrl: 'https://h.ts.net/artifacts', status: 'available', reason: null })
    expect(chooseRemoteUrl({ httpsUrl: 'https://h.ts.net', ip: '100.1.2.3', port: 48375, via: 'native' }))
      .toEqual({ remoteUrl: 'https://h.ts.net', status: 'available', reason: null })
    expect(chooseRemoteUrl({ httpsUrl: null, ip: '100.1.2.3', port: 48375, via: 'native' }))
      .toEqual({ remoteUrl: 'http://100.1.2.3:48375', status: 'available', reason: null })
    expect(chooseRemoteUrl({ httpsUrl: null, readError: 'tailscale serve status (ETIMEDOUT)', ip: '100.1.2.3', port: 48375, via: 'native' }))
      .toEqual({ remoteUrl: 'http://100.1.2.3:48375', status: 'available', reason: null })
    expect(chooseRemoteUrl({ httpsUrl: null, readError: 'tailscale serve status (ETIMEDOUT)', ip: '100.1.2.3', port: 48375, via: 'windows-interop' }))
      .toEqual({ remoteUrl: null, status: 'unavailable', reason: 'could not read tailscale serve status (ETIMEDOUT); no URL offered' })
    expect(chooseRemoteUrl({ httpsUrl: null, ip: '100.1.2.3', port: 48375, via: 'windows-interop' })).toEqual({
      remoteUrl: null,
      status: 'no-serve-route',
      reason: 'tailscale runs on Windows and has no serve route to this server; tailnet peers do not reach the WSL listener on 100.1.2.3:48375 without a Windows-side forward. ' +
        'Create the route: tailscale serve --bg --set-path /artifacts http://127.0.0.1:48375, then restart the artifact server (wt-artifact-server restart --force)',
    })
  })
})

describe('owner decision 5: Tailscale access', () => {
  it('quotes the checked URL as a PowerShell literal and reads the check result', () => {
    const script = windowsCheckScript("https://h.ts.net/a/it's\u2019.html", 8) as string
    expect(script).toContain("-Uri 'https://h.ts.net/a/it''s\u2019\u2019.html'")
    expect(script).toContain('-UseBasicParsing -TimeoutSec 8')
    expect(parseWindowsCheck('STATUS=200\r\n')).toEqual({ verdict: 'reachable', status: 200, from: 'windows' })
    expect(parseWindowsCheck('STATUS=404\r\n')).toEqual({ verdict: 'unreachable', reason: 'HTTP 404', from: 'windows' })
    expect(parseWindowsCheck('ERROR=The operation has timed out.\r\n')).toEqual({ verdict: 'unreachable', reason: 'The operation has timed out.', from: 'windows' })
    expect(parseWindowsCheck('')).toEqual({ verdict: 'unverified', reason: 'powershell.exe printed no check result' })
  })
})

// A published state whose remote URL is `remoteUrl`, pointing at a root holding one artifact; the tailscale
// binary is the Node stub configured in `cwd`, whose `ip -4` succeeds unless `tailscaleFails`. `tailnetVia`
// is recorded in the state when given, as a current server writes it.
function checkFixture(tag: string, remoteUrl: (port: number) => string | null, port: number, tailscaleFails = false, tailnetVia?: string) {
  const root = temporaryDir(`${tag}-root`)
  const artifact = join(root, 'plan.html')
  writeFileSync(artifact, '<p>plan</p>')
  const stateHome = temporaryDir(`${tag}-state`)
  mkdirSync(serverStateDir(stateHome), { recursive: true, mode: 0o700 })
  atomicWriteJson(statePath(stateHome), {
    version: 'x', pid: process.pid, port, baseUrl: `http://localhost:${port}`, remoteUrl: remoteUrl(port),
    roots: [{ name: 'reports', path: root }], startedAt: new Date().toISOString(), ...(tailnetVia ? { tailnetVia } : {}),
  })
  const cwd = temporaryDir(`${tag}-tailscale`)
  writeFileSync(join(cwd, 'ip'), tailscaleFails ? 'process.exitCode = 1\n' : "process.stdout.write('127.0.0.1\\n')\n")
  return { artifact, cwd, env: baseEnv(stateHome) }
}

async function answeringServer() {
  const server = createServer((_request, response) => { response.writeHead(200); response.end('ok') })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('listener has no TCP port')
  return { server, port: address.port }
}

describe.each(URL_HOSTS)('artifact URL tailnet-first handoff on a $platform host', (host) => {
  it('prints the tailnet URL by default when one exists', async () => {
    const f = await privateUrlFixture('https://fixture.example/artifacts', host)
    const result = await f.command(['url', f.artifact])
    expect(result.stdout).toBe('https://fixture.example/artifacts/reports/plan.html\n')
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
  })

  it('falls back to local with exactly one recorded-reason note', async () => {
    const f = await privateUrlFixture(null, host), file = f.file
    const state = JSON.parse(readFileSync(file, 'utf8')) as Discovery
    writeFileSync(file, JSON.stringify({ ...state, tailnetDetection: { status: 'no-tailnet', reason: 'tailscale reported no IPv4 address' } }))
    const result = await f.command(['url', f.artifact])
    expect(result.stdout).toBe('http://localhost:48001/reports/plan.html\n')
    expect(result.stderr).toBe('artifact server has no remote URL: tailscale reported no IPv4 address; printed the local URL\n')
    expect(result.code).toBe(0)
  })

  it('treats an empty recorded remote URL as absent and falls back to local', async () => {
    const f = await privateUrlFixture('', host)
    const result = await f.command(['url', f.artifact])
    expect(result.stdout).toBe('http://localhost:48001/reports/plan.html\n')
    expect(result.stderr).toBe('artifact server has no remote URL; printed the local URL\n')
    expect(result.code).toBe(0)
  })

  it('gives a generic fallback note for an older discovery state', async () => {
    const f = await privateUrlFixture(null, host)
    const result = await f.command(['url', f.artifact])
    expect(result.stderr).toBe('artifact server has no remote URL; printed the local URL\n')
    expect(result.stdout).toBe('http://localhost:48001/reports/plan.html\n')
    expect(result.code).toBe(0)
  })
})

describe.each(URL_HOSTS)('artifact URL explicit selection on a $platform host', (host) => {
  it('forces local without a fallback note when a tailnet URL exists', async () => {
    const f = await privateUrlFixture('https://fixture.example/artifacts', host)
    const result = await f.command(['url', f.artifact, '--local'])
    expect(result.stdout).toBe('http://localhost:48001/reports/plan.html\n')
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
  })

  it('refuses conflicting local and remote flags as usage', async () => {
    const f = await privateUrlFixture('https://fixture.example/artifacts', host)
    const result = await f.command(['url', f.artifact, '--remote', '--local'])
    expect(result.code).toBe(2)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe('usage: wt-artifact-server url <path> [--remote | --local] [--check]\n')
  })
})

describe('artifact URL default checks', () => {
  it('checks the printed default tailnet URL from the native tailscale host', async () => {
    const { server, port } = await answeringServer()
    try {
      const { artifact, cwd, env } = checkFixture('check-default-remote', (value) => `http://127.0.0.1:${value}`, port, false, 'native')
      const result = await runCli(['url', artifact, '--check'], env, cwd)
      expect(result.stdout).toBe(`http://127.0.0.1:${port}/reports/plan.html\n`)
      expect(result.stderr).toBe('check: reachable (HTTP 200, from native)\n')
      expect(result.code).toBe(0)
    } finally {
      await closeServer(server)
    }
  })

  it('checks the printed fallback URL locally after the exact fallback note', async () => {
    const { server, port } = await answeringServer()
    try {
      const { artifact, cwd, env } = checkFixture('check-default-fallback', () => null, port)
      const file = statePath(env.XDG_STATE_HOME ?? '')
      const state = JSON.parse(readFileSync(file, 'utf8')) as Discovery
      atomicWriteJson(file, { ...state, tailnetDetection: { status: 'no-tailnet', reason: 'tailscale reported no IPv4 address' } })
      const result = await runCli(['url', artifact, '--check'], env, cwd)
      expect(result.stdout).toBe(`http://localhost:${port}/reports/plan.html\n`)
      expect(result.stderr).toBe('artifact server has no remote URL: tailscale reported no IPv4 address; printed the local URL\ncheck: reachable (HTTP 200, from local)\n')
      expect(result.code).toBe(0)
    } finally {
      await closeServer(server)
    }
  })
})

describe('owner decision 5: Tailscale access', () => {
  it('reports a reachable remote URL from the native tailscale side with exit 0, the URL alone on stdout', async () => {
    const { server, port } = await answeringServer()
    try {
      const { artifact, cwd, env } = checkFixture('check-reachable', (value) => `http://127.0.0.1:${value}`, port)
      const result = await runCli(['url', artifact, '--remote', '--check'], env, cwd)
      expect(result.stdout).toBe(`http://127.0.0.1:${port}/reports/plan.html\n`)
      expect(result.stderr).toBe('check: reachable (HTTP 200, from native)\n')
      expect(result.code).toBe(0)
      const local = await runCli(['url', artifact, '--local', '--check'], env, cwd)
      expect(local.stdout).toBe(`http://localhost:${port}/reports/plan.html\n`)
      expect(local.stderr).toBe('check: reachable (HTTP 200, from local)\n')
      expect(local.code).toBe(0)
    } finally {
      await closeServer(server)
    }
  })
})

describe('owner decision 5: Tailscale access', () => {
  it('reports an unreachable remote URL with exit 4', async () => {
    const reservation = await reservePort()
    await closeServer(reservation.server)
    const { artifact, cwd, env } = checkFixture('check-unreachable', (value) => `http://127.0.0.1:${value}`, reservation.port)
    const result = await runCli(['url', artifact, '--remote', '--check'], env, cwd)
    expect(result.stdout).toBe(`http://127.0.0.1:${reservation.port}/reports/plan.html\n`)
    expect(result.stderr).toBe('check: unreachable (ECONNREFUSED, from native)\n')
    expect(result.code).toBe(4)
  })
})

describe('owner decision 5: Tailscale access', () => {
  it('reports an unverified check with exit 5 when tailscale cannot be reached, and keeps usage at exit 2', async () => {
    const { artifact, cwd, env } = checkFixture('check-unverified', () => 'https://host.tailnet.ts.net/artifacts', 48_001, true)
    const result = await runCli(['url', artifact, '--remote', '--check'], env, cwd)
    expect(result.stdout).toBe('https://host.tailnet.ts.net/artifacts/reports/plan.html\n')
    expect(result.stderr).toMatch(/^check: unverified \(could not determine where tailscale runs: configured tailscale binary failed after \d+ ms: exit=1/)
    expect(result.code).toBe(5)
    const usage = await runCli(['url', artifact, artifact, '--check'], env, cwd)
    expect(usage.code).toBe(2)
    expect(usage.stderr).toContain('[--check]')
  })
})

describe('owner decision 5: Tailscale access', () => {
  it('checks a remote URL through Windows PowerShell under WSL interop, passing the URL as a quoted literal', async () => {
    const url = 'https://host.tailnet.ts.net/artifacts/reports/plan.html'
    const { artifact, env } = checkFixture('check-windows', () => 'https://host.tailnet.ts.net/artifacts', 48_001, false, 'windows-interop')
    const bin = temporaryDir('check-windows-bin')
    const reachedFixture = wslCheckFixture(bin, env, 'STATUS=200')
    // Resolve an older state through explicit WSL/runner/filesystem seams, even on a non-WSL host.
    expect(await checkArtifactUrl(url, reachedFixture.options)).toEqual({ verdict: 'reachable', status: 200, from: 'windows' })
    expect(reachedFixture.commands).toEqual(['tailscale', 'tailscale.exe', 'powershell.exe', 'wslpath', '/fixture/tailscale.exe', 'powershell.exe'])
    expect(readdirSync(bin).some((name) => /^tailscale(?:\.exe)?$/i.test(name))).toBe(false)
    const reached = await runCli(['url', artifact, '--remote', '--check'], reachedFixture.env, bin)
    expect(reached.stdout).toBe('https://host.tailnet.ts.net/artifacts/reports/plan.html\n')
    expect(reached.stderr).toBe('check: reachable (HTTP 200, from windows)\n')
    expect(reached.code).toBe(0)
    const args = reachedFixture.args()
    expect(args).toContain("-Uri 'https://host.tailnet.ts.net/artifacts/reports/plan.html'")
    expect(args.split('\n').slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command'])
    const timedOutBin = temporaryDir('check-windows-timeout-bin')
    const failedFixture = wslCheckFixture(timedOutBin, env, 'ERROR=The operation has timed out.')
    expect(await checkArtifactUrl(url, failedFixture.options)).toEqual({ verdict: 'unreachable', reason: 'The operation has timed out.', from: 'windows' })
    const failed = await runCli(['url', artifact, '--remote', '--check'], failedFixture.env, timedOutBin)
    expect(failed.stdout).toBe(`${url}\n`)
    expect(failed.stderr).toBe('check: unreachable (The operation has timed out., from windows)\n')
    expect(failed.code).toBe(4)
  })
})

describe('owner decision 5: Tailscale access', () => {
  it.skipIf(process.platform !== 'linux')('checks from the side the server recorded, never from a fresh resolution', async () => {
    const recordedWindows = checkFixture('check-recorded-windows', () => 'https://host.tailnet.ts.net/artifacts', 48_001, false, 'windows-interop')
    const windowsBin = wslInteropStub('No serve config', 'STATUS=200')
    const viaWindows = await runCli(['url', recordedWindows.artifact, '--remote', '--check'], { ...recordedWindows.env, PATH: windowsBin }, recordedWindows.cwd)
    expect(viaWindows.stderr).toBe('check: reachable (HTTP 200, from windows)\n')
    expect(viaWindows.code).toBe(0)
    const { server, port } = await answeringServer()
    try {
      const recordedNative = checkFixture('check-recorded-native', (value) => `http://127.0.0.1:${value}`, port, false, 'native')
      const failingWindowsBin = wslInteropStub('No serve config', 'STATUS=503')
      const env = { ...recordedNative.env, PATH: failingWindowsBin, WT_ARTIFACT_SERVER_TAILSCALE_BINARY: undefined }
      const viaNative = await runCli(['url', recordedNative.artifact, '--remote', '--check'], env, recordedNative.cwd)
      expect(viaNative.stderr).toBe('check: reachable (HTTP 200, from native)\n')
      expect(viaNative.code).toBe(0)
    } finally {
      await closeServer(server)
    }
  })
})

describe('owner decision 5: Tailscale access', () => {
  it.skipIf(process.platform === 'win32')('reports an unverified check naming PowerShell when the recorded Windows side cannot be reached', async () => {
    const { artifact, cwd, env } = checkFixture('check-recorded-no-powershell', () => 'https://host.tailnet.ts.net/artifacts', 48_001, false, 'windows-interop')
    const result = await runCli(['url', artifact, '--remote', '--check'], { ...env, PATH: temporaryDir('no-powershell') }, cwd)
    expect(result.stderr).toMatch(/^check: unverified \(powershell\.exe did not complete the check \(/)
    expect(result.code).toBe(5)
  })
})

describe('owner decision 5: Tailscale access', () => {
  it('names the recorded detection reason when there is no remote URL, and stays generic for an older state', async () => {
    const { artifact, cwd, env } = checkFixture('no-remote-reason', () => null, 48_001)
    const older = await runCli(['url', artifact, '--remote'], env, cwd)
    expect(older.stderr).toBe('artifact server has no remote URL\n')
    expect(older.code).toBe(3)
    const statePathValue = statePath(env.XDG_STATE_HOME ?? '')
    const state = JSON.parse(readFileSync(statePathValue, 'utf8')) as Discovery
    atomicWriteJson(statePathValue, { ...state, tailnetDetection: { status: 'no-tailnet', reason: 'tailscale reported no IPv4 address' } })
    const recorded = await runCli(['url', artifact, '--remote', '--check'], env, cwd)
    expect(recorded.stderr).toBe('artifact server has no remote URL: tailscale reported no IPv4 address\n')
    expect(recorded.code).toBe(3)
  })
})

describe('review decisions: serving security matrix', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  registerCompleteBrowserDumpTests()
  registerExitedBrowserTest()
  registerBrowserSignalTests()
  registerBrowserExitTests()
  registerRichHtmlTest()
  registerServingSecurityTest()
  registerCanonicalRootTest()
  registerDeniedRootTests()
  registerDeadDiscoveryTest()
})

function registerCompleteBrowserDumpTests() {
  // Headless Chrome can print its complete --dump-dom serialization and then never exit. These fakes stand in for
  // that browser on every platform: the render must end on the dump itself, and a browser that never dumps must
  // fail with a message naming the render stage rather than leave the test to a bare runner timeout.
  it('ends a render on a complete DOM dump and stops a browser that never exits, helpers included', async () => {
    const helperPidFile = join(temporaryDir('fake-browser-helper'), 'helper.pid')
    // Ignores SIGTERM like a browser hung in its own shutdown, and keeps a helper process alive like a renderer.
    const browser = fakeBrowser([
      "import { spawn } from 'node:child_process'",
      "import { writeFileSync } from 'node:fs'",
      "process.on('SIGTERM', () => {})",
      "const helper = spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)\"], { stdio: 'ignore' })",
      `writeFileSync(${JSON.stringify(helperPidFile)}, String(helper.pid))`,
      "process.stdout.write('<html><head></head><body data-script=\"ran\"></body></html>\\n')",
      'setInterval(() => {}, 1000)',
    ].join('\n'))
    const signalsBefore = browserSignals
    const result = await renderInChrome('http://localhost/never-fetched', { browser, boundMs: HOOK_SPAWN_TIMEOUT_MS })
    expect(browserSignals - signalsBefore, 'the hung browser tree must be stopped after its complete dump').toBe(1)
    expect(result).toMatchObject({ completed: true, stoppedAfterDump: true, code: null })
    expect(result.stdout).toContain('data-script="ran"')
    const helperPid = Number(readFileSync(helperPidFile, 'utf8'))
    await waitFor(() => pidAlive(result.pid!) || pidAlive(helperPid) ? null : true)
  }, MONITORED_SERVER_TEST_BOUND_MS)

  it('accepts a complete dump when the render bound expires during the exit grace', async () => {
    const browser = fakeBrowser("process.stdout.write('<html><head></head><body data-script=\"ran\"></body></html>\\n'); setInterval(() => {}, 1000)\n")
    const result = await renderInChrome('http://localhost/never-fetched', { browser, boundMs: 5_000, exitGraceMs: 60_000 })
    expect(result).toMatchObject({ completed: true, stoppedAfterDump: true, code: null })
    await waitFor(() => pidAlive(result.pid!) ? null : true)
  }, CONTAINMENT_TEST_BUDGET_MS)
}

function fakeBrowser(source: string): BrowserCommand {
  const script = join(temporaryDir('fake-browser'), 'browser.mjs')
  writeFileSync(script, source)
  return { command: process.execPath, args: [script] }
}

function registerExitedBrowserTest() {
  it('never signals a browser that already exited, even when its output stays open', async (ctx) => {
    // On Windows the process the fake browser starts does not keep the inherited stdout pipe open after the browser
    // exits (cross-os run 36963718515: the render resolved on exit instead of reaching its bound), so this scenario
    // cannot be built there. The guard itself is platform-neutral; the direct stopBrowser locks below run everywhere.
    if (process.platform === 'win32') {
      ctx.skip('POSIX-only fixture: a grandchild holding the inherited stdout pipe open past its parent exit')
    }
    const holderPidFile = join(temporaryDir('fake-browser-holder'), 'holder.pid')
    // The browser exits at once without a dump; a process it started keeps its stdout open, so the render can only
    // end on its bound. Its group is the exited browser's pid: signalling it is what a reused pid would turn unsafe.
    const browser = fakeBrowser([
      "import { spawn } from 'node:child_process'",
      "import { writeFileSync } from 'node:fs'",
      "const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'ignore'] })",
      `writeFileSync(${JSON.stringify(holderPidFile)}, String(holder.pid))`,
      'process.exit(0)',
    ].join('\n'))
    const signalsBefore = browserSignals
    const holderPid = () => Number(readFileSync(holderPidFile, 'utf8'))
    try {
      await expect(renderInChrome('http://localhost/never-fetched', { browser, boundMs: 3_000 }))
        .rejects.toThrow(/no complete DOM for http:\/\/localhost\/never-fetched within 3000 ms \(stdout 0 bytes, browser exited, stdout still open\)/)
      expect(browserSignals).toBe(signalsBefore)
    } finally {
      try { process.kill(holderPid(), 'SIGKILL') } catch { /* already gone */ }
    }
  }, 20_000)
}

function registerBrowserSignalTests() {
  it('stopBrowser sends no signal to a browser process that has already exited', async () => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', detached: process.platform !== 'win32' })
    await new Promise<void>((resolve) => child.once('exit', () => resolve()))
    const signalsBefore = browserSignals
    stopBrowser(child)
    expect(browserSignals).toBe(signalsBefore)
  }, 20_000)

  it('stopBrowser signals a browser process that is still running', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: process.platform !== 'win32' })
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    const signalsBefore = browserSignals
    try {
      stopBrowser(child)
      expect(browserSignals).toBe(signalsBefore + 1)
      await exited
    } finally {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
    }
  }, BROWSER_CONTROL_TEST_BUDGET_MS)
}

function registerBrowserExitTests() {
  it('keeps the exit code of a browser that exits by itself after its dump', async () => {
    const browser = fakeBrowser("process.stdout.write('<html><head></head><body data-script=\"not-run\"></body></html>\\n', () => process.exit(0))\n")
    const result = await renderInChrome('http://localhost/never-fetched', { browser, boundMs: 10_000 })
    expect(result).toMatchObject({ completed: true, stoppedAfterDump: false, code: 0 })
    expect(result.stdout).toContain('data-script="not-run"')
  }, BROWSER_CONTROL_TEST_BUDGET_MS)

  it('names the render stage when a browser never produces a complete DOM', async () => {
    const browser = fakeBrowser("process.stdout.write('<html><head></head><body>'); setInterval(() => {}, 1000)\n")
    await expect(renderInChrome('http://localhost/never-fetched', { browser, boundMs: 1_500 }))
      .rejects.toThrow(/no complete DOM for http:\/\/localhost\/never-fetched within 1500 ms/)
  }, BROWSER_CONTROL_TEST_BUDGET_MS)
}

function registerRichHtmlTest() {
  it.skipIf(!CHROME)('runs only marked rich HTML scripts while Chrome blocks fetch and external images', async () => {
    const project = temporaryDir('rich-project')
    const root = temporaryDir('rich-root')
    const stateHome = temporaryDir('rich-state')
    // The sink listens on an ephemeral port, and artifact servers on this machine probe a run of ports for their own
    // health path while discovering each other. Only the two paths the PAGE asks for prove a leak.
    const sinkPaths: string[] = []
    const sink = createServer((request, response) => { sinkPaths.push(request.url ?? ''); response.end('reachable') })
    await new Promise<void>((resolve, reject) => {
      sink.once('error', reject)
      sink.listen(0, '127.0.0.1', resolve)
    })
    const sinkAddress = sink.address()
    if (!sinkAddress || typeof sinkAddress === 'string') throw new Error('sink has no port')
    const script = `<script>document.body.dataset.script='ran';Promise.all([fetch('http://127.0.0.1:${sinkAddress.port}/fetch').then(()=>document.body.dataset.fetch='allowed',()=>document.body.dataset.fetch='blocked'),new Promise(resolve=>{const image=new Image();image.onload=()=>{document.body.dataset.image='allowed';resolve()};image.onerror=()=>{document.body.dataset.image='blocked';resolve()};image.src='http://127.0.0.1:${sinkAddress.port}/image'})]).then(()=>document.documentElement.dataset.done='yes')</script>`
    writeFileSync(join(root, 'rich.html'), `<!-- wt-artifact-server: rich --><body data-script="not-run" data-fetch="pending" data-image="pending">${script}</body>`)
    writeFileSync(join(root, 'plain.html'), `<body data-script="not-run">${script}</body>`)
    const reservation = await reservePort()
    await closeServer(reservation.server)
    try {
      spawnEnsure(project, baseEnv(stateHome, {
        WT_ARTIFACT_SERVER_PORT: String(reservation.port), WT_ARTIFACT_SERVER_ROOTS: `artifacts=${root}`,
      }))
      await waitForState(stateHome, (state) => state.roots.length === 1, STATE_WAIT_MS)
      const renders = await Promise.allSettled([
        renderInChrome(`http://localhost:${reservation.port}/artifacts/rich.html`),
        renderInChrome(`http://localhost:${reservation.port}/artifacts/plain.html`),
      ])
      // Both renders' diagnoses are kept: a stall in one must not hide what the other saw.
      const [richRender, plainRender] = renders
      if (richRender.status === 'rejected' || plainRender.status === 'rejected') {
        throw new Error(renders.flatMap((render) => render.status === 'rejected' ? [String(render.reason)] : []).join('\n---\n'))
      }
      const rich = richRender.value
      const plain = plainRender.value
      expectRichHtmlIsolation(rich, plain, sinkPaths)
    } finally {
      // A probing artifact server or a stopped browser can leave a connection open; close() alone would wait on it.
      sink.closeAllConnections()
      await closeServer(sink)
    }
  // Real-host test. Ubuntu runs 36056224538 (old 20.299 s limit) and 36869769306 (30 s) timed out with no assertion
  // failing; the bound is now the sum of its named stages, so the next stall names the stage it happened in.
  }, SECURITY_MATRIX_TEST_BOUND_MS)
}

function expectRichHtmlIsolation(rich: RenderResult, plain: RenderResult, sinkPaths: string[]) {
  // A browser that exited on its own must have exited cleanly; one stopped after its complete dump has no code.
  expect(rich.completed, rich.stderr).toBe(true)
  expect(rich.stoppedAfterDump || rich.code === 0, rich.stderr).toBe(true)
  expect(rich.stdout).toContain('data-script="ran"')
  expect(rich.stdout).toContain('data-fetch="blocked"')
  expect(rich.stdout).toContain('data-image="blocked"')
  expect(rich.stdout).toContain('data-done="yes"')
  expect(plain.completed, plain.stderr).toBe(true)
  expect(plain.stoppedAfterDump || plain.code === 0, plain.stderr).toBe(true)
  expect(plain.stdout).toContain('data-script="not-run"')
  expect(plain.stdout).not.toContain('data-script="ran"')
  expect(sinkPaths.filter((path) => path === '/fetch' || path === '/image'), `sink saw: ${sinkPaths.join(', ')}`).toEqual([])
}

function registerServingSecurityTest() {
  it('[B-02][E-02][E-03] serves each type with CSP and rejects aliases, traversal, hosts, and methods', async () => {
    const project = temporaryDir('security-project')
    const root = temporaryDir('security-root')
    const outside = temporaryDir('security-outside')
    writeSecurityFixtures(root, outside)
    const stateHome = temporaryDir('security-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_ROOTS: `artifacts=${root}`,
    }))
    await waitForState(stateHome, (state) => state.roots.some((entry) => entry.name === 'artifacts'))

    await expectServedMarkdown(port)
    await expectServedTypes(port)
    await expectServedIndexAndHead(port)
    await expectServingRefusals(port)
  })
}

function writeSecurityFixtures(root: string, outside: string) {
  writeFileSync(join(root, 'report.md'), [
    '# Report',
    '',
    '| Method | Signature | Notes |',
    ':--- | :---: | ---:',
    '| `notice` | `left|right` | **bold** and [docs](https://example.com?a=1&b=2) |',
    '| escaped | left \\| right | <b>raw</b> |',
    '',
    'prose | remains',
    'not a separator',
    '',
    '<script>alert(1)</script>',
  ].join('\n'))
  mkdirSync(join(root, 'index'))
  writeFileSync(join(root, 'index', '&script;.txt'), 'index')
  writeFileSync(join(root, 'plain.txt'), '<b>text</b>')
  writeFileSync(join(root, 'events.log'), 'event')
  writeFileSync(join(root, 'data.json'), '{"ok":true}')
  writeFileSync(join(root, 'active.html'), '<script>top.location="https://evil.example"</script>')
  writeFileSync(join(root, 'active.svg'), '<svg><script>alert(1)</script></svg>')
  writeFileSync(join(root, 'blob.bin'), 'blob')
  writeFileSync(join(root, '.env'), 'secret')
  writeFileSync(join(root, '.ENV.PROD'), 'secret')
  mkdirSync(join(root, '.git'))
  writeFileSync(join(root, '.git', 'config'), 'secret')
  writeFileSync(join(root, 'id_ed25519.pub'), 'secret')
  symlinkSync(join(root, '.git'), join(root, 'git-alias'))
  symlinkSync(join(root, '.ENV.PROD'), join(root, 'env-alias'))
  symlinkSync(join(root, 'id_ed25519.pub'), join(root, 'key-alias'))
  writeFileSync(join(outside, 'outside.txt'), 'secret')
  symlinkSync(join(outside, 'outside.txt'), join(root, 'escape.txt'))
}

async function expectServedMarkdown(port: number) {
  const markdown = await rawRequest(port, '/artifacts/report.md', `localhost:${port}`)
  expect(markdown.status).toBe(200)
  expect(markdown.body).toContain('&lt;script&gt;')
  expect(markdown.body).not.toContain('<script>')
  expect(markdown.body.match(/<t[hd]>/g)).toHaveLength(9)
  expect(markdown.body).toContain('<div class="table-scroll"><table>')
  expect(markdown.body).toContain('<code>left|right</code>')
  expect(markdown.body).toContain('<td>left | right</td>')
  expect(markdown.body).toContain('<strong>bold</strong> and <a href="https://example.com?a=1&amp;b=2">docs</a>')
  expect(markdown.body).toContain('&lt;b&gt;raw&lt;/b&gt;')
  expect(markdown.body).not.toContain('&amp;lt;b&amp;gt;')
  expect(markdown.body).toContain('<p>prose | remains not a separator</p>')
  expect(markdown.body).toMatch(/\.table-scroll\{[^}]*overflow-x:auto/)
  expect(markdown.headers['content-security-policy']).toMatch(/default-src 'none'/)
}

async function expectServedTypes(port: number) {
  for (const file of ['plain.txt', 'events.log', 'data.json']) {
    const response = await rawRequest(port, `/artifacts/${file}`, `localhost:${port}`)
    expect(response.status, file).toBe(200)
    expect(response.headers['content-type'], file).toMatch(/^text\/html/)
    expect(response.headers['content-security-policy'], file).toMatch(/default-src 'none'/)
  }
  for (const file of ['active.html', 'active.svg', 'blob.bin']) {
    const response = await rawRequest(port, `/artifacts/${file}`, `localhost:${port}`)
    expect(response.status, file).toBe(200)
    expect(response.headers['content-security-policy'], file).toBe("sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'")
    expect(response.headers['x-content-type-options'], file).toBe('nosniff')
  }
}

async function expectServedIndexAndHead(port: number) {
  const index = await rawRequest(port, '/artifacts/index/', `localhost:${port}`)
  expect(index.status).toBe(200)
  expect(index.body).toContain('&amp;script;.txt')
  expect(index.body).not.toContain('<script>')
  expect(index.headers['content-security-policy']).toMatch(/default-src 'none'/)
  const head = await rawRequest(port, '/artifacts/report.md', `localhost:${port}`, '127.0.0.1', 'HEAD')
  expect(head.status).toBe(200)
  expect(head.body).toBe('')
  expect(Number(head.headers['content-length'])).toBeGreaterThan(0)
}

async function expectServingRefusals(port: number) {
  for (const file of ['.env', '.ENV.PROD', 'id_ed25519.pub', 'git-alias/config', 'env-alias', 'key-alias']) {
    expect((await rawRequest(port, `/artifacts/${file}`, `localhost:${port}`)).status, file).toBe(403)
  }
  expect((await rawRequest(port, '/artifacts/escape.txt', `localhost:${port}`)).status).toBe(403)
  for (const target of [
    '/artifacts/../outside.txt', '/artifacts/%2e%2e/outside.txt', '/artifacts/%252e%252e/outside.txt',
    '/artifacts/%2e%2e%2foutside.txt', '/artifacts/..%5coutside.txt', '/artifacts/%00.txt',
  ]) expect([403, 404]).toContain((await rawRequest(port, target, `localhost:${port}`)).status)
  expect((await rawRequest(port, '/artifacts/report.md', `localhost.evil.com:${port}`)).status).toBe(421)
  expect((await rawRequest(port, '/artifacts/report.md', '[::1]')).status).toBe(421)
  expect([400, 421]).toContain((await rawRequest(port, '/artifacts/report.md')).status)
  const post = await fetch(`http://127.0.0.1:${port}/artifacts/report.md`, {
    method: 'POST', headers: { Host: `localhost:${port}` },
  })
  expect(post.status).toBe(405)
  expect(post.headers.get('access-control-allow-origin')).toBeNull()
}

function registerCanonicalRootTest() {
  it('[E-01][E-02] pins canonical roots and applies deny policy per registration', async () => {
    const project = temporaryDir('pin-project')
    const rootA = temporaryDir('policy-a')
    const rootB = temporaryDir('policy-b')
    writeFileSync(join(rootA, 'blocked-a'), 'a')
    writeFileSync(join(rootA, 'blocked-b'), 'a')
    writeFileSync(join(rootB, 'blocked-a'), 'b')
    writeFileSync(join(rootB, 'blocked-b'), 'b')
    const stateHome = temporaryDir('pin-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_ROOTS: `a=${rootA}`, WT_ARTIFACT_SERVER_DENY: 'blocked-a',
    }))
    spawnEnsure(project, baseEnv(stateHome, {
      WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_ROOTS: `b=${rootB}`, WT_ARTIFACT_SERVER_DENY: 'blocked-b',
    }))
    await waitForState(stateHome, (state) => state.roots.length === 2)
    // Discovery is written before the HTTP handler necessarily observes the same registration sweep.
    await waitFor(async () => {
      const statuses = await Promise.all([
        rawRequest(port, '/a/blocked-a', `localhost:${port}`), rawRequest(port, '/a/blocked-b', `localhost:${port}`),
        rawRequest(port, '/b/blocked-a', `localhost:${port}`), rawRequest(port, '/b/blocked-b', `localhost:${port}`),
      ])
      return statuses.map((response) => response.status).join(',') === '403,200,200,403' ? true : null
    }, HOOK_SPAWN_TIMEOUT_MS)
    expect((await rawRequest(port, '/a/blocked-a', `localhost:${port}`)).status).toBe(403)
    expect((await rawRequest(port, '/a/blocked-b', `localhost:${port}`)).status).toBe(200)
    expect((await rawRequest(port, '/b/blocked-a', `localhost:${port}`)).status).toBe(200)
    expect((await rawRequest(port, '/b/blocked-b', `localhost:${port}`)).status).toBe(403)

    const moved = `${rootA}-moved`
    renameSync(rootA, moved)
    symlinkSync(rootB, rootA)
    expect((await rawRequest(port, '/a/blocked-b', `localhost:${port}`)).status).toBe(403)
  }, CANONICAL_ROOT_TEST_BUDGET_MS)
}

function registerDeniedRootTests() {
  it('[E-02] rejects a root whose own canonical basename is denied', async () => {
    const project = temporaryDir('denied-root-project')
    const parent = temporaryDir('denied-root-parent')
    const root = join(parent, '.git')
    mkdirSync(root)
    writeFileSync(join(root, 'config'), 'secret')
    const stateHome = temporaryDir('denied-root-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    spawnEnsure(project, baseEnv(stateHome, { WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_ROOTS: `hidden=${root}` }))
    await waitForState(stateHome, (state) => state.roots.length === 1)
    expect((await rawRequest(port, '/hidden/config', `localhost:${port}`)).status).toBe(403)
  })

  it('[MISSED] returns 400 for malformed URLs and survives handler exceptions', async () => {
    const { project } = projectWithRoots('malformed')
    const stateHome = temporaryDir('malformed-state')
    const reservation = await reservePort()
    const port = reservation.port
    await closeServer(reservation.server)
    spawnEnsure(project, baseEnv(stateHome, { WT_ARTIFACT_SERVER_PORT: String(port) }))
    await waitForState(stateHome)
    expect((await rawRequest(port, '//[', `localhost:${port}`)).status).toBe(400)
    expect((await rawRequest(port, '/__wt-artifact-server/health', `localhost:${port}`)).status).toBe(200)
  })
}

function registerDeadDiscoveryTest() {
  it('[V4] returns null for discovery that differs from a live state only by a dead PID', () => {
    const artifact = join(temporaryDir('discovery-file'), 'report.md')
    writeFileSync(artifact, '# report')
    const stateHome = temporaryDir('discovery-absent')
    const env = baseEnv(stateHome)
    expect(artifactUrl(artifact, { env })).toBeNull()
    const absent = spawnSync(process.execPath, [SERVER, 'url', artifact], { encoding: 'utf8', env })
    expect(absent.status).toBe(3)
    mkdirSync(join(stateHome, 'wt-artifact-server'), { recursive: true })
    const discovery = {
      version: 'x', pid: process.pid, port: 48_001, baseUrl: 'http://localhost:48001', remoteUrl: null,
      roots: [{ name: 'reports', path: join(artifact, '..') }], startedAt: new Date().toISOString(),
    }
    writeFileSync(statePath(stateHome), JSON.stringify(discovery), { mode: 0o600 })
    chmodSync(statePath(stateHome), 0o600)
    expect(artifactUrl(artifact, { env })).toBe('http://localhost:48001/reports/report.md')
    writeFileSync(statePath(stateHome), JSON.stringify({ ...discovery, pid: 999_999 }))
    expect(artifactUrl(artifact, { env })).toBeNull()
    const stale = spawnSync(process.execPath, [SERVER, 'url', artifact], { encoding: 'utf8', env })
    expect(stale.status).toBe(3)
  })
}
