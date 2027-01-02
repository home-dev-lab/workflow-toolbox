import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { laneLauncherUnitHost, launcherParser } from './helpers/lane-launcher-unit-host.js'
import { moduleSandbox } from './helpers/module-sandbox.js'
// @ts-expect-error ESM module-linking adapter.
import { sourceFunctions } from '../../../test-support/source-functions.mjs'

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const PROCESS_CAPTURE_RETRY_MS = 10
const PROCESS_CAPTURE_SCHEDULING_MARGIN_MS = 100
const DARWIN_PROVIDER_MISS_TTL_MS = 100
const parse = (args: string[]) => launcherParser(laneLauncherUnitHost())(args)

function installCheck() {
  const host = laneLauncherUnitHost()
  host.files.mkdirSync('/fixture', { recursive: true })
  host.files.mkdirSync('/fixture/node_modules/.pnpm', { recursive: true })
  host.files.writeFileSync('/fixture/pnpm-lock.yaml', 'lockfileVersion: 9.0\n')
  host.files.writeFileSync('/fixture/node_modules/.pnpm/lock.yaml', 'lockfileVersion: 9.0\n')
  const read = vi.fn(() => 'Refused: linked dependencies are outside the lane sandbox readable/writable set')
  const sandbox = () => ({ kind: 'bwrap' })
  const { missingInstallRefusal } = host.functions(['missingInstallRefusal'], {
    existsSync: host.files.existsSync, readdirSync: host.files.readdirSync, readFileSync: host.files.readFileSync,
    installProblemOf: () => null, nodeModulesReadRefusal: read, resolveLaneInstallSandbox: sandbox,
  })
  return { read, sandbox, check: () => missingInstallRefusal('/fixture') }
}

describe('wt-lane install namespace validation', () => {
  it('checks namespace readability even when every install marker matches', () => {
    const run = installCheck()
    expect(run.check(), 'matching lockfiles must not bypass sandbox readability').toContain('outside the lane sandbox readable/writable set')
    expect(run.read).toHaveBeenCalledExactlyOnceWith(['/fixture'], expect.any(Function))
  })
})

