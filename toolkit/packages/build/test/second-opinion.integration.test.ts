// Integration: real process-family cleanup, sandbox adapters, CLI activation and host filesystem identities require the host.
import { spawn, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { once } from 'node:events'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { canonicalPath } from './helpers/canonical-path.js'
// @ts-expect-error JavaScript fixture helper
import { cleanupFixtureResources } from '../../../test-support/second-opinion-cleanup.mjs'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { createSecondOpinionDependencies, listProcessRelationships, listProcessTable, requestNamedPaths, runSecondOpinion } from '../../../../plugin/bin/lib/second-opinion-core.mjs'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { createHostAdapter } from '../../../../plugin/bin/lib/host/adapter.mjs'
// @ts-expect-error shipped JavaScript host module
import { cleanupProcessSnapshotOptions } from '../../../../plugin/bin/lib/host/process-snapshot-budget.mjs'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { LaneSandboxRefusal, laneSandboxReadRemedyAllowed, laneWritableForLaunch, resolveLaneSandbox } from '../../../../plugin/bin/lib/host/lane-sandbox.mjs'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { quoteRemedyWord } from '../../../../plugin/bin/lib/remedy-quote.mjs'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { requestDirectoryNote, requestPathRefusal } from '../../../../plugin/bin/lib/host/second-opinion-request-paths.mjs'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { laneHostStateRoot } from '../../../../plugin/bin/lib/host/lane-host-dir.mjs'

const CLI = resolve(__dirname, '../../../../plugin/bin/wt-second-opinion.mjs')
const isPlannerGit = (file: string) => file.endsWith('/git') && existsSync(file)
it('binds admitted Astra execution to the snapshot and sends the already scanned prompt', async () => {
  const f = fixture(true)
  const executionRepo = join(f.repo, 'snapshot'); mkdirSync(executionRepo)
  const sandbox = vi.fn((options: { cwd: string, args: string[] }) => { expect(options.cwd).toBe(executionRepo); throw new LaneSandboxRefusal('sealed before spawn') })
  const adapter = { platform: 'linux', createCodexBrokerOwnership: (env: unknown) => ({ env, stop: vi.fn(), capture: vi.fn() }) }
  const deps = createSecondOpinionDependencies(adapter, { resolveSandbox: sandbox })
  deps.resolveCodexCompanion = () => '/sealed/scripts/codex-companion.mjs'
  await runSecondOpinion({ ...f.options, repo: executionRepo, originalRepo: f.repo, route: 'astra', requestText: 'already scanned prompt', requestRendered: true }, deps, f.env)
  expect(sandbox).toHaveBeenCalledWith(expect.objectContaining({ cwd: executionRepo, readonlyCwd: true }))
  expect(sandbox.mock.calls[0]![0]).toMatchObject({ args: expect.arrayContaining(['already scanned prompt']) })
})

it('resolves the admitted Opus SDK from the original repository and executes its scanned prompt in the snapshot', async () => {
  const f = fixture(false)
  const executionRepo = join(f.repo, 'snapshot'); mkdirSync(executionRepo)
  const query = vi.fn(async function* () { yield { type: 'result', result: 'sealed answer' } })
  const deps = dependencies({ resolveSdkQuery: vi.fn(() => query) })
  expect(await runSecondOpinion({ ...f.options, repo: executionRepo, originalRepo: f.repo, route: 'opus', requestText: 'already scanned prompt', requestRendered: true }, deps, f.env)).toBe(0)
  expect(deps.resolveSdkQuery).toHaveBeenCalledWith(f.repo, f.env)
  expect(query).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'already scanned prompt', options: expect.objectContaining({ cwd: executionRepo }) }))
})
const roots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await reapFixtureProcesses()
}, 30_000)

// The CLI resolves an admission policy from these variables BEFORE the fixture's settings.json
// (plugin/bin/lib/plugin-options.mjs, resolveWorkflowToolboxOption -> admissionResolution), so a host that
// exports one (a Claude Code settings `env` block does) would run the fixture companion in a read-only
// snapshot. They are deleted, never blanked: a defined empty value refuses (wt-second-opinion.mjs usage).
const { ADMISSION_OPTIONS } = await import(pathToFileURL(resolve(__dirname, '../../../../plugin/bin/lib/host/admission-options.mjs')).href) as { ADMISSION_OPTIONS: Record<string, string> }
const HOST_ADMISSION_KEYS = Object.keys(ADMISSION_OPTIONS).flatMap((key) => [key, `${key}_TIMEOUT_MS`])

function cliEnv(fixtureEnv: Record<string, string>) {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of HOST_ADMISSION_KEYS) delete env[key]
  return { ...env, ...fixtureEnv }
}

// Every process a detached-broker fixture starts names its fixture root on its command line (the fake
// app-server carries it as an argument), so teardown can stop them even when the test failed before it
// learned their PIDs. A host without a process table fails the teardown legibly instead of leaking.
const fixtureMarkers: string[] = []
function reapFixtureProcesses() {
  const markers = fixtureMarkers.splice(0)
  return cleanupFixtureResources({ markers, roots: roots.splice(0), selfPid: process.pid,
    list: () => markers.length ? listProcessTable(createHostAdapter({ platform: process.platform }), cleanupProcessSnapshotOptions()) : { supported: true, processes: [] },
    kill: stopFixturePid,
    remove: (root: string) => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
  })
}