const installRoots: string[] = []
afterEach(() => { for (const root of installRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })

function installNamespace(hidden = true) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'install-namespace-')); installRoots.push(root)
  const project = path.join(root, 'project'), target = path.join(root, 'outside')
  fs.mkdirSync(project); fs.mkdirSync(target)
  fs.writeFileSync(path.join(project, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  const modules = path.join(project, 'node_modules')
  fs.symlinkSync(target, modules, 'junction')
  const dispose = vi.fn(), wrap = vi.fn(() => ['/fixture/probe', []])
  const sandbox = { kind: 'bwrap', env: {}, wrap, dispose }
  const run = vi.fn((_command: string, _args: string[], options: { input: string }) => {
    const entries = (JSON.parse(options.input) as string[]).map(file => {
      const stat = fs.statSync(file, { bigint: true })
      return [file, hidden ? { unknown: 'ENOENT' } : `${stat.dev}:${stat.ino}`]
    })
    return { status: 0, stdout: JSON.stringify(Object.fromEntries(entries)) }
  })
  const loaded = moduleSandbox({ 'node:child_process': { spawnSync: run },
    './lane-sandbox.mjs': { laneSandboxReadRemedyAllowed: () => true },
  }, { process: { platform: process.platform, execPath: process.execPath }, Buffer }).load(path.join(ROOT, 'plugin/bin/lib/host/lane-install-readability.mjs'))
  const check = loaded.nodeModulesReadRefusal as (candidates: string[], resolve: () => object) => string | null
  return { project, target, modules, sandbox, run, dispose, check: (override = sandbox) => check([project], () => override) }
}

describe('install readability probes the actual namespace once', () => {
  it('refuses hidden linked dependencies with an offline remedy and disposes the sandbox', () => {
    const f = installNamespace()
    expect(f.check()).toContain(`real target ${fs.realpathSync.native(f.target)}`)
    expect(f.check()).toContain('CI=true pnpm install --frozen-lockfile --offline')
    expect(f.check()).toContain('WT_LANE_SANDBOX_READ=')
    expect(f.run.mock.calls[0]![2].input).toContain('node_modules')
    expect(f.dispose).toHaveBeenCalledTimes(3)
  })
  it('accepts identical visible installs and skips probing unsandboxed hosts', () => {
    const f = installNamespace(false)
    expect(f.check()).toBeNull()
    f.run.mockClear()
    expect(f.check({ ...f.sandbox, kind: 'none' })).toBeNull()
    expect(f.run).not.toHaveBeenCalled()
    expect(f.dispose).toHaveBeenCalledTimes(2)
  })
  it('names a failed probe exit status and still disposes its sandbox', () => {
    const f = installNamespace()
    f.run.mockReturnValue({ status: 3, stdout: '' })
    expect(f.check()).toContain('install-probe-unknown: 3')
    expect(f.dispose).toHaveBeenCalledOnce()
  })
})

describe('install tree discovery follows containers rather than payloads', () => {
  const tree = () => moduleSandbox({}, { process, Buffer }).load(path.join(ROOT, 'plugin/bin/lib/host/lane-install-tree.mjs'))
  it('inspects nested workspaces, stores and second-hop package links', () => {
    const f = installNamespace(false), nested = path.join(f.project, 'packages', 'app', 'node_modules')
    fs.mkdirSync(path.dirname(nested), { recursive: true }); fs.symlinkSync(f.target, nested, 'junction')
    const local = path.join(f.project, 'local-package')
    fs.mkdirSync(local)
    fs.symlinkSync(local, path.join(f.target, 'package'), 'junction')
    fs.symlinkSync(f.target, path.join(local, 'dependency'), 'junction')
    const inspect = tree().inspectInstallTree as (paths: string[], options?: object) => { paths: { modules: string }[], discoveryTruncated: boolean }
    const result = inspect([f.project])
    expect(result.paths.map(item => item.modules)).toContain(nested)
    expect(result.paths.some(item => item.modules.endsWith(path.join('node_modules', 'package', 'dependency')))).toBe(true)
    expect(inspect([f.project], { workspaceLimit: 1 }).discoveryTruncated).toBe(true)
    expect(() => inspect([f.project], { limit: 1 })).toThrow('entry budget 1 exceeded')
    expect(() => inspect([f.project], { enumerationLimit: 1 })).toThrow('enumeration budget 1 exceeded')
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
    expect(parse(['--dir', '.', '--model', 'test/model', '--brief', 'brief.md', flag!, value!])).toEqual({ error: `${flag} must be a ${bound} number of seconds` })
  })
})

describe('wt-lane memory and termination evidence seams', () => {
  it('treats a blank memory-floor environment value as the default', () => {
    const host = laneLauncherUnitHost()
    host.process.env.WT_LANE_MIN_AVAILABLE_MIB = '  \t '
    expect(launcherParser(host)(['--dir', '.', '--model', 'test/model', '--brief', 'brief.md']).minAvailableMib).toBe(1024)
  })
  it('permits an unavailable memory source only when the configured floor is zero', () => {
    const { assertLaunchMemory } = laneLauncherUnitHost().functions(['assertLaunchMemory'])
    const unavailable = () => ({ mib: null, source: 'available memory on aix', reason: 'unsupported platform' })
    expect(() => assertLaunchMemory(false, 0, unavailable)).not.toThrow()
    expect(() => assertLaunchMemory(false, 1, unavailable)).toThrow('available memory is unknown')
  })
  registerSignalEvidence()
})

function signalCause() {
  return laneLauncherUnitHost().functions(['identifySignalCause', 'journalEvidence', 'commandOutput']).identifySignalCause
}

function registerSignalEvidence() {
  it('classifies a captured earlyoom journal line for the exact child pid', () => {
    const line = '2026-09-22T11:52:43+0100 host earlyoom[900]: sending SIGTERM to process 4242 uid 1000 "opencode": badness 974, VmRSS 488 MiB'
    const run = () => ({ status: 0, stdout: `${line}\n` })
    expect(signalCause()(4242, 'SIGTERM', { platform: 'linux', startedAt: 1_790_079_163_000, run }))
      .toEqual({ signal: 'SIGTERM', cause: 'earlyoom', evidence: line })
  })
  it('classifies kernel OOM evidence after an empty earlyoom journal', () => {
    let calls = 0
    const line = 'Sep 22 11:52:43 host kernel: Out of memory: Killed process 4242 (opencode) total-vm:1234kB'
    const run = () => ({ status: 0, stdout: ++calls === 1 ? '' : `${line}\n` })
    expect(signalCause()(4242, 'SIGKILL', { platform: 'linux', run }))
      .toEqual({ signal: 'SIGKILL', cause: 'kernel-oom', evidence: line })
  })
  it('does not blame a lane when its pid is only another number on an OOM journal line', () => {
    const line = '2026-09-22T11:52:43+0100 host earlyoom[4242]: sending SIGTERM to process 9999 uid 1000 "other": badness 974, VmRSS 4242 MiB'
    const run = () => ({ status: 0, stdout: `${line}\n` })
    expect(signalCause()(4242, 'SIGTERM', { platform: 'linux', run }))
      .toEqual({ signal: 'SIGTERM', cause: 'unknown' })
  })
  it('reports unknown when journalctl is unavailable or the platform has no journal', () => {
    const unavailable = () => ({ status: null, error: Object.assign(new Error('missing'), { code: 'ENOENT' }), stdout: '' })
    expect(signalCause()(4242, 'SIGTERM', { platform: 'linux', run: unavailable })).toEqual({ signal: 'SIGTERM', cause: 'unknown' })
    expect(signalCause()(4242, 'SIGTERM', { platform: 'darwin', run: () => { throw new Error('must not run') } })).toEqual({ signal: 'SIGTERM', cause: 'unknown' })
  })
}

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

function workerEnv() {
  return laneLauncherUnitHost().load('lib/lane-worker-env.mjs').laneWorkerEnv as (env: NodeJS.ProcessEnv, priority: string | null) => NodeJS.ProcessEnv
}

describe('wt-lane --lock-priority carries the card suite-lock level to the lane host broker', () => {
  const base = ['--dir', '.', '--model', 'test/model', '--brief', 'brief.md']
  it('leaves an absent ambient priority absent and silently resolves the child default', () => {
    const ambient = { PATH: '/bin' }, host = laneLauncherUnitHost()
    const warning = vi.fn()
    host.process.stderr.write = warning
    const laneWorkerEnv = host.load('lib/lane-worker-env.mjs').laneWorkerEnv as ReturnType<typeof workerEnv>
    const env = laneWorkerEnv(ambient, null)
    expect(Object.hasOwn(ambient, 'WT_SUITE_LOCK_PRIORITY')).toBe(false)
    expect(env.WT_SUITE_LOCK_PRIORITY).toBe('P2')
    expect(env.WT_SUITE_LOCK_PRIORITY).not.toBe('undefined')
    expect(warning).not.toHaveBeenCalled()
  })
  it('accepts P0, P1 and P2 in any case, normalised to upper case; absent declares nothing', () => {
    expect(parse(base).lockPriority, 'no flag: the host resolves ambient WT_SUITE_LOCK_PRIORITY, else P2').toBeNull()
    expect([['P0'], ['p1'], ['p2']].map(([value]) => parse([...base, '--lock-priority', value!]).lockPriority)).toEqual(['P0', 'P1', 'P2'])
  })
  it.each([['release'], ['Release'], ['P3'], ['urgent'], [''], [null]])('refuses %j at parsing, naming --lock-priority', (value) => {
    const error = parse(value === null ? [...base, '--lock-priority'] : [...base, '--lock-priority', value!]).error
    expect(error).toContain('--lock-priority must be P0, P1 or P2')
    if (value?.toLowerCase() === 'release') expect(error).toContain('release is reserved to the main session')
  })
  registerWorkerEnvChoices()
})

function registerWorkerEnvChoices() {
  it('the worker env carries the declared level over an ambient one, and keeps an ambient pnpm choice', () => {
    const laneWorkerEnv = workerEnv()
    const ambient = { PATH: '/bin', WT_SUITE_LOCK_PRIORITY: 'P2', pnpm_config_verify_deps_before_run: 'false' }
    expect(laneWorkerEnv(ambient, 'P0')).toEqual({ ...ambient, WT_SUITE_LOCK_CONTEXT: 'lane', WT_SUITE_LOCK_PRIORITY: 'P0' })
    expect(ambient.WT_SUITE_LOCK_PRIORITY, 'the launcher env itself is not mutated').toBe('P2')
    expect(laneWorkerEnv(ambient, null)).toEqual({ ...ambient, WT_SUITE_LOCK_CONTEXT: 'lane' })
    expect(laneWorkerEnv({ PATH: '/bin' }, null)).toEqual({ PATH: '/bin', pnpm_config_verify_deps_before_run: 'false', WT_SUITE_LOCK_CONTEXT: 'lane', WT_SUITE_LOCK_PRIORITY: 'P2' })
  })
  it('the worker env carries the declared level over an ambient one, else defaults to P2', () => {
    const laneWorkerEnv = workerEnv()
    const ambient = { PATH: '/bin', WT_SUITE_LOCK_PRIORITY: 'P2' }
    expect(laneWorkerEnv(ambient, 'P0')).toEqual({ PATH: '/bin', pnpm_config_verify_deps_before_run: 'false', WT_SUITE_LOCK_CONTEXT: 'lane', WT_SUITE_LOCK_PRIORITY: 'P0' })
    expect(ambient.WT_SUITE_LOCK_PRIORITY, 'the launcher env itself is not mutated').toBe('P2')
    expect(laneWorkerEnv(ambient, null)).toEqual({ ...ambient, pnpm_config_verify_deps_before_run: 'false', WT_SUITE_LOCK_CONTEXT: 'lane' })
    expect(laneWorkerEnv({ PATH: '/bin' }, null)).toEqual({ PATH: '/bin', pnpm_config_verify_deps_before_run: 'false', WT_SUITE_LOCK_CONTEXT: 'lane', WT_SUITE_LOCK_PRIORITY: 'P2' })
  })
}

function virtualProcessCapture() {
  const host = laneLauncherUnitHost()
  const functions = host.functions(['inspectStartedProcess'], { windowsImage: host.load('lib/windows-image.mjs').windowsImage })
  const provider = sourceFunctions(path.join(ROOT, 'plugin/bin/lib/lane-supervisor-core.mjs'), [
    'runEvidence', 'darwinProcessTable', 'darwinCwd', 'processStartSeconds', 'inspectDarwinProcess',
  ], { ...host.globals, Date: { now: host.now, parse: () => 1_790_079_163_000 }, DARWIN_PROCESS_TABLE_TTL_MS: 500,
    darwinProcessTableCache: new WeakMap(), darwinCwdCache: new WeakMap() })
  return { ...functions, ...provider, now: host.now, advance: host.advance }
}

describe('wt-lane provider identity capture', () => {
  it('retries missing and empty-argv reads while retaining the real start time', () => {
    const capture = virtualProcessCapture()
    const real = { pid: 4242, argv: ['/node', '-e', 'fixture'], startTime: 77, groupId: 4242, cwd: null }
    const reads = [null, { ...real, argv: [], startTime: 76 }, real]
    const identity = capture.inspectStartedProcess(() => reads.shift(), real.pid, { platform: 'linux', timeoutMs: 5_000 }).identity
    expect(identity?.argv).toEqual(real.argv)
    expect(identity?.startTime).toBe(real.startTime)
  })
  it('uses an explicitly approximate spawn clock, never the unrelated performance time origin, for Windows fallback identity', () => {
    const capture = virtualProcessCapture(), spawnedAt = 1234
    const expectedArgv = ['C:\\node.exe', '--worker']
    const result = capture.inspectStartedProcess(() => null, 42, { platform: 'win32', timeoutMs: 20, expectedArgv, spawnedAt })
    expect(result.identity).toMatchObject({ pid: 42, argv: expectedArgv, startTime: spawnedAt, startTimeApproximate: true })
    expect(result.unavailable).toBe('unavailable (powershell); using spawn-time identity')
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
  registerDarwinCaptureCases()
})

function registerDarwinCaptureCases() {
  it('waits through a transient Darwin shell transcript before capturing the stable command', () => {
    const start = 'Wed Sep 16 12:34:56 2026'
    const commands = ['(bash)', '(bash)', '/usr/local/bin/node lane.mjs --worker']
    const execFile = (program: string) => program === 'ps'
      ? { status: 0, stdout: `  42 ${start}   42 S ${commands.shift() ?? '/usr/local/bin/node lane.mjs --worker'}\n` }
      : { status: 0, stdout: 'p42\nfcwd\nn/private/var/folders/lane\n' }
    const capture = virtualProcessCapture()
    const inspect = (pid: number, options: { captureCwd?: boolean }) => capture.inspectDarwinProcess(pid, execFile, options.captureCwd !== false)
    expect(inspect(42, {})?.argv).toEqual(['(bash)'])
    expect(capture.inspectStartedProcess(inspect, 42, { platform: 'darwin', timeoutMs: 2_000 }).identity?.argv)
      .toEqual(['/usr/local/bin/node lane.mjs --worker'])
  })
  it('captures Darwin cwd once when lsof takes two seconds', () => {
    const capture = virtualProcessCapture()
    let lsofCalls = 0
    const execFile = (program: string) => {
      if (program === 'lsof') { lsofCalls += 1; capture.advance(2_000); return { status: 0, stdout: 'p42\nfcwd\nn/private/var/folders/lane\n' } }
      return { status: 0, stdout: '  42 Wed Sep 16 12:34:56 2026   42 S /usr/local/bin/node lane.mjs --worker\n' }
    }
    const inspect = (pid: number, options: { captureCwd?: boolean }) => capture.inspectDarwinProcess(pid, execFile, options.captureCwd !== false)
    const started = capture.now()
    expect(capture.inspectStartedProcess(inspect, 42, { platform: 'darwin', timeoutMs: 5_000 }).identity?.cwd).toBe('/private/var/folders/lane')
    expect(capture.now() - started).toBeLessThan(3_000)
    expect(lsofCalls).toBe(1)
  })
  it('records a source-specific unavailable state instead of a synthetic identity', () => {
    expect(virtualProcessCapture().inspectStartedProcess(() => null, 42, { platform: 'darwin', timeoutMs: PROCESS_CAPTURE_RETRY_MS * 2 })).toEqual({ identity: null, unavailable: 'unavailable (ps)' })
    const classify = unavailableClassifier()
    expect(classify({ runId: '42-1', state: 'running', workerPid: 42, workerArgv: null, workerStartTime: null, workerIdentity: 'unavailable (ps)', childPid: null, childArgv: null }, { platform: 'darwin' }))
      .toMatchObject({ status: 'unknown', reason: 'worker identity unavailable (ps)' })
  })
}

function unavailableClassifier() {
  return sourceFunctions(path.join(ROOT, 'plugin/bin/lib/lane-supervisor-core.mjs'), [
    'classifyLane', 'classifyLaneRecord', 'classifyLaneIdentities', 'classifyGoneOrLaunching', 'classifyGoneWorker', 'classifyUnknownIdentity',
  ], { DEFAULT_PROC_ROOT: '/fixture/proc', inspectProcess: () => null, processExists: () => null,
    processState: () => null, identityStatus: () => 'unknown' }).classifyLane
}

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
    const host = laneLauncherUnitHost(), caller = { PATH: '/bin', [name]: 'true' }
    const external = host.load('lib/external-model-env.mjs')
    const opencode = sourceFunctions(path.join(ROOT, 'plugin/bin/lib/opencode-skill-fence.mjs'), ['opencodeChildEnv'], {
      ...host.globals, ...external, OPENCODE_CHILD_FENCE: { OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: 'true', OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: 'true' },
    }).opencodeChildEnv
    const worker = host.load('lib/lane-worker-env.mjs')
    const laneOpencodeChildEnv = host.functions(['laneOpencodeChildEnv'], { ...worker, opencodeChildEnv: opencode }).laneOpencodeChildEnv
    const child = (worker.laneWorkerEnv as ReturnType<typeof workerEnv>)(laneOpencodeChildEnv(caller, 'openai/example'), null)
    expect(child[name]).toBe('true')
    expect(Object.keys(child).filter((key) => key.toLowerCase() === 'pnpm_config_verify_deps_before_run')).toEqual([name])
  })
})

it('a worker environment carries the declared level, else P2, and disables dependency verification', () => {
  expect(workerEnvironmentReceipt('P0')).toEqual({ WT_SUITE_LOCK_CONTEXT: 'lane', WT_SUITE_LOCK_PRIORITY: 'P0', pnpm_config_verify_deps_before_run: 'false' })
  expect(workerEnvironmentReceipt(null)).toEqual({ WT_SUITE_LOCK_CONTEXT: 'lane', WT_SUITE_LOCK_PRIORITY: 'P2', pnpm_config_verify_deps_before_run: 'false' })
})

function workerEnvironmentReceipt(priority: string | null) {
  let environment: NodeJS.ProcessEnv | undefined
  const child = { pid: 42, spawnargs: ['/node', '--worker'] }, stdio = ['ignore', 'ignore', 'pipe']
  const functions = laneLauncherUnitHost().functions(['spawnDetachedLaneWorker'], {
    process: { execPath: '/node', platform: 'linux', env: {} }, Date: { now: () => 1234 }, laneWorkerEnv: workerEnv(),
    spawnWithLaneLogStderr: (file: string, run: (streams: string[]) => unknown) => { expect(file).toBe('/log'); return run(stdio) },
    spawn: (command: string, args: string[], options: { detached: boolean, stdio: string[], env: NodeJS.ProcessEnv }) => {
      expect([command, args, options.detached, options.stdio]).toEqual(['/node', ['--worker'], true, stdio])
      environment = options.env
      return child
    }, writeLaneStage: () => undefined, publishDetachedLaneWorker: () => 0,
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

describe('wt-lane dependency install policy', () => {
  it.each([
    ['pnpm-lock.yaml', 'pnpm install --frozen-lockfile', 'node_modules/.pnpm/lock.yaml is missing'],
    ['package-lock.json', 'npm ci', 'node_modules/.package-lock.json is missing'],
    ['yarn.lock', 'yarn install --frozen-lockfile', 'node_modules is missing or empty'],
    ['bun.lock', 'bun install --frozen-lockfile', 'node_modules is missing or empty'],
    ['bun.lockb', 'bun install --frozen-lockfile', 'node_modules is missing or empty'],
  ])('refuses a missing %s install without invoking a package manager', (lockfile, command, problem) => {
    const host = laneLauncherUnitHost(), files = host.files
    files.mkdirSync('/fixture/app', { recursive: true })
    files.writeFileSync(`/fixture/app/${lockfile}`, '{}\n')
    const refusal = (host.module().missingInstallRefusal as (dir: string) => string)('/fixture')
    expect(refusal).toContain('dependencies of /fixture/app are not installed')
    expect(refusal).toContain(problem)
    expect(refusal).toContain(`Run on the host first: (cd /fixture/app && ${command})`)
    expect(refusal).toContain('--allow-missing-install')
  })
  it('accepts CRLF pnpm checkout bytes only when the installed content matches', () => {
    const host = laneLauncherUnitHost(), files = host.files
    files.mkdirSync('/fixture/node_modules/.pnpm', { recursive: true })
    files.writeFileSync('/fixture/pnpm-lock.yaml', 'lockfileVersion: 9.0\r\nimporters: {}\r\n')
    files.writeFileSync('/fixture/node_modules/.pnpm/lock.yaml', 'lockfileVersion: 9.0\nimporters: {}\n')
    const refusal = host.module().missingInstallRefusal as (dir: string) => string | null
    expect(refusal('/fixture')).toBeNull()
    files.writeFileSync('/fixture/node_modules/.pnpm/lock.yaml', 'lockfileVersion: 9.0\nimporters: { other: {} }\n')
    expect(refusal('/fixture')).toContain('differs from pnpm-lock.yaml')
  })
})