async function stopFixturePid(pid: number) {
  process.kill(pid, 'SIGKILL')
  const deadline = performance.now() + 5_000
  while (processExists(pid)) {
    if (performance.now() >= deadline) throw Error(`fixture pid ${pid} remained alive after SIGKILL`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

function windowsTimeoutHarness(f: ReturnType<typeof detachedBrokerFixture>) {
  const adapterUrl = pathToFileURL(resolve(__dirname, '../../../../plugin/bin/lib/host/adapter.mjs')).href
  const coreUrl = pathToFileURL(resolve(__dirname, '../../../../plugin/bin/lib/second-opinion-core.mjs')).href
  return [
    `import { createHostAdapter } from ${JSON.stringify(adapterUrl)}`,
    `import { createSecondOpinionDependencies, runSecondOpinion } from ${JSON.stringify(coreUrl)}`,
    'const native = createHostAdapter(); const starts = new Map(); const ended = new Set(); let first = true; let elapsed = 0',
    'const adapter = createHostAdapter({ platform: "win32", invoke: { now: () => elapsed,',
    'run: (_command, _args, { timeout }) => { if (first) { first = false; elapsed += timeout; console.log("Windows listing attempt 1: ETIMEDOUT"); return { status: null, error: { code: "ETIMEDOUT" } } }',
    'const table = native.readProcessSnapshot(); if (!table.supported) throw Error(table.reason);',
    'return { status: 0, stdout: table.processes.filter(p => !ended.has(p.pid)).map(p => { const key = `${p.pid}:${p.startIdentity}`; if (!starts.has(key)) starts.set(key, Math.round(p.startTime)); return `${p.pid} ${p.ppid} ${p.elapsedMs} ${starts.get(key)} ${p.command}` }).join("\\n") } },',
    'killTree: pid => { const table = native.readProcessSnapshot(); const family = new Set([pid]); let size; do { size = family.size; for (const p of table.processes) if (family.has(p.ppid)) family.add(p.pid) } while (size !== family.size);',
    'for (const p of [...family].reverse()) { try { process.kill(p, "SIGKILL"); ended.add(p) } catch (e) { if (e.code !== "ESRCH") throw e } } return { status: "ended" } } } })',
    'const own = adapter.createCodexBrokerOwnership; adapter.createCodexBrokerOwnership = env => { const o = own(env); o.capture = () => null; return o }',
    `process.exitCode = await runSecondOpinion(${JSON.stringify({ ...f.options, route: 'astra' })}, createSecondOpinionDependencies(adapter), process.env)`,
  ].join('\n')
}

it.skipIf(process.platform !== 'linux').each([undefined, '15s'])('real second-opinion run cleans up after the Windows stand-in listing times out once (retry setting %s)', (setting) => {
  const f = detachedBrokerFixture('fast')
  const harness = join(f.repo, 'windows-timeout.mjs')
  writeFileSync(harness, windowsTimeoutHarness(f))
  const result = spawnSync(process.execPath, [harness], { env: { ...cliEnv(f.env), HOME: f.home, WT_PROCESS_CLEANUP_TIMEOUT_MS: setting }, encoding: 'utf8', timeout: 20_000 })
  const output = readFileSync(f.out, 'utf8')
  process.stdout.write(`${result.stdout}${output}`)
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('Windows listing attempt 1: ETIMEDOUT')
  expect(result.stderr.includes('WT_PROCESS_CLEANUP_TIMEOUT_MS: "15s"')).toBe(setting === '15s')
  expect(output).toMatch(/stopped broker\/app-server process family pid \d+ started by this call/)
  const { appPid, brokerPid } = detachedPids(f)
  expect(waitFor(() => !processExists(appPid) && !processExists(brokerPid))).toBe(true)
})

function fixture(consented: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'wt-second-opinion-'))
  roots.push(root)
  const repo = join(root, 'repo')
  const config = join(root, 'config')
  const home = join(root, 'home')
  mkdirSync(repo)
  mkdirSync(config)
  mkdirSync(home)
  writeFileSync(join(config, 'settings.json'), JSON.stringify({
    pluginConfigs: {
      'workflow-toolbox@test': { options: { executor_lane_consent: consented } },
    },
  }))
  const request = join(root, 'request.md')
  const out = join(root, 'answer.log')
  writeFileSync(request, 'Question with facts and sources.')
  return {
    repo,
    home,
    request,
    out,
    env: { CLAUDE_CONFIG_DIR: config },
    options: { request, out, repo, effort: 'medium' },
  }
}

// Skipped on win32 because the product never runs this check there. The request-path check runs only for a
// bwrap plan (plugin/bin/lib/second-opinion-core.mjs:89), and a non-Linux host always gets the 'none' plan
// (plugin/bin/lib/host/lane-sandbox.mjs:551, :488), announced on stderr as "lane sandbox: none (bubblewrap
// sandbox is Linux-only ...)" (lane-sandbox.mjs:1074). An unsandboxed reviewer reads a named file directly, so
// there is nothing to refuse. These cases inject the bwrap plan but name real temp files, which on Windows are
// C:\ paths the POSIX extractor is not built to read.
const REQUEST_PATH_CHECK_UNREACHABLE_ON_WIN32 = process.platform === 'win32'

const BROKER_SEEN_MARKER = 'broker-seen-by-parent'

// Source of `publish(name, value)` for the fixture processes. writeFileSync creates the file empty and
// fills it in a second step, so a reader that waits for the name could read nothing and take it for pid
// 0. Renaming a finished file gives the name to complete content only.
const PUBLISH_SOURCE = 'const publish = (name, value) => { const file = join(process.cwd(), name); writeFileSync(`${file}.partial`, String(value)); renameSync(`${file}.partial`, file) }'

// The ownership tests below read broker PIDs the fake companion writes from inside its process, so
// they run the UNSANDBOXED path (macOS, Windows, no bwrap); inside the sandbox those would be
// namespace PIDs. The sandboxed end of the family is locked by the namespace test further down.
// 'fast' is a companion that records its broker in broker.json (as the real one does once the broker is
// ready) and exits at once, before any parent snapshot has had a chance to see the broker.
function companionEnd(mode: 'hang' | 'normal' | 'error' | 'fast') {
  if (mode === 'fast') {
    return [
      "publish('companion.pid', process.pid)",
      "const ready = setInterval(() => { if (!existsSync(join(process.cwd(), 'app-server.pid'))) return; clearInterval(ready); mkdirSync(stateDir, { recursive: true }); writeFileSync(join(stateDir, 'broker.json'), JSON.stringify({ pid: child.pid })); console.error('[codex] Turn completed.'); console.log('fake astra answer'); process.exit(0) }, 5)",
    ]
  }
  return [
    `setTimeout(() => { mkdirSync(stateDir, { recursive: true }); writeFileSync(join(stateDir, 'broker.json'), JSON.stringify({ pid: child.pid })) }, 1500)`,
    // A finishing companion ends only once the parent's process snapshot has SEEN the broker and its
    // app-server (the harness below drops BROKER_SEEN_MARKER): ownership captures the broker only
    // while the companion lives, so a fixed 100 ms lifetime raced a slow `ps` on loaded macOS runners.
    mode === 'hang'
      ? 'setInterval(() => {}, 1000)'
      : `const until = Date.now() + 10_000; const tick = setInterval(() => { if (existsSync(join(process.cwd(), ${JSON.stringify(BROKER_SEEN_MARKER)})) || Date.now() > until) { clearInterval(tick); console.error('[codex] Turn ${mode === 'normal' ? 'completed' : 'failed'}.'); console.log('fake astra answer'); process.exit(${mode === 'normal' ? 0 : 7}) } }, 10)`,
  ]
}

function detachedBrokerFixture(mode: 'hang' | 'normal' | 'error' | 'fast' = 'hang', sandbox = 'off') {
  const fixtureBase = fixture(true)
  const f = { ...fixtureBase, env: { ...fixtureBase.env, WT_LANE_SANDBOX: sandbox } }
  const companionDir = join(f.env.CLAUDE_CONFIG_DIR, 'plugins', 'cache', 'openai-codex', 'codex', '1.0.0', 'scripts')
  const appPidFile = join(f.repo, 'app-server.pid')
  const brokerPidFile = join(f.repo, 'broker.pid')
  const marker = join(f.repo, '..')
  fixtureMarkers.push(marker)
  mkdirSync(companionDir, { recursive: true })
  writeFileSync(join(companionDir, 'app-server-broker.mjs'), [
    "import { spawn } from 'node:child_process'",
    "import { renameSync, writeFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    PUBLISH_SOURCE,
    `const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'app-server', ${JSON.stringify(marker)}], { stdio: 'ignore' })`,
    "publish('app-server.pid', child.pid)",
    "process.on('SIGTERM', () => { child.kill('SIGTERM'); process.exit(0) })",
    'setInterval(() => {}, 1000)',
  ].join('\n'))
  writeFileSync(join(companionDir, 'codex-companion.mjs'), [
    "import { spawn } from 'node:child_process'",
    "import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    PUBLISH_SOURCE,
    "const child = spawn(process.execPath, [join(import.meta.dirname, 'app-server-broker.mjs')], { detached: true, stdio: 'ignore' })",
    'child.unref()',
    "publish('broker.pid', child.pid)",
    "const stateDir = join(process.env.CLAUDE_PLUGIN_DATA, 'state', 'fixture')",
    ...companionEnd(mode),
  ].join('\n'))
  return { ...f, companionDir, appPidFile, brokerPidFile }
}

// Pins the sandbox decision so an exact-output assertion does not depend on this host's bubblewrap.
const noSandbox = () => ({ kind: 'none', line: 'lane sandbox: none (pinned by the test)', wrap: (bin: string, args: string[]) => [bin, args] })
// A sandboxed companion that succeeded: its answer on stdout, the end of the provider's turn on stderr.
const completedCompanion = (answer: string) => [process.execPath, ['-e', `process.stdout.write(${JSON.stringify(`${answer}\n`)}); process.stderr.write('[codex] Turn completed.\\n')`]]

function lines(file: string) {
  return readFileSync(file, 'utf8').trimEnd().split(/\r?\n/)
}

// Settles on the first true observation, on a monotonic clock. Re-evaluating the check after the
// loop let one later false reading overturn a condition already observed as met.
function waitFor(check: () => boolean, timeoutMs = 5_000) {
  const deadline = performance.now() + timeoutMs
  for (;;) {
    if (check()) return true
    if (performance.now() >= deadline) return false
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
  }
}

function readPid(file: string) {
  const text = readFileSync(file, 'utf8')
  if (!/^[1-9]\d*$/.test(text)) throw new Error(`${file} holds no process id: ${JSON.stringify(text)}`)
  return Number(text)
}

// The broker and its companion publish their files from two processes, in no fixed order: neither file
// says anything about the other, so both are awaited.
function detachedPids(f: { appPidFile: string, brokerPidFile: string }) {
  expect(waitFor(() => existsSync(f.appPidFile) && existsSync(f.brokerPidFile))).toBe(true)
  return { appPid: readPid(f.appPidFile), brokerPid: readPid(f.brokerPidFile) }
}

// A liveness probe signals the process, then reads its scheduler state when the host can: from
// procfs on Linux, from ps on other POSIX hosts. Without a state reader (Windows) signal zero decides.
type LivenessProbe = { signal: (pid: number) => void, readState?: ((pid: number) => string) | undefined }

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code
const missingProcess = (pid: number) => Object.assign(new Error(`no process ${pid}`), { code: 'ESRCH' })

// The state is the field after the command name, which may itself hold spaces or parentheses.
function procfsState(stat: string) {
  const state = /^\d+ \(.*\) (\S) /s.exec(stat)?.[1]
  if (!state) throw new Error(`unreadable procfs stat line: ${stat}`)
  return state
}

function psState(pid: number) {
  const result = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' })
  if (result.error) throw result.error
  const state = result.stdout.trim()
  if (state) return state
  if (result.status === 1) throw missingProcess(pid)
  throw new Error(`ps -o stat= -p ${pid} exited ${result.status} without a state`)
}

const procfsReader = (pid: number) => procfsState(readFileSync(`/proc/${pid}/stat`, 'utf8'))

function hostStateReader(platform: NodeJS.Platform, procfs: boolean) {
  if (procfs) return procfsReader
  return platform === 'win32' ? undefined : psState
}

const hostLiveness: LivenessProbe = {
  signal: (pid) => { process.kill(pid, 0) },
  readState: hostStateReader(process.platform, existsSync('/proc/self/stat')),
}

// The answer of the signal alone: a process of another user is alive but refuses it.
function signalAnswer(pid: number, probe: LivenessProbe) {
  try { probe.signal(pid) } catch (error) {
    if (errorCode(error) === 'EPERM') return 'alive'
    if (errorCode(error) === 'ESRCH') return 'gone'
    throw error
  }
  return 'delivered'
}

// Only a probe error that names a missing process reads as gone; any other error is rethrown, so a
// failing probe can never pass for a stopped process. An exited process passes through zombie (Z)
// and then exit-dead (X, x on old kernels) while it is reaped, and can vanish between the signal and
// the state read: each of these means the process is gone. Signal zero alone cannot see a zombie.
// A state reader that finds no process decides nothing alone, because ps also exits 1 without output when
// it fails: the process is gone only once it can no longer be signalled either. Zero and negative
// numbers address process groups, never one process.
function processExists(pid: number, probe: LivenessProbe = hostLiveness): boolean {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`not a process id: ${pid}`)
  const answer = signalAnswer(pid, probe)
  if (answer !== 'delivered') return answer === 'alive'
  if (!probe.readState) return true
  let state: string
  try { state = probe.readState(pid) } catch (error) {
    if (['ENOENT', 'ESRCH'].includes(errorCode(error) ?? '')) return processExists(pid, { signal: probe.signal })
    throw error
  }
  return !/^[ZXx]/.test(state)
}

// Model a descheduled launcher without burning host CPU or sleeping. Resume is unconditional on
// the next test-worker turn: a synchronous liveness poll starves it, whereas awaiting exit yields.
function pauseLauncher(pid: number) {
  process.kill(pid, 'SIGSTOP')
  return setImmediate(() => { try { process.kill(pid, 'SIGCONT') } catch { /* The launcher may already have exited. */ } })
}

function dependencies(overrides: Record<string, unknown> = {}) {
  return {
    resolveCodexCompanion: vi.fn(() => '/fake/codex-companion.mjs'),
    runCodex: vi.fn(codexAnswer),
    resolveSdkQuery: vi.fn(() => async function* () {
      yield { type: 'result', subtype: 'success', is_error: false, result: 'opus answer' }
    }),
    ...overrides,
  }
}

  // What the host keeps from each candidate list: the first spelling that exists.
{
  function stopBrokerPid(brokerPid: number) {
    if (brokerPid && processExists(brokerPid)) {
      if (process.platform === 'win32') spawnSync('taskkill.exe', ['/pid', String(brokerPid), '/t', '/f'])
      else process.kill(-brokerPid, 'SIGKILL')
    }
  }
  function finishingHarnessSource(f: ReturnType<typeof detachedBrokerFixture>, coreUrl: string, adapterUrl: string, adapterPlatform: string) {
    return [
      "import { existsSync, readFileSync, writeFileSync } from 'node:fs'",
      "import { join } from 'node:path'",
      `import { createSecondOpinionDependencies, runSecondOpinion } from ${JSON.stringify(coreUrl)}`,
      `import { createHostAdapter } from ${JSON.stringify(adapterUrl)}`,
      `const repo = ${JSON.stringify(f.repo)}`,
      `const marker = join(repo, ${JSON.stringify(BROKER_SEEN_MARKER)})`,
      "const pidIn = (name) => { try { return Number(readFileSync(join(repo, name), 'utf8')) } catch { return 0 } }",
      `const adapter = createHostAdapter({ platform: ${JSON.stringify(adapterPlatform)} })`,
      'const readSnapshot = adapter.readProcessSnapshot',
      'adapter.readProcessSnapshot = (options) => {',
      '  const seen = existsSync(marker)',
      '  if (!seen) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150)',
      '  const table = readSnapshot(options)',
      "  const family = [pidIn('broker.pid'), pidIn('app-server.pid')]",
      "  if (!seen && table.supported && family.every((pid) => pid && table.processes.some((item) => item.pid === pid))) writeFileSync(marker, '')",
      '  return table',
      '}',
      `process.exitCode = await runSecondOpinion(${JSON.stringify({ ...f.options, route: 'astra' })}, createSecondOpinionDependencies(adapter), process.env)`,
    ].join('\n')
  }
  function fastHarnessSource(f: ReturnType<typeof detachedBrokerFixture>, coreUrl: string, adapterUrl: string, adapterPlatform: string) {
    return [
      "import { readFileSync } from 'node:fs'",
      "import { join } from 'node:path'",
      `import { createSecondOpinionDependencies, runSecondOpinion } from ${JSON.stringify(coreUrl)}`,
      `import { createHostAdapter } from ${JSON.stringify(adapterUrl)}`,
      `const repo = ${JSON.stringify(f.repo)}`,
      "const pidIn = (name) => { try { return Number(readFileSync(join(repo, name), 'utf8')) } catch { return 0 } }",
      // Alive or not yet reaped: kill(pid, 0) fails only once the companion has been reaped.
      "const companionUnreaped = () => { const pid = pidIn('companion.pid'); if (!pid) return true; try { process.kill(pid, 0); return true } catch { return false } }",
      `const adapter = createHostAdapter({ platform: ${JSON.stringify(adapterPlatform)} })`,
      'const readSnapshot = adapter.readProcessSnapshot',
      'adapter.readProcessSnapshot = (options) => {',
      '  const hide = companionUnreaped()',
      '  const table = readSnapshot(options)',
      "  const broker = pidIn('broker.pid')",
      '  return hide && table.supported ? { ...table, processes: table.processes.filter((item) => item.pid !== broker) } : table',
      '}',
      `process.exitCode = await runSecondOpinion(${JSON.stringify({ ...f.options, route: 'astra' })}, createSecondOpinionDependencies(adapter), process.env)`,
    ].join('\n')
  }
  // Exits once a snapshot has shown the broker (ownership claims it from that same table) and its
  // app-server is published. A fixed delay ended the call before a slowly starting broker had either.
  function exitHarnessSource(f: ReturnType<typeof detachedBrokerFixture>, coreUrl: string, adapterUrl: string) {
    return [
      "import { existsSync } from 'node:fs'",
      `import { createSecondOpinionDependencies, runSecondOpinion } from ${JSON.stringify(coreUrl)}`,
      `import { createHostAdapter } from ${JSON.stringify(adapterUrl)}`,
      'const adapter = createHostAdapter({ platform: process.platform })',
      'const readSnapshot = adapter.readProcessSnapshot',
      'let brokerSeen = false',
      `const isBroker = ({ command }) => String(command).includes('app-server-broker') && String(command).includes(${JSON.stringify(basename(join(f.repo, '..')))})`,
      'adapter.readProcessSnapshot = (options) => { const table = readSnapshot(options); brokerSeen ||= table.supported && table.processes.some(isBroker); return table }',
      `runSecondOpinion(${JSON.stringify({ ...f.options, route: 'astra' })}, createSecondOpinionDependencies(adapter), process.env)`,
      `setInterval(() => { if (brokerSeen && existsSync(${JSON.stringify(f.appPidFile)})) process.exit(19) }, 5)`,
    ].join('\n')
  }
  const selected = (text: string, existing: string[], home = '/home/reader') =>
    requestNamedPaths(text, home).map((spellings: string[]) => spellings.find((spelling: string) => existing.includes(spelling))).filter(Boolean)

  it('never treats a URL, a relative path or a word-attached slash as a named path', () => {
    expect(requestNamedPaths('https://x/y ./relative a/b and/or file://z', '/home/reader')).toEqual([])
  })

  it('keeps the longest existing spelling whatever quoting, markup, punctuation or location surrounds it', () => {
    const existing = ['/o', '/o/design notes.md', '/o/design', '/o/plan.md', '/o/report.md', '/home/reader/notes.md', '/o/my plan.md', '/o/a.md', '/o/b.md', '/o/report[final].md', '/o/report(v2).md']
    const text = [
      "I'll review '/o/design notes.md' first.",
      'Then **/o/plan.md** and /o/report.md:12:3!',
      '```',
      '~/notes.md#L4',
      '```',
      'Also /o/my\\ plan.md, `/o/a.md /o/b.md`, /o/report[final].md,please and (/o/report(v2).md).',
    ].join('\n')
    expect(selected(text, existing)).toEqual(['/o/design notes.md', '/o/plan.md', '/o/report.md', '/home/reader/notes.md', '/o/my plan.md', '/o/a.md', '/o/b.md', '/o/report[final].md', '/o/report(v2).md'])
  })

  it('does not shrink a missing file to the existing directory above it', () => {
    expect(selected('Review /o/typo.md now', ['/o'])).toEqual([])
  })

  it('expands ~/ by concatenation so a symlink followed by .. is checked as the kernel resolves it', () => {
    expect(requestNamedPaths('Review ~/link/../r.md', '/home/u')[0]![0]).toBe('/home/u/link/../r.md')
  })

  it('bounds the spellings of one start by the Linux name and path limits on a very long line', () => {
    const lists = requestNamedPaths(`see /o/x.md ${'word '.repeat(20000)}`, '/h')
    expect(lists).toHaveLength(1)
    expect(Math.max(...lists[0]!.map((spelling: string) => spelling.length))).toBeLessThanOrEqual(4096)
    expect(lists[0]!.length).toBeLessThan(300)
  })

  it.skipIf(REQUEST_PATH_CHECK_UNREACHABLE_ON_WIN32)('refuses an outside named file before the reviewer starts, and releases launch resources', async () => {
    const f = fixture(true)
    const outside = join(resolve(f.repo, '..'), 'outside.md')
    writeFileSync(outside, 'outside')
    writeFileSync(f.request, `Review **${outside}**`)
    const unreadable = vi.fn(() => [outside])
    const dispose = vi.fn()
    // Nothing was launched, so a broker diagnostic from ownership.stop() would only mislead.
    const stop = vi.fn(() => ['app-server cleanup unavailable: broker not captured before companion exit'])
    const wrap = vi.fn()
    const adapter = { platform: 'linux', createCodexBrokerOwnership: (env: Record<string, string>) => ({ env, stop, capture: vi.fn() }) }
    const deps = createSecondOpinionDependencies(adapter, { resolveSandbox: () => ({ kind: 'bwrap', gitHistoryHidden: true, line: 'lane sandbox: bwrap (test)', unreadable, wrap, dispose }) })
    deps.resolveCodexCompanion = () => join(f.repo, 'scripts', 'codex-companion.mjs')
    const baseline = process.listenerCount('exit')
    expect(await runSecondOpinion({ ...f.options, route: 'astra' }, deps, f.env)).toBe(2)
    expect(unreadable).toHaveBeenCalledWith([expect.arrayContaining([outside])], expect.objectContaining({ env: expect.any(Object), exempt: [] }))
    expect(statSync(outside).ino).toBeGreaterThan(0)
    expect(lines(f.out).join('\n')).toContain(`REFUSED: the request names ${outside}`)
    expect(lines(f.out).join('\n')).toContain('WT_LANE_SANDBOX_READ=')
    expect(lines(f.out).at(-1)).toBe('EXIT=2')
    expect(lines(f.out).join('\n')).not.toContain('broker not captured')
    expect(wrap).not.toHaveBeenCalled()
    expect(stop).toHaveBeenCalledOnce()
    expect(dispose).toHaveBeenCalledOnce()
    expect(process.listenerCount('exit')).toBe(baseline)
  })

  // A READ remedy names exactly the path the request named: its parent directory could be the whole
  // suite root or all of ~/.ssh. A path with ':' cannot be one entry of a ':' list, and a forbidden
  // path ($HOME or an ancestor of it) is never offered.
  it('suggests the exact named path as the READ remedy, never its directory, and only allowed entries', () => {
    const env = { HOME: '/home/reader', PATH: '/usr/bin' }
    const message = requestPathRefusal([{ path: '/outside/notes/a.md', reason: null }, { path: '/odd:name.md', reason: null }, { path: '/home', reason: null }], '/repo', '/home/reader', env)
    expect(message).toContain(`WT_LANE_SANDBOX_READ=${quoteRemedyWord('/outside/notes/a.md', true)} `)
    expect(message).not.toMatch(/WT_LANE_SANDBOX_READ=\S*\/outside\/notes[^/]/)
    expect(message).not.toMatch(/WT_LANE_SANDBOX_READ=\S*(odd|:\/home)/)
    expect(requestPathRefusal([{ path: '/home', reason: null }], '/repo', '/home/reader', env)).not.toContain('WT_LANE_SANDBOX_READ=')
  })

  // macOS layout: /home resolves to /System/Volumes/Data/home. With a HOME that does not exist, the old check
  // compared a resolved candidate with a lexical HOME and offered /home, an ancestor of HOME, as a READ entry.
  it('never offers an ancestor of HOME when the ancestor resolves elsewhere and HOME does not exist', () => {
    const resolved: Record<string, string> = { '/': '/', '/home': '/System/Volumes/Data/home' }
    const fs = { realpath: (file: string) => resolved[file] ?? null }
    const env = { HOME: '/home/reader', PATH: '/usr/bin' }
    expect(laneSandboxReadRemedyAllowed('/home', env, fs)).toBe(false)
    expect(laneSandboxReadRemedyAllowed('/home/reader', env, fs)).toBe(false)
    expect(laneSandboxReadRemedyAllowed('/outside/notes/a.md', env, fs)).toBe(true)
  })

  it('refuses HOME with parent traversal before comparing either view of a macOS-style ancestor', () => {
    const resolved: Record<string, string> = { '/': '/', '/home': '/System/Volumes/Data/home', '/home/spare': '/System/Volumes/Data/home/spare' }
    const fs = { realpath: (file: string) => resolved[file] ?? null }
    const env = { HOME: '/home/spare/../reader', PATH: '/usr/bin' }
    expect(laneSandboxReadRemedyAllowed('/home', env, fs)).toBe(false)
    expect(() => resolveLaneSandbox({ profile: 'opencode', cwd: '/work/tree', env, optionEnv: {}, platform: 'linux', bwrap: '/usr/bin/bwrap', probe: () => ({ ok: true }), fs: { ...fs, exists: () => true } })).toThrow(/refusing HOME .*set HOME to its resolved spelling/)
    expect(() => laneWritableForLaunch({ cwd: '/work/tree', env, optionEnv: {}, fs, platform: 'linux' })).toThrow(/refusing HOME/)
    // Control: a clean HOME still permits an outside READ remedy.
    expect(laneSandboxReadRemedyAllowed('/outside/notes/a.md', { ...env, HOME: '/home/reader' }, fs)).toBe(true)
  })

  it('permits a READ remedy with literal backslashes in a POSIX HOME', () => {
    const fs = { realpath: () => null }
    const env = { HOME: '/home/a\\..\\b', PATH: '/usr/bin' }
    expect(laneSandboxReadRemedyAllowed('/outside/notes/a.md', env, fs, 'linux')).toBe(true)
    expect(laneSandboxReadRemedyAllowed('/outside/notes/a.md', env, fs, 'darwin')).toBe(true)
  })

  it('still suppresses a READ remedy for a Windows HOME with backslash parent traversal (control)', () => {
    const fs = { realpath: () => null }
    expect(laneSandboxReadRemedyAllowed('/outside/notes/a.md', { HOME: 'C:\\Users\\x\\..\\y' }, fs, 'win32')).toBe(false)
  })

  // Resolving through the deepest existing ancestor must only ADD refusals. A missing child under a host-state link
  // that points outside state was forbidden by its lexical spelling and stays forbidden; a '..' spelling the
  // canonical view refuses to resolve stays forbidden under the macOS layout.
  it('keeps every refusal the realpath-else-lexical view made: a missing child under a state link, and a ".." spelling', () => {
    const env = { HOME: '/home/owner', PATH: '/usr/bin', WT_LANE_HOST_STATE: '/state/wt-lane-host' }
    const state = laneHostStateRoot({ env })
    const layout: Record<string, string> = { '/': '/', [`${state}/link`]: '/work/lane', '/work/lane': '/work/lane', '/home/owner': '/home/owner' }
    const fs = { realpath: (file: string) => layout[file] ?? null }
    expect(laneSandboxReadRemedyAllowed(`${state}/link/new`, env, fs)).toBe(false)
    expect(laneSandboxReadRemedyAllowed('/work/lane/other', env, fs)).toBe(true)
    const mac: Record<string, string> = { '/': '/', '/home': '/System/Volumes/Data/home' }
    const macFs = { realpath: (file: string) => mac[file] ?? null }
    expect(laneSandboxReadRemedyAllowed('/home/reader/..', { HOME: '/home/reader', PATH: '/usr/bin' }, macFs)).toBe(false)
  })

  it('never offers a forbidden directory as a READ entry in the directory note', () => {
    const env = { HOME: '/home/reader', PATH: '/usr/bin' }
    expect(requestDirectoryNote(['/home'], '/home/reader', env)).not.toContain('WT_LANE_SANDBOX_READ=')
    expect(requestDirectoryNote(['/home'], '/home/reader', env)).toContain('/home')
    expect(requestDirectoryNote(['/outside/docs', '/home'], '/home/reader', env)).toContain(`WT_LANE_SANDBOX_READ=${quoteRemedyWord('/outside/docs', true)}.`)
  })

  it('refuses a bwrap plan lacking a path checker before the reviewer runs', async () => {
    const f = fixture(true)
    const outside = join(resolve(f.repo, '..'), 'outside.md')
    writeFileSync(outside, 'outside')
    writeFileSync(f.request, `Review ${outside}`)
    const wrap = vi.fn()
    const dispose = vi.fn()
    const stop = vi.fn(() => [])
    const adapter = { platform: 'linux', createCodexBrokerOwnership: (env: Record<string, string>) => ({ env, stop, capture: vi.fn() }) }
    const deps = createSecondOpinionDependencies(adapter, { resolveSandbox: () => ({ kind: 'bwrap', gitHistoryHidden: true, line: 'lane sandbox: bwrap (test)', wrap, dispose }) })
    deps.resolveCodexCompanion = () => join(f.repo, 'scripts', 'codex-companion.mjs')
    const baseline = process.listenerCount('exit')
    expect(await runSecondOpinion({ ...f.options, route: 'astra' }, deps, f.env)).toBe(2)
    expect(lines(f.out).join('\n')).toContain('sandbox plan cannot check request paths')
    expect(wrap).not.toHaveBeenCalled()
    expect(stop).toHaveBeenCalledOnce()
    expect(dispose).toHaveBeenCalledOnce()
    expect(process.listenerCount('exit')).toBe(baseline)
  })

  it.skipIf(REQUEST_PATH_CHECK_UNREACHABLE_ON_WIN32).each([
    ['bold', (p: string) => `Review **${p}**`],
    ['punctuation', (p: string) => `Review ${p},please`],
    ['escaped space', (p: string) => `Review ${p.replace('design notes', 'design\\ notes')}`],
    ['quoted space', (p: string) => `Review "${p}"`],
  ])('refuses a %s named outside path end to end', async (_case, requestText) => {
    const f = fixture(true)
    const outside = join(resolve(f.repo, '..'), _case === 'escaped space' || _case === 'quoted space' ? 'design notes.md' : 'design.md')
    writeFileSync(outside, 'outside')
    writeFileSync(f.request, requestText(outside))
    const unreadable = vi.fn((candidates: string[][]) => candidates.filter((group) => group.includes(outside)).map(() => ({ path: outside, reason: null })))
    const adapter = { platform: 'linux', createCodexBrokerOwnership: (env: Record<string, string>) => ({ env, stop: vi.fn(() => []), capture: vi.fn() }) }
    const deps = createSecondOpinionDependencies(adapter, { resolveSandbox: () => ({ kind: 'bwrap', gitHistoryHidden: true, line: 'sandbox', unreadable, dispose: vi.fn(), wrap: vi.fn() }) })
    deps.resolveCodexCompanion = () => join(f.repo, 'scripts', 'codex-companion.mjs')
    expect(await runSecondOpinion({ ...f.options, route: 'astra' }, deps, f.env)).toBe(2)
    expect(lines(f.out).join('\n')).toContain(outside)
    expect(lines(f.out).at(-1)).toBe('EXIT=2')
    expect(unreadable.mock.calls[0]![0].some((group) => group.includes(outside))).toBe(true)
  })

  it.skipIf(REQUEST_PATH_CHECK_UNREACHABLE_ON_WIN32)('refuses both outside files named in one backticked span before starting Codex', async () => {
    const f = fixture(true)
    const a = join(resolve(f.repo, '..'), 'a.md')
    const b = join(resolve(f.repo, '..'), 'b.md')
    writeFileSync(a, 'a')
    writeFileSync(b, 'b')
    writeFileSync(f.request, `Review \`${a} ${b}\``)
    const unreadable = vi.fn((candidates: string[][]) => candidates.flatMap((group) => [a, b].filter((file) => group.includes(file)).map((file) => ({ path: file, reason: null }))))
    const wrap = vi.fn()
    const adapter = { platform: 'linux', createCodexBrokerOwnership: (env: Record<string, string>) => ({ env, stop: vi.fn(() => []), capture: vi.fn() }) }
    const deps = createSecondOpinionDependencies(adapter, { resolveSandbox: () => ({ kind: 'bwrap', gitHistoryHidden: true, line: 'sandbox', unreadable, dispose: vi.fn(), wrap }) })
    deps.resolveCodexCompanion = () => join(f.repo, 'scripts', 'codex-companion.mjs')
    expect(await runSecondOpinion({ ...f.options, route: 'astra' }, deps, f.env)).toBe(2)
    expect(lines(f.out).join('\n')).toContain(`${a}, ${b}`)
    expect(lines(f.out).at(-1)).toBe('EXIT=2')
    expect(wrap).not.toHaveBeenCalled()
  })

  it.skipIf(REQUEST_PATH_CHECK_UNREACHABLE_ON_WIN32)('passes explicit exemptions to the real selector; punctuation in an existing spelling cannot be exempted by stripping it', async () => {
    const f = fixture(true)
    const named = join(resolve(f.repo, '..'), 'report.md!')
    writeFileSync(named, 'exists')
    writeFileSync(f.request, `Review ${named}`)
    const unreadable = vi.fn((candidates: string[][], { exempt }: { exempt: string[] }) => candidates.filter((group) => !exempt.includes(group[0]!)).map((group) => ({ path: group[0]!, reason: null })))
    const adapter = { platform: 'linux', createCodexBrokerOwnership: (env: Record<string, string>) => ({ env, stop: vi.fn(() => []), capture: vi.fn() }) }
    const deps = createSecondOpinionDependencies(adapter, { resolveSandbox: () => ({ kind: 'bwrap', gitHistoryHidden: true, line: 'sandbox', unreadable, dispose: vi.fn(), wrap: () => completedCompanion('ran') }) })
    deps.resolveCodexCompanion = () => join(f.repo, 'scripts', 'codex-companion.mjs')
    expect(await runSecondOpinion({ ...f.options, route: 'astra' }, deps, { ...f.env, WT_SECOND_OPINION_UNREAD: named.slice(0, -1) })).toBe(2)
    expect(unreadable.mock.calls[0]![1].exempt).toEqual([named.slice(0, -1)])
    expect(await runSecondOpinion({ ...f.options, route: 'astra' }, deps, { ...f.env, WT_SECOND_OPINION_UNREAD: JSON.stringify([named]) })).toBe(0)
    expect(unreadable.mock.calls[1]![1].exempt).toEqual([named])
  })

  // Replay of 191 archived requests: every directory the check refused was named as context
  // (`~/.claude-work`, `/var`, `~/.claude/rules`), never as the file to review. A named directory the
  // sandbox cannot see is therefore REPORTED in the output and the review runs; only files refuse.
  it.skipIf(REQUEST_PATH_CHECK_UNREACHABLE_ON_WIN32)('reports an unreadable named directory in the output and still runs; an unreadable file in the same request still refuses', async () => {
    const f = fixture(true)
    const dir = join(resolve(f.repo, '..'), 'context-dir')
    const file = join(resolve(f.repo, '..'), 'outside.md')
    mkdirSync(dir); writeFileSync(file, 'x')
    writeFileSync(f.request, `State lives in ${dir}. Review the code.`)
    const unreadable = vi.fn((candidates: string[][]) => candidates.flatMap((group) => [dir, file].filter((p) => group.includes(p)).map((p) => (p === dir ? { path: p, reason: null, directory: true } : { path: p, reason: null }))))
    const adapter = { platform: 'linux', createCodexBrokerOwnership: (env: Record<string, string>) => ({ env, stop: vi.fn(() => []), capture: vi.fn() }) }
    const wrap = vi.fn(() => completedCompanion('ran'))
    const deps = createSecondOpinionDependencies(adapter, { resolveSandbox: () => ({ kind: 'bwrap', gitHistoryHidden: true, line: 'sandbox', unreadable, dispose: vi.fn(), wrap }) })
    deps.resolveCodexCompanion = () => join(f.repo, 'scripts', 'codex-companion.mjs')
    expect(await runSecondOpinion({ ...f.options, route: 'astra' }, deps, f.env)).toBe(0)
    const text = lines(f.out).join('\n')
    // Its own line, right under the sandbox line near the top of the file the caller reads: a
    // missing directory must never hide at the end of the long sandbox line.
    expect(lines(f.out).findIndex((line: string) => line.startsWith(`NOTE: the request names ${dir}`))).toBe(2)
    expect(lines(f.out)[1]).toBe('sandbox')
    expect(text).toContain('ran')
    expect(wrap).toHaveBeenCalledOnce()
    writeFileSync(f.request, `State lives in ${dir}. Review ${file}.`)
    expect(await runSecondOpinion({ ...f.options, route: 'astra' }, deps, f.env)).toBe(2)
    expect(lines(f.out).join('\n')).toContain(`REFUSED: the request names ${file} outside`)
    expect(lines(f.out).join('\n')).not.toContain(`REFUSED: the request names ${dir}`)
  })

  it('reports probe failures as a refusal with EXIT=1 and releases ownership and listeners', async () => {
    const f = fixture(true)
    const outside = join(resolve(f.repo, '..'), 'outside.md')
    writeFileSync(outside, 'outside')
    writeFileSync(f.request, `Review ${outside}`)
    const stop = vi.fn(() => ['app-server cleanup unavailable: broker not captured before companion exit'])
    const dispose = vi.fn()
    const wrap = vi.fn()
    const adapter = { platform: 'linux', createCodexBrokerOwnership: (env: Record<string, string>) => ({ env, stop, capture: vi.fn() }) }
    const deps = createSecondOpinionDependencies(adapter, { resolveSandbox: () => ({ kind: 'bwrap', gitHistoryHidden: true, line: 'sandbox', unreadable: () => { throw new LaneSandboxRefusal('could not check the request\'s paths inside the sandbox: probe failed') }, dispose, wrap }) })
    deps.resolveCodexCompanion = () => join(f.repo, 'scripts', 'codex-companion.mjs')
    const baseline = process.listenerCount('exit')
    expect(await runSecondOpinion({ ...f.options, route: 'astra' }, deps, f.env)).toBe(1)
    expect(lines(f.out).join('\n')).toContain('REFUSED: could not check the request')
    expect(lines(f.out).join('\n')).not.toContain('broker not captured')
    expect(lines(f.out).at(-1)).toBe('EXIT=1')
    expect(stop).toHaveBeenCalledOnce()
    expect(dispose).toHaveBeenCalledOnce()
    expect(wrap).not.toHaveBeenCalled()
    expect(process.listenerCount('exit')).toBe(baseline)
  })

  it('writes a socket-enumeration sandbox refusal cause before EXIT=1 without starting the reviewer', async () => {
    const f = fixture(true)
    const cause = 'cannot enumerate unix sockets under /fixture/toolchain: spawnSync find ETIMEDOUT'
    const stop = vi.fn(() => [])
    const adapter = { platform: 'linux', createCodexBrokerOwnership: (env: Record<string, string>) => ({ env, stop, capture: vi.fn() }) }
    const deps = createSecondOpinionDependencies(adapter, { resolveSandbox: () => { throw new LaneSandboxRefusal(cause) } })
    deps.resolveCodexCompanion = () => join(f.repo, 'scripts', 'codex-companion.mjs')
    expect(await runSecondOpinion({ ...f.options, route: 'astra' }, deps, f.env)).toBe(1)
    expect(lines(f.out)).toEqual(['ROUTE=gpt-astra', cause, 'EXIT=1'])
    expect(stop).toHaveBeenCalledOnce()
  })

  it.skipIf(process.platform === 'win32')('the real Linux planner supplies the path checker to Codex and refuses an invisible named file', async () => {
    const f = fixture(true)
    const outside = join(resolve(f.repo, '..'), 'outside.md')
    writeFileSync(outside, 'outside')
    writeFileSync(f.request, `Review ${outside}`)
    const codex = '/opt/good/bin/codex'
    const files = new Set([codex])
    const dirs = new Set([f.home, f.repo, '/opt/good/bin', '/opt/good'])
    const fs = {
      exists: (file: string) => files.has(file) || dirs.has(file) || file === '/usr/bin/bwrap',
      realpath: (file: string) => files.has(file) || dirs.has(file) ? file : null,
      identity: (file: string) => file === outside ? '1:3' : null,
      isFile: (file: string) => files.has(file) || isPlannerGit(file), isExecutable: (file: string) => files.has(file) || isPlannerGit(file),
      isDir: (file: string) => dirs.has(file), readText: () => null,
      isSymlink: () => false, readDirectory: () => [],
      ensureDir: (file: string) => { dirs.add(file) }, ensureFile: (file: string) => { files.add(file) }, copy: () => {},
    }
    const sandbox = await import(pathToFileURL(resolve(__dirname, '../../../../plugin/bin/lib/host/lane-sandbox.mjs')).href)
    const stop = vi.fn(() => [])
    const adapter = { platform: 'linux', createCodexBrokerOwnership: () => ({ env: { HOME: f.home, PATH: '/opt/good/bin' }, stop, capture: vi.fn() }) }
    const resolveSandbox = vi.fn((request: Record<string, unknown>) => {
      const actual = sandbox.resolveLaneSandbox({ ...request, fs, optionEnv: {}, bwrap: '/usr/bin/bwrap', socat: null, probe: () => ({ ok: true }), runtimeParent: f.home, spawnFn: (_cmd: string, args: string[]) => {
        const index = args.indexOf('--socket')
        if (index >= 0) fs.ensureFile(args[index + 1]!)
        return { kill: () => {} }
      } })
      return { ...actual, unreadable: (paths: string[][], options: Record<string, unknown>) => actual.unreadable(paths, { ...options, probe: (selected: string[]) => Object.fromEntries(selected.map((file) => [file, null])) }) }
    })
    const deps = createSecondOpinionDependencies(adapter, { resolveSandbox })
    deps.resolveCodexCompanion = () => join(f.repo, 'scripts', 'codex-companion.mjs')
    const baseline = process.listenerCount('exit')
    expect(await runSecondOpinion({ ...f.options, route: 'astra' }, deps, f.env)).toBe(2)
    expect(lines(f.out).join('\n')).toContain(`REFUSED: the request names ${outside}`)
    expect(lines(f.out).at(-1)).toBe('EXIT=2')
    expect(resolveSandbox).toHaveBeenCalledOnce()
    expect(stop).toHaveBeenCalledOnce()
    expect(process.listenerCount('exit')).toBe(baseline)
  })
  it('gives the external Codex companion only its allow-listed environment', () => {
    const adapter = createHostAdapter({ platform: process.platform })
    const ownership = adapter.createCodexBrokerOwnership({
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      CODEX_HOME: '/codex-home',
      CLAUDE_CODE_OAUTH_TOKEN: 'session credential',
      ANTHROPIC_API_KEY: 'api credential',
      ANTHROPIC_AUTH_TOKEN: 'auth credential',
      COMPANY_VAULT_SECRET: 'unknown secret',
    })
    try {
      expect(ownership.env).toMatchObject({ PATH: process.env.PATH })
      if (process.env.HOME === undefined) expect(ownership.env).not.toHaveProperty('HOME')
      else expect(ownership.env).toHaveProperty('HOME', process.env.HOME)
      expect(ownership.env).not.toHaveProperty('CODEX_HOME')
      expect(ownership.env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN')
      expect(ownership.env).not.toHaveProperty('ANTHROPIC_API_KEY')
      expect(ownership.env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN')
      expect(ownership.env).not.toHaveProperty('COMPANY_VAULT_SECRET')
    } finally {
      ownership.stop()
    }
  })

  it('reads process discovery through the adapter supplied by its caller', () => {
    const expected = { supported: true, processes: [{ pid: 7, ppid: 1, elapsedMs: 2000, command: 'broker' }] }
    const adapter = { readProcessSnapshot: vi.fn(() => expected) }

    expect(listProcessTable(adapter)).toBe(expected)
    expect(adapter.readProcessSnapshot).toHaveBeenCalledOnce()
  })

  it('degrades to a named "unavailable" on a platform with no host implementation instead of throwing', () => {
    const adapter = createHostAdapter({ platform: 'openbsd', unavailableFallback: true })
    expect(adapter.available).toBe(false)
    expect(listProcessTable(adapter)).toEqual({ supported: false, processes: [], reason: 'process discovery unavailable on this platform' })
    expect(listProcessRelationships(adapter).status).toBe('unavailable')
    expect(() => adapter.endProcessFamily(123)).not.toThrow()
  })

  it('keeps automatic routing on Astra when lane consent is active', async () => {
    const f = fixture(true)
    const deps = dependencies()
    expect(await runSecondOpinion({ ...f.options, route: 'auto' }, deps, f.env)).toBe(0)

    expect(lines(f.out)[0]).toBe('ROUTE=gpt-astra')
    expect(deps.runCodex).toHaveBeenCalledOnce()
    expect(deps.resolveSdkQuery).not.toHaveBeenCalled()
  })

  it('refuses automatic routing without lane consent and names the user as the second opinion, never Opus', async () => {
    const f = fixture(false)
    const deps = dependencies()
    expect(await runSecondOpinion({ ...f.options, route: 'auto' }, deps, f.env)).toBe(1)

    const out = readFileSync(f.out, 'utf8')
    expect(out).toMatch(/^REFUSED: no consented external lane/)
    expect(out).toContain('ask the user')
    expect(out).toContain('GPT lane consent is off for this account')
    expect(out).toContain('run: wt-lane-consent --on\n')
    expect(out).not.toContain('--project')
    expect(out).not.toContain('ROUTE=claude-opus')
    expect(lines(f.out).at(-1)).toBe('EXIT=1')
    expect(deps.resolveSdkQuery).not.toHaveBeenCalled()
    expect(deps.runCodex).not.toHaveBeenCalled()
  })

  it('names the project-level remedy when the account consents but the project narrows consent', async () => {
    const f = fixture(true)
    mkdirSync(join(f.repo, '.claude'))
    writeFileSync(join(f.repo, '.claude', 'settings.local.json'), JSON.stringify({ env: { WT_EXECUTOR_LANE_CONSENT: 'false' } }))
    const deps = dependencies()
    expect(await runSecondOpinion({ ...f.options, route: 'auto' }, deps, f.env)).toBe(1)

    const out = readFileSync(f.out, 'utf8')
    expect(out).toMatch(/^REFUSED: no consented external lane/)
    expect(out).toContain('this project narrows GPT lane consent')
    expect(out).toContain(`run: wt-lane-consent --project ${quoteRemedyWord(f.repo)} --on\n`)
    expect(out).not.toMatch(/run: wt-lane-consent --on\b/)
    expect(lines(f.out).at(-1)).toBe('EXIT=1')
    expect(deps.resolveSdkQuery).not.toHaveBeenCalled()
    expect(deps.runCodex).not.toHaveBeenCalled()
  })

  it('quotes a project path that is not shell-safe in the suggested remedy', async () => {
    const f = fixture(true)
    const repo = join(f.repo, "it's a repo")
    mkdirSync(join(repo, '.claude'), { recursive: true })
    writeFileSync(join(repo, '.claude', 'settings.local.json'), JSON.stringify({ env: { WT_EXECUTOR_LANE_CONSENT: 'false' } }))
    const deps = dependencies()
    expect(await runSecondOpinion({ ...f.options, repo, route: 'auto' }, deps, f.env)).toBe(1)

    expect(readFileSync(f.out, 'utf8')).toContain(`run: wt-lane-consent --project ${quoteRemedyWord(repo)} --on\n`)
  })

  async function expectProjectRemedyFor(basename: string) {
    const f = fixture(true)
    const repo = join(f.repo, basename)
    mkdirSync(join(repo, '.claude'), { recursive: true })
    writeFileSync(join(repo, '.claude', 'settings.local.json'), JSON.stringify({ env: { WT_EXECUTOR_LANE_CONSENT: 'false' } }))
    expect(await runSecondOpinion({ ...f.options, repo, route: 'auto' }, dependencies(), f.env)).toBe(1)
    const quoted = quoteRemedyWord(repo)
    expect(readFileSync(f.out, 'utf8')).toContain(`run: wt-lane-consent --project ${quoted} --on\n`)
  }

  it.each(["it's a repo"])('quotes a project remedy containing %s', expectProjectRemedyFor)
  it.skipIf(process.platform === 'win32')('quotes a project remedy containing a "quoted" repo (Windows skipped: double quotes are invalid in paths)',
    () => expectProjectRemedyFor('a "quoted" repo'))

  it('names both remedies when the account is off and the project also narrows consent', async () => {
    const f = fixture(false)
    mkdirSync(join(f.repo, '.claude'))
    writeFileSync(join(f.repo, '.claude', 'settings.local.json'), JSON.stringify({ env: { WT_EXECUTOR_LANE_CONSENT: 'false' } }))
    const deps = dependencies()
    expect(await runSecondOpinion({ ...f.options, route: 'auto' }, deps, f.env)).toBe(1)

    const out = readFileSync(f.out, 'utf8')
    expect(out).toContain(`run: wt-lane-consent --on && wt-lane-consent --project ${quoteRemedyWord(f.repo)} --on\n`)
    expect(deps.resolveSdkQuery).not.toHaveBeenCalled()
  })

  it('refuses automatic routing when the consent setting cannot be read, never Opus', async () => {
    const f = fixture(false)
    writeFileSync(join(f.env.CLAUDE_CONFIG_DIR, 'settings.json'), '{ not json')
    const deps = dependencies()
    expect(await runSecondOpinion({ ...f.options, route: 'auto' }, deps, f.env)).toBe(1)

    const out = readFileSync(f.out, 'utf8')
    expect(out).toMatch(/^REFUSED: no consented external lane/)
    expect(out).toContain('the consent setting could not be read')
    expect(out).toContain('ask the user')
    expect(lines(f.out).at(-1)).toBe('EXIT=1')
    expect(deps.resolveSdkQuery).not.toHaveBeenCalled()
    expect(deps.runCodex).not.toHaveBeenCalled()
  })

  it('uses Astra when that route is forced and lane consent is active', async () => {
    const f = fixture(true)
    const deps = dependencies()
    expect(await runSecondOpinion({ ...f.options, route: 'astra' }, deps, f.env)).toBe(0)

    expect(lines(f.out)[0]).toBe('ROUTE=gpt-astra')
    expect(deps.runCodex).toHaveBeenCalledOnce()
    expect(deps.resolveSdkQuery).not.toHaveBeenCalled()
  })

  it('uses a fresh Opus consult when that route is forced despite active lane consent', async () => {
    const f = fixture(true)
    const deps = dependencies()
    expect(await runSecondOpinion({ ...f.options, route: 'opus' }, deps, f.env)).toBe(0)

    expect(lines(f.out)[0]).toBe('ROUTE=claude-opus')
    expect(deps.resolveSdkQuery).toHaveBeenCalledOnce()
    expect(deps.runCodex).not.toHaveBeenCalled()
  })

  it('refuses forced Astra with a named reason when lane consent is not active', async () => {
    const f = fixture(false)
    const deps = dependencies()
    expect(await runSecondOpinion({ ...f.options, route: 'astra' }, deps, f.env)).toBe(1)

    expect(lines(f.out)).toEqual([
      'REFUSED: Astra requires active GPT lane consent.',
      'EXIT=1',
    ])
    expect(deps.runCodex).not.toHaveBeenCalled()
    expect(deps.resolveSdkQuery).not.toHaveBeenCalled()
  })

  it('refuses a route outside auto, astra and opus instead of running Opus', async () => {
    const f = fixture(true)
    const deps = dependencies()
    expect(await runSecondOpinion({ ...f.options, route: 'Astra' }, deps, f.env)).toBe(2)

    expect(lines(f.out)).toEqual([
      'REFUSED: unknown route "Astra"; use auto, astra, or opus.',
      'EXIT=2',
    ])
    expect(deps.runCodex).not.toHaveBeenCalled()
    expect(deps.resolveSdkQuery).not.toHaveBeenCalled()
  })

  it('names an unreadable consent setting when forced Astra is refused', async () => {
    const f = fixture(false)
    writeFileSync(join(f.env.CLAUDE_CONFIG_DIR, 'settings.json'), '{ not json')
    const deps = dependencies()
    expect(await runSecondOpinion({ ...f.options, route: 'astra' }, deps, f.env)).toBe(1)

    expect(lines(f.out)[0]).toContain('the consent setting could not be read')
    expect(lines(f.out).at(-1)).toBe('EXIT=1')
    expect(deps.runCodex).not.toHaveBeenCalled()
    expect(deps.resolveSdkQuery).not.toHaveBeenCalled()
  })

  it('refuses an invalid --route value at the CLI before any collaborator runs', () => {
    const f = fixture(true)
    const result = spawnSync(process.execPath, [CLI, '--request', f.request, '--out', f.out, '--repo', f.repo, '--route', 'fabel'], { encoding: 'utf8', env: cliEnv(f.env) })

    expect(result.status).toBe(2)
    expect(lines(f.out)).toEqual(['REFUSED: --route must be auto, astra, or opus', 'EXIT=2'])
  })

  it('accepts --route as a CLI flag rather than reporting an unknown argument', () => {
    const f = fixture(true)
    const result = spawnSync(process.execPath, [CLI, '--out', f.out, '--route', 'opus'], { encoding: 'utf8', env: cliEnv(f.env) })

    expect(result.status).toBe(2)
    expect(lines(f.out)).toEqual(['REFUSED: --request is required', 'EXIT=2'])
  })

  it('uses Astra exactly once when lane consent and the Codex runtime are present', async () => {
    const f = fixture(true)
    const deps = dependencies()
    expect(await runSecondOpinion(f.options, deps, f.env)).toBe(0)

    expect(deps.runCodex).toHaveBeenCalledOnce()
    expect(deps.resolveSdkQuery).not.toHaveBeenCalled()
    const calls = deps.runCodex.mock.calls as unknown as Array<[{
      companion: string
      cwd: string
      effort: string
      request: string
    }]>
    const call = calls[0]?.[0]
    expect(call).toBeDefined()
    expect(call).toMatchObject({ companion: '/fake/codex-companion.mjs', cwd: f.repo, effort: 'medium' })
    expect(call?.request).toContain('MCP tools (including context-mode) are NOT available')
    expect(call?.request).toContain('Question with facts and sources.')
    expect(lines(f.out)[0]).toBe('ROUTE=gpt-astra')
    expect(lines(f.out).at(-1)).toBe('EXIT=0')
  })

  it('uses one fresh read-only Opus SDK query when the opus route is forced without lane consent', async () => {
    const f = fixture(false)
    const repoAlias = join(f.repo, '..', 'repo-alias')
    symlinkSync(f.repo, repoAlias, 'dir')
    f.repo = repoAlias
    f.options.repo = repoAlias
    writeFileSync(join(f.repo, 'CLAUDE.md'), '# Guide\n')
    let queryInput: unknown
    const query = vi.fn((input) => {
      queryInput = input
      return (async function* () {
        yield { type: 'result', subtype: 'success', is_error: false, result: 'independent answer' }
      })()
    })
    const deps = dependencies({ resolveSdkQuery: vi.fn(() => query) })
    expect(await runSecondOpinion({ ...f.options, route: 'opus' }, deps, f.env)).toBe(0)

    expect(query).toHaveBeenCalledOnce()
    expect(queryInput).toMatchObject({
      prompt: `${canonicalPath(join(f.repo, 'CLAUDE.md'))} is the repository's contributor guide; read it before planning or changing code.\n\nQuestion with facts and sources.`,
      options: {
        model: 'opus',
        effort: 'xhigh',
        cwd: f.repo,
        tools: ['Read', 'Glob', 'Grep'],
        settingSources: [],
      },
    })
    expect(lines(f.out)).toEqual(['ROUTE=claude-opus', 'independent answer', 'EXIT=0'])
    expect(deps.runCodex).not.toHaveBeenCalled()
  })

  it('runs the explicit Opus route at xhigh effort whatever effort the caller passed', async () => {
    const f = fixture(false)
    let sdkEffort: unknown
    const query = vi.fn((input: { options: { effort?: unknown } }) => {
      sdkEffort = input.options.effort
      return (async function* () {
        yield { type: 'result', subtype: 'success', is_error: false, result: 'opus answer' }
      })()
    })
    const deps = dependencies({ resolveSdkQuery: vi.fn(() => query) })
    expect(await runSecondOpinion({ ...f.options, effort: 'low', route: 'opus' }, deps, f.env)).toBe(0)

    expect(query).toHaveBeenCalledOnce()
    expect(sdkEffort).toBe('xhigh')
    expect(lines(f.out)[0]).toBe('ROUTE=claude-opus')
    expect(deps.runCodex).not.toHaveBeenCalled()

    // The same profile and the same SDK, with route auto: Opus must be reachable ONLY by the explicit route.
    expect(await runSecondOpinion({ ...f.options, effort: 'low', route: 'auto' }, deps, f.env)).toBe(1)
    expect(query).toHaveBeenCalledOnce()
    expect(deps.resolveSdkQuery).toHaveBeenCalledOnce()
    expect(lines(f.out)[0]).toMatch(/^REFUSED: /)
  })

  it('refuses rather than falling back to Opus when consent is given but Codex is missing', async () => {
    const f = fixture(true)
    const deps = dependencies({ resolveCodexCompanion: vi.fn(() => null) })
    expect(await runSecondOpinion(f.options, deps, f.env)).toBe(1)
    expect(lines(f.out)).toEqual([
      'REFUSED: GPT lane consent is active, but the Codex companion runtime is not installed; install the openai-codex plugin.',
      'EXIT=1',
    ])
    expect(deps.resolveSdkQuery).not.toHaveBeenCalled()
  })

  it('refuses with the SDK resolver fix when the opus route is forced and the SDK is missing', async () => {
    const f = fixture(false)
    const deps = dependencies({
      resolveSdkQuery: vi.fn(() => { throw new Error("@anthropic-ai/claude-agent-sdk is not installed; require >=0.3.280; run: npm install -g '@anthropic-ai/claude-agent-sdk@>=0.3.280'") }),
    })
    expect(await runSecondOpinion({ ...f.options, route: 'opus' }, deps, f.env)).toBe(1)
    expect(lines(f.out)).toEqual([
      'ROUTE=claude-opus',
      "REFUSED: Claude Agent SDK unavailable; run: npm install -g '@anthropic-ai/claude-agent-sdk@>=0.3.280'",
      'EXIT=1',
    ])
  })

  it('preserves a failed companion exit and keeps EXIT as the last output line', async () => {
    const f = fixture(true)
    const deps = dependencies({
      runCodex: vi.fn(() => ({ status: 7, stdout: 'partial answer\n', stderr: 'companion failed\n' })),
    })
    expect(await runSecondOpinion(f.options, deps, f.env)).toBe(7)
    expect(lines(f.out)).toEqual([
      'ROUTE=gpt-astra',
      'partial answer',
      'companion failed',
      'EXIT=7',
    ])
  })

  it('labels a Codex classifier refusal just before EXIT without changing its code', async () => {
    const f = fixture(true)
    const deps = dependencies({ runCodex: vi.fn(() => ({ status: 1, stdout: '', stderr: '[codex] Codex error: This content was flagged for possible cybersecurity risk.\n' })) })
    expect(await runSecondOpinion(f.options, deps, f.env)).toBe(1)
    expect(lines(f.out).slice(-2)).toEqual(['OUTCOME=refused-by-classifier provider=openai category=cyber', 'EXIT=1'])
  })

  it('labels an SDK classifier notice even when the result exits successfully', async () => {
    const f = fixture(false)
    const deps = dependencies({ resolveSdkQuery: vi.fn(() => async function* () {
      yield { type: 'system', subtype: 'informational', content: "Opus 5.5's safeguards stopped the response above" }
      yield { type: 'result', result: 'declined', is_error: false }
    }) })
    expect(await runSecondOpinion({ ...f.options, route: 'opus' }, deps, f.env)).toBe(0)
    expect(lines(f.out).at(-2)).toContain('OUTCOME=classifier-notice provider=anthropic')
    expect(lines(f.out).at(-1)).toBe('EXIT=0')
  })

  it('writes unavailable cleanup diagnostics before the exit marker', async () => {
    const f = fixture(true)
    const deps = dependencies({
      runCodex: vi.fn(() => ({
        status: 1,
        stdout: '',
        stderr: '',
        cleanup: ['app-server cleanup unavailable: broker not captured; process discovery unavailable on this platform'],
      })),
    })

    expect(await runSecondOpinion(f.options, deps, f.env)).toBe(1)
    expect(lines(f.out)).toEqual([
      'ROUTE=gpt-astra',
      'app-server cleanup unavailable: broker not captured; process discovery unavailable on this platform',
      'EXIT=1',
    ])
  })

  it('does not rewrite a completed result because the signal is aborted afterwards', async () => {
    const f = fixture(true)
    const controller = new AbortController()
    const deps = dependencies({
      runCodex: vi.fn(() => {
        controller.abort('SIGTERM')
        return { status: 0, stdout: 'complete\n', stderr: '', interrupted: false }
      }),
    })

    expect(await runSecondOpinion({ ...f.options, signal: controller.signal }, deps, f.env)).toBe(0)
    expect(lines(f.out).at(-1)).toBe('EXIT=0')
  })

  it('does not spawn a companion when the call was aborted before spawn', async () => {
    const f = fixture(true)
    const controller = new AbortController()
    controller.abort()
    const endProcessFamily = vi.fn()
    const deps = createSecondOpinionDependencies({
      platform: process.platform,
      endProcessFamily,
      readProcessSnapshot: vi.fn(),
    })
    deps.resolveCodexCompanion = () => '/this/path/must/not/spawn.mjs'

    expect(await runSecondOpinion({ ...f.options, route: 'astra', signal: controller.signal }, deps, f.env)).toBe(1)
    expect(lines(f.out)).toContain('Codex companion launch aborted before spawn.')
    expect(endProcessFamily).not.toHaveBeenCalled()
  })

  it('passes cancellation into the Opus SDK query instead of swallowing it', async () => {
    const f = fixture(false)
    const controller = new AbortController()
    let receivedController: AbortController | undefined
    const deps = dependencies({
      resolveSdkQuery: vi.fn(() => ({ options }: { options: { abortController?: AbortController } }) => {
        receivedController = options.abortController
        return (async function* () {
          await new Promise((resolve) => options.abortController?.signal.addEventListener('abort', resolve, { once: true }))
          throw new Error('query aborted')
        })()
      }),
    })
    const running = runSecondOpinion({ ...f.options, route: 'opus', abortController: controller }, deps, f.env)
    controller.abort()

    expect(await running).toBe(1)
    expect(receivedController).toBe(controller)
    expect(lines(f.out)).toEqual(['ROUTE=claude-opus', 'query aborted', 'EXIT=1'])
  })

  const probeError = (code: string) => (): never => { throw Object.assign(new Error(code), { code }) }
  const signalledOnce = () => {
    let signals = 0
    return () => { if (signals++ > 0) probeError('ESRCH')() }
  }
  const procfs = (stat: string) => () => procfsState(stat)
  it.each([
    ['a zombie reaped between the signal and the state read', false, { signal: signalledOnce(), readState: probeError('ENOENT') }],
    ['a running process whose state reading came back empty', true, { readState: probeError('ESRCH') }],
    ['a zombie still waiting for its reaper', false, { readState: procfs('42 (node) Z 1 42') }],
    ['a process in the exit-dead state of its reaping', false, { readState: procfs('42 (node) X 1 42') }],
    ['a running process', true, { readState: procfs('42 (my (odd) node) S 1 42') }],
    ['a zombie as ps reports it on a host without procfs', false, { readState: (): string => 'Z' }],
    ['a running process as ps reports it on a host without procfs', true, { readState: (): string => 'Ss' }],
    ['a signalled process on a host without a state reader', true, {}],
    ['a process another user owns', true, { signal: probeError('EPERM'), readState: probeError('ENOENT') }],
  ] as const)('reads %s as alive: %s', (_case, alive, probe) => {
    expect(processExists(42, { signal: () => {}, ...probe })).toBe(alive)
  })

  it.each([0, -42, Number.NaN])('refuses %s, which names no single process', (pid) => {
    expect(() => processExists(pid, { signal: () => {} })).toThrow(`not a process id: ${pid}`)
  })

  // Each pid file is created, then filled only after a pause, as when its writer is descheduled between
  // the two; the broker's own pid comes last. A reader must meet neither an empty nor a missing pid.
  it('reads the pids of a running family whose writers are descheduled in the middle of a pid file', () => {
    const f = detachedBrokerFixture()
    const preload = join(f.repo, 'slow-pid-write.mjs')
    writeFileSync(preload, [
      "import fs from 'node:fs'",
      "import { syncBuiltinESMExports } from 'node:module'",
      'const write = fs.writeFileSync',
      'fs.writeFileSync = (file, data) => {',
      "  const pause = !String(file).includes('.pid') ? 0 : String(file).includes('broker.pid') ? 900 : 300",
      "  if (pause) { fs.closeSync(fs.openSync(file, 'w')); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause) }",
      '  write(file, data)',
      '}',
      'syncBuiltinESMExports()',
    ].join('\n'))
    spawn(process.execPath, [join(f.companionDir, 'codex-companion.mjs')], {
      cwd: f.repo,
      env: { ...process.env, NODE_OPTIONS: `--import ${pathToFileURL(preload).href}`, CLAUDE_PLUGIN_DATA: join(f.home, 'data') },
      stdio: 'ignore',
    })
    const { appPid, brokerPid } = detachedPids(f)
    expect(processExists(appPid)).toBe(true)
    expect(processExists(brokerPid)).toBe(true)
    expect(appPid).not.toBe(brokerPid)
  })

  it('refuses to read a failing state probe as a stopped process', () => {
    expect(() => processExists(42, { signal: () => {}, readState: probeError('EACCES') })).toThrow('EACCES')
  })

  it.each([
    ['linux', true, procfsReader],
    ['darwin', false, psState],
    ['win32', false, undefined],
  ] as const)('reads process state on %s (procfs %s) through the host reader', (platform, procfs, reader) => {
    expect(hostStateReader(platform, procfs)).toBe(reader)
  })

  it.skipIf(process.platform === 'win32')('reads a live process and a reaped one through ps', async () => {
    expect(psState(process.pid)).toMatch(/^[A-Za-z]/)
    expect(psState(process.pid)).not.toMatch(/^[ZXx]/)
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
    await once(child, 'exit')
    expect(() => psState(child.pid!)).toThrow(`no process ${child.pid}`)
  })

  it('keeps a condition met once observed even when a later probe reads it unmet', () => {
    const readings = [false, true, false]
    expect(waitFor(() => readings.shift() ?? false, 1_000)).toBe(true)
  })

  it.skipIf(process.platform === 'win32').each([['SIGTERM', 143, false], ['SIGINT', 130, false], ['SIGHUP', 129, false], ['SIGHUP', 129, true]] as const)(
    'stops the Codex app-server behind the detached broker on %s without stopping another session (exit %i, descheduled launcher: %s; Windows skipped: Node terminates before JS signal cleanup)',
    async (signal, expectedExit, descheduled) => {
    const f = detachedBrokerFixture()
    const wrapper = spawn(process.execPath, [CLI, '--request', f.request, '--out', f.out, '--repo', f.repo, '--route', 'astra'], {
      env: { ...cliEnv(f.env), HOME: f.home },
      stdio: 'ignore',
    })
    const exited = once(wrapper, 'exit', { signal: AbortSignal.timeout(15_000) })
    let appPid = 0
    let brokerPid = 0
    let otherBroker: ReturnType<typeof spawn> | null = null
    let resumer: ReturnType<typeof pauseLauncher> | null = null
    try {
      ;({ appPid, brokerPid } = detachedPids(f))
      expect(processExists(appPid)).toBe(true)
      otherBroker = spawn(process.execPath, [join(f.companionDir, 'app-server-broker.mjs')], {
        cwd: f.repo,
        detached: true,
        stdio: 'ignore',
      })
      otherBroker.unref()
      expect(processExists(otherBroker.pid!)).toBe(true)
      if (descheduled) resumer = pauseLauncher(wrapper.pid!)
      process.kill(wrapper.pid!, signal)
      // Signal delivery is asynchronous. A live app-server is not a cleanup failure while the
      // launcher has not run its handler yet; its own exit marks completion of that handler.
      expect(await exited).toEqual([expectedExit, null])
      expect(waitFor(() => !processExists(appPid))).toBe(true)
      expect(processExists(otherBroker.pid!)).toBe(true)
      expect(lines(f.out).at(-1)).toBe(`EXIT=${expectedExit}`)
    } finally {
      if (resumer) clearImmediate(resumer)
      if (wrapper.pid && processExists(wrapper.pid)) process.kill(wrapper.pid, 'SIGKILL')
      stopBrokerPid(brokerPid)
      if (otherBroker?.pid && processExists(otherBroker.pid)) process.kill(-otherBroker.pid, 'SIGKILL')
      if (appPid && processExists(appPid)) process.kill(appPid, 'SIGKILL')
    }
    },
  )

  // Runs the core in a child process with the REAL host adapter of `adapterPlatform` (on a POSIX
  // host the darwin adapter's `ps -axo lstart` path runs as-is, with the pass-through plan a non-Linux
  // host gets), each snapshot slowed until the broker is seen, as on a loaded macOS runner.
  const finishingCompanionCases = [...new Map([
    [process.platform, 'normal', 0], [process.platform, 'error', 7],
    ...(process.platform === 'win32' ? [] : [['darwin', 'normal', 0], ['darwin', 'error', 7]]),
  ].map((entry) => [entry.join(':'), entry as [string, 'normal' | 'error', number]])).values()]
  it.each(finishingCompanionCases)('stops the detached broker app-server after a companion end (%s host adapter, %s end, slow process snapshot)', (adapterPlatform, mode, expectedStatus) => {
    const passThrough = adapterPlatform !== 'linux'
    const f = detachedBrokerFixture(mode, passThrough ? '' : 'off')
    const harness = join(f.repo, 'finish-harness.mjs')
    const coreUrl = pathToFileURL(resolve(__dirname, '../../../../plugin/bin/lib/second-opinion-core.mjs')).href
    const adapterUrl = pathToFileURL(resolve(__dirname, '../../../../plugin/bin/lib/host/adapter.mjs')).href
    writeFileSync(harness, finishingHarnessSource(f, coreUrl, adapterUrl, adapterPlatform))
    const result = spawnSync(process.execPath, [harness], {
      env: { ...cliEnv(f.env), HOME: f.home },
      encoding: 'utf8',
      timeout: 20_000,
    })
    const { appPid, brokerPid } = detachedPids(f)
    try {
      expect(result.status, result.stderr).toBe(expectedStatus)
      if (passThrough) expect(lines(f.out)).toContain(`lane sandbox: none (bubblewrap sandbox is Linux-only; this host is ${adapterPlatform}); running with the environment allow-list only`)
      expect(lines(f.out).join('\n')).toMatch(/stopped broker\/app-server process family pid \d+ started by this call/)
      expect(waitFor(() => !processExists(appPid))).toBe(true)
      expect(waitFor(() => !processExists(brokerPid))).toBe(true)
    } finally {
      if (brokerPid && processExists(brokerPid)) {
        if (process.platform === 'win32') spawnSync('taskkill.exe', ['/pid', String(brokerPid), '/t', '/f'])
        else process.kill(-brokerPid, 'SIGKILL')
      }
      if (appPid && processExists(appPid)) process.kill(appPid, 'SIGKILL')
    }
  }, 30_000)

  // The companion records its broker in broker.json and exits at once; every process snapshot taken while
  // it lives misses the broker (a `ps` too slow to list it yet). Ownership must still find the broker this
  // call started — from the broker.json in its private CLAUDE_PLUGIN_DATA root — and stop it.
  const fastCompanionAdapters = [...new Set([process.platform, ...(process.platform === 'win32' ? [] : ['darwin'])])]
  it.each(fastCompanionAdapters)('stops the broker a companion recorded when it exits before any snapshot saw that broker (%s host adapter)', (adapterPlatform) => {
    const passThrough = adapterPlatform !== 'linux'
    const f = detachedBrokerFixture('fast', passThrough ? '' : 'off')
    const harness = join(f.repo, 'fast-harness.mjs')
    const coreUrl = pathToFileURL(resolve(__dirname, '../../../../plugin/bin/lib/second-opinion-core.mjs')).href
    const adapterUrl = pathToFileURL(resolve(__dirname, '../../../../plugin/bin/lib/host/adapter.mjs')).href
    writeFileSync(harness, fastHarnessSource(f, coreUrl, adapterUrl, adapterPlatform))
    const result = spawnSync(process.execPath, [harness], {
      env: { ...cliEnv(f.env), HOME: f.home },
      encoding: 'utf8',
      timeout: 20_000,
    })
    const { appPid, brokerPid } = detachedPids(f)
    try {
      expect(result.status, result.stderr).toBe(0)
      expect(lines(f.out).join('\n')).toContain(`stopped broker/app-server process family pid ${brokerPid} started by this call`)
      expect(waitFor(() => !processExists(appPid))).toBe(true)
      expect(waitFor(() => !processExists(brokerPid))).toBe(true)
    } finally {
      if (brokerPid && processExists(brokerPid)) {
        if (process.platform === 'win32') spawnSync('taskkill.exe', ['/pid', String(brokerPid), '/t', '/f'])
        else process.kill(-brokerPid, 'SIGKILL')
      }
      if (appPid && processExists(appPid)) process.kill(appPid, 'SIGKILL')
    }
  }, 30_000)

  it.each([['at once', 0], ['600 ms late', 600]] as const)('stops the detached broker app-server from the process exit hook (broker starting %s)', (_start, delayMs) => {
    const f = detachedBrokerFixture()
    const brokerFile = join(f.companionDir, 'app-server-broker.mjs')
    writeFileSync(brokerFile, `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${delayMs})\n${readFileSync(brokerFile, 'utf8')}`)
    const harness = join(f.repo, 'exit-harness.mjs')
    const coreUrl = pathToFileURL(resolve(__dirname, '../../../../plugin/bin/lib/second-opinion-core.mjs')).href
    const adapterUrl = pathToFileURL(resolve(__dirname, '../../../../plugin/bin/lib/host/adapter.mjs')).href
    writeFileSync(harness, exitHarnessSource(f, coreUrl, adapterUrl))
    const result = spawnSync(process.execPath, [harness], {
      env: { ...cliEnv(f.env), HOME: f.home },
      encoding: 'utf8',
      timeout: 15_000,
    })
    const { appPid, brokerPid } = detachedPids(f)
    try {
      expect(result.status).toBe(19)
      expect(waitFor(() => !processExists(appPid))).toBe(true)
      expect(waitFor(() => !processExists(brokerPid))).toBe(true)
    } finally {
      if (brokerPid && processExists(brokerPid)) {
        if (process.platform === 'win32') spawnSync('taskkill.exe', ['/pid', String(brokerPid), '/t', '/f'])
        else process.kill(-brokerPid, 'SIGKILL')
      }
      if (appPid && processExists(appPid)) process.kill(appPid, 'SIGKILL')
    }
  }, 30_000)

  it('starts the Codex companion through the lane sandbox, records the sandbox line, and tells ownership the broker PID is namespaced', async () => {
    const f = fixture(true)
    const companion = join(f.repo, 'scripts', 'codex-companion.mjs')
    const brokerInChildPidNamespace = vi.fn()
    const requests: Array<Record<string, unknown>> = []
    const adapter = {
      platform: 'linux',
      createCodexBrokerOwnership: (env: Record<string, string>) => ({ env, capture: vi.fn(), stop: () => [], brokerInChildPidNamespace }),
    }
    const resolveSandbox = (request: Record<string, unknown>) => {
      requests.push(request)
      return { kind: 'bwrap', gitHistoryHidden: true, line: 'lane sandbox: bwrap (codex; writable /fixture)', unreadable: vi.fn(() => []), wrap: () => completedCompanion('ran inside the wrapper') }
    }
    const deps = createSecondOpinionDependencies(adapter, { resolveSandbox })
    deps.resolveCodexCompanion = () => companion

    expect(await runSecondOpinion({ ...f.options, route: 'astra' }, deps, f.env)).toBe(0)
    expect(lines(f.out)).toEqual(['ROUTE=gpt-astra', 'lane sandbox: bwrap (codex; writable /fixture)', 'ran inside the wrapper', '[codex] Turn completed.', 'EXIT=0'])
    expect(brokerInChildPidNamespace).toHaveBeenCalledOnce()
    expect(requests).toEqual([expect.objectContaining({ profile: 'codex', cwd: f.options.repo, paths: { readable: [f.repo] } })])
  })

  it('names output overflow and fails after terminating the owned companion family', async () => {
    const f = fixture(true)
    const companion = join(f.repo, 'overflow-companion.mjs')
    writeFileSync(companion, "process.stdout.write('x'.repeat(1024))\n")
    const stop = vi.fn(() => [])
    const adapter = {
      platform: process.platform,
      endProcessFamily: vi.fn(),
      readProcessSnapshot: () => ({ supported: true, processes: [] }),
      readProcessRelationships: () => ({ status: 'known', processes: [] }),
      createCodexBrokerOwnership: (env: Record<string, string>) => ({ env, capture: vi.fn(), stop }),
    }
    const deps = createSecondOpinionDependencies(adapter, { maxOutputBytes: 64, resolveSandbox: noSandbox })
    deps.resolveCodexCompanion = () => companion

    expect(await runSecondOpinion({ ...f.options, route: 'astra' }, deps, f.env)).toBe(1)
    expect(lines(f.out)).toEqual([
      'ROUTE=gpt-astra',
      'lane sandbox: none (pinned by the test)',
      'REFUSED: Codex companion output exceeded 64 bytes.',
      'EXIT=1',
    ])
    expect(stop).toHaveBeenCalled()
    expect(adapter.endProcessFamily).not.toHaveBeenCalled()
  })

  it('removes process-exit and abort listeners when companion spawning errors', async () => {
    const f = fixture(true)
    const baselineExitListeners = process.listenerCount('exit')
    const signal = {
      aborted: false,
      reason: undefined,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }
    const adapter = {
      platform: process.platform,
      createCodexBrokerOwnership: (env: Record<string, string>) => ({ env, capture: vi.fn(), stop: () => [] }),
    }
    const deps = createSecondOpinionDependencies(adapter)
    deps.resolveCodexCompanion = () => join(f.repo, 'missing-companion.mjs')

    expect(await runSecondOpinion({ ...f.options, route: 'astra', signal }, deps, f.env)).toBe(1)
    expect(process.listenerCount('exit')).toBe(baselineExitListeners)
    expect(signal.removeEventListener).toHaveBeenCalledWith('abort', expect.any(Function))
  })

  it('removes abort and exit listeners when spawn reports an error after sandbox planning', async () => {
    const f = fixture(true)
    const baselineExitListeners = process.listenerCount('exit')
    const signal = { aborted: false, reason: undefined, addEventListener: vi.fn(), removeEventListener: vi.fn() }
    const adapter = {
      platform: process.platform,
      createCodexBrokerOwnership: (env: Record<string, string>) => ({ env, capture: vi.fn(), stop: () => [] }),
    }
    const deps = createSecondOpinionDependencies(adapter, {
      resolveSandbox: () => ({ kind: 'bwrap', gitHistoryHidden: true, line: 'lane sandbox: bwrap (test)', unreadable: vi.fn(() => []), wrap: () => [join(f.repo, 'missing-executable'), []] }),
    })
    deps.resolveCodexCompanion = () => join(f.repo, 'missing-companion.mjs')

    expect(await runSecondOpinion({ ...f.options, route: 'astra', signal }, deps, f.env)).toBe(1)
    expect(signal.addEventListener).toHaveBeenCalledWith('abort', expect.any(Function), { once: true })
    expect(signal.removeEventListener).toHaveBeenCalledWith('abort', expect.any(Function))
    expect(process.listenerCount('exit')).toBe(baselineExitListeners)
  })

  // The real bwrap planner takes POSIX paths; a Windows os.tmpdir() fixture cannot exercise
  // its refusal reasons. The win32 pass-through and ownership cleanup are checked below.
  it.skipIf(process.platform === 'win32')('stops broker ownership and removes its temp root when sandbox planning refuses (Linux planner paths)', async () => {
    const core = process.env.WT_LANE_SECOND_OPINION_TEST_LIB ? await import(pathToFileURL(join(process.env.WT_LANE_SECOND_OPINION_TEST_LIB, 'second-opinion-core.mjs')).href) : { createSecondOpinionDependencies, runSecondOpinion }
    const sandbox = await import(pathToFileURL(join(process.env.WT_LANE_SANDBOX_TEST_LIB ?? resolve(__dirname, '../../../../plugin/bin/lib'), 'host/lane-sandbox.mjs')).href)
    for (const reason of ['no executable selected', 'parent traversal in a readable bind', 'codex realpath is covered'] as const) {
      const f = fixture(true)
      const ownershipRoot = mkdtempSync(join(f.repo, 'broker-ownership-'))
      const stop = vi.fn(() => { rmSync(ownershipRoot, { recursive: true, force: true }); return [] })
      const baseline = process.listenerCount('exit')
      const codex = '/opt/good/bin/codex'
      const env = { ...f.env, HOME: f.home, XDG_STATE_HOME: join(f.home, 'state'), PATH: reason === 'no executable selected' ? '' : '/opt/good/bin' }
      const adapter = {
        platform: 'linux',
        createCodexBrokerOwnership: () => ({ env, capture: vi.fn(), stop }),
      }
      const fs = {
        exists: (file: string) => file !== join(f.repo, '.git'),
        realpath: (file: string) => file,
        isFile: (file: string) => file === codex || isPlannerGit(file),
        isExecutable: (file: string) => file === codex || isPlannerGit(file),
        isDir: (file: string) => reason !== 'codex realpath is covered' || !['/opt/good/bin', '/opt/good', '/opt', '/usr', '/usr/bin', '/usr/local/bin'].includes(file),
        readText: (file: string) => file === join(f.home, '.codex', 'auth.json') ? '{"tokens":{}}' : null,
        isSymlink: () => false, readDirectory: () => [],
        ensureDir: () => {}, ensureFile: () => {}, copy: () => {},
      }
      const resolveSandbox = vi.fn((request: Record<string, unknown>) => sandbox.resolveLaneSandbox({
        ...request,
        paths: { readable: [...(request.paths as { readable: string[] }).readable, ...(reason === 'parent traversal in a readable bind' ? ['/data/a/../b'] : [])] },
        fs, optionEnv: {}, bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat', probe: () => ({ ok: true }),
        runtimeParent: f.home, spawnFn: () => { throw new Error('bridge started before refusal') },
      }))
      const deps = core.createSecondOpinionDependencies(adapter, { resolveSandbox })
      deps.resolveCodexCompanion = () => join(f.repo, 'scripts', 'codex-companion.mjs')
      expect(await core.runSecondOpinion({ ...f.options, route: 'astra' }, deps, f.env)).toBe(1)
      expect(resolveSandbox).toHaveBeenCalledOnce()
      expect(lines(f.out).join('\n')).toMatch(reason === 'no executable selected' ? /no executable selected/ : reason === 'parent traversal in a readable bind' ? /parent traversal in a bind/ : /realpath is covered/)
      expect(stop).toHaveBeenCalledOnce()
      expect(existsSync(ownershipRoot)).toBe(false)
      expect(process.listenerCount('exit')).toBe(baseline)
    }
  })

  it('stops broker ownership and removes its temp root after a win32 pass-through plan', async () => {
    const f = fixture(true)
    const ownershipRoot = mkdtempSync(join(f.repo, 'broker-ownership-'))
    const stop = vi.fn(() => { rmSync(ownershipRoot, { recursive: true, force: true }); return [] })
    const baseline = process.listenerCount('exit')
    // Exercise the Windows spelling even when this test runs on a POSIX CI worker.
    const windowsHome = process.platform === 'win32' ? f.home : 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\home'
    const adapter = {
      platform: 'win32',
      createCodexBrokerOwnership: (env: Record<string, string>) => ({ env: { ...env, HOME: windowsHome }, capture: vi.fn(), stop }),
    }
    const sandbox = await import(pathToFileURL(resolve(__dirname, '../../../../plugin/bin/lib/host/lane-sandbox.mjs')).href)
    const resolveSandbox = vi.fn((request: Record<string, unknown>) => sandbox.resolveLaneSandbox({ ...request, optionEnv: {} }))
    const deps = createSecondOpinionDependencies(adapter, { resolveSandbox })
    deps.resolveCodexCompanion = () => join(f.repo, 'missing-companion.mjs')

    expect(await runSecondOpinion({ ...f.options, route: 'astra' }, deps, f.env)).toBe(1)
    expect(resolveSandbox).toHaveBeenCalledOnce()
    expect((resolveSandbox.mock.calls[0]![0].env as Record<string, string>).HOME).toBe(windowsHome)
    expect(lines(f.out)).toContain('lane sandbox: none (bubblewrap sandbox is Linux-only; this host is win32); running with the environment allow-list only')
    expect(stop).toHaveBeenCalledOnce()
    expect(existsSync(ownershipRoot)).toBe(false)
    expect(process.listenerCount('exit')).toBe(baseline)
  })
}
import { codexAnswer } from '../../../test-support/agent-results.js'
