import path from 'node:path'
import { constants } from 'node:os'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { memoryFiles } from './memory-files.js'
import { moduleSandbox } from './module-sandbox.js'
import { fixturePaths } from '../../../../test-support/fixture-paths.mjs'

class Clock extends Date {
  constructor(value: string | number = 1_800_000_000_000) { super(value) }
  static override now() { return 1_800_000_000_000 }
}

export function consentIntegrationFixture(paths = path.posix) {
  const f = fixturePaths(paths, paths.sep === '\\' ? 'D:\\scratch' : '/scratch')
  const { fs } = memoryFiles(), project = f.file('project'), home = f.file('home'), config = f.file('config')
  const manifest = fileURLToPath(new URL('../../../../../plugin/.claude-plugin/plugin.json', import.meta.url))
  fs.mkdirSync(path.dirname(manifest), { recursive: true })
  fs.writeFileSync(manifest, '{"name":"workflow-toolbox","version":"0.1.0"}')
  for (const dir of [project, home, config]) fs.mkdirSync(dir, { recursive: true })
  const brief = paths.join(project, 'brief.md'); fs.writeFileSync(brief, '# brief\n## Gates\npnpm test\n')
  fs.utimesSync(brief, new Clock(), new Clock())
  let committed = false
  const calls: unknown[][] = []
  const env = { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, PATH: '/fixture/bin' }
  const run = (extra: string[] = []) => launch({ paths, fs, project, brief, env, calls, committed, extra })
  return { project, env, calls, run, commit: () => { committed = true },
    hook: () => hookResult(fs, project, env) }
}

type Launch = {
  paths: typeof path.posix; fs: ReturnType<typeof memoryFiles>['fs']; project: string; brief: string
  env: Record<string, string>; calls: unknown[][]; committed: boolean; extra: string[]
}

async function launch(f: Launch) {
  let stdout = '', stderr = ''
  const process = { argv: ['node', '/fixture/caller'], env: f.env, platform: f.paths.sep === '\\' ? 'win32' : 'linux',
    pid: 42, ppid: 1, execPath: '/fixture/node', uptime: () => 0, cwd: () => f.project, once() {},
    stdout: { write: (s: string) => { stdout += s } }, stderr: { on() {}, write: (s: string) => { stderr += s } } }
  const modules = launchModules(f)
  const entry = fileURLToPath(new URL('../../../../../plugin/bin/wt-lane.mjs', import.meta.url))
  // Like node:fs, realpathSync carries a .native form; the install inspection resolves each directory through it.
  const realpathSync = Object.assign((file: string) => file, { native: (file: string) => { f.fs.statSync(file); return file } })
  const api = moduleSandbox({ ...modules, 'node:fs': { ...f.fs, realpathSync }, 'node:path': f.paths,
    'node:os': { constants, homedir: () => f.env.HOME },
    './lib/host/entry-guard.mjs': { isInvokedDirectly: () => false } },
  { process, Date: Clock, setImmediate: (fn: () => void) => fn(), console }).load(entry)
  const status = await (api.main as (options: object) => Promise<number>)({ argv: [
    '--dir', f.project, '--model', await defaultLaneModel(), '--brief', f.brief, ...f.extra] })
  return { stdout, stderr, status }
}

// The launch needs one allowed lane model; it comes from the single defaults module, never a literal here.
async function defaultLaneModel() {
  const defaults = new URL('../../../../../plugin/bin/lib/executor-defaults.mjs', import.meta.url)
  const { DEFAULT_LANE_MODELS } = (await import(defaults.href)) as { DEFAULT_LANE_MODELS: readonly string[] }
  const [model] = DEFAULT_LANE_MODELS
  assert.ok(model, 'executor-defaults.mjs exports no default lane model')
  return model
}

function launchModules(f: Launch) {
  const host = f.paths.join(f.project, '..', 'host')
  const noop = () => {}
  return {
    'node:child_process': { spawnSync: (bin: string, args: string[]) => {
      assert.equal(bin, 'git')
      assert.deepEqual(Array.from(args), ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', f.project,
        'rev-parse', '--is-inside-work-tree'])
      f.calls.push([bin, args]); return { status: f.committed ? 0 : 128, stdout: f.committed ? 'true\n' : '', stderr: '' }
    } },
    './lib/host/lane-launch-admission.mjs': { withLaneLaunchAdmission: (fn: (lease: object) => unknown) => fn({}) },
    './lib/host/adapter.mjs': { hostAdapter: { readAvailableMemory: () => ({ mib: 4096 }) } },
    './lib/host/lane-host-dir.mjs': { laneHostDir: () => host, laneHostStateRoot: () => host,
      ensureLaneHostDir: () => { f.fs.mkdirSync(host, { recursive: true }); return host }, laneWritablePath: () => false,
      readWorktreeRegular: (file: string) => f.fs.readFileSync(file) },
    './lib/host/lane-sandbox.mjs': { laneWritableForLaunch: () => () => false, laneUnsandboxedAtStart: () => false },
    './lib/lane-model-allowlist.mjs': { laneModelRefusal: () => null },
    './lib/opencode-skill-fence.mjs': { suiteLockCli: () => '/fixture/lock' },
    './lib/lane-supervisor-core.mjs': { readCurrentSupervision: () => null, legacySupervision: () => [],
      inspectProcess: () => { f.calls.push(['inspect']); return { argv: ['node'], startTime: 1 } },
      supervisionPaths: () => ({ dir: host }), writeJsonAtomic: noop, claimCurrentSupervision: noop,
      classifyLane: noop, terminateLane: noop },
  }
}

function hookResult(fs: ReturnType<typeof memoryFiles>['fs'], project: string, env: Record<string, string>) {
  let stdout = ''
  const input = JSON.stringify({ tool_name: 'Bash', cwd: project, tool_input: { command: 'opencode run review' } })
  const process = { env, cwd: () => project, argv: ['node', 'hook'], exitCode: 0,
    platform: 'linux', uptime: () => 0, stderr: { on() {}, write() {} },
    stdout: { write: (s: string) => { stdout += s } } }
  moduleSandbox({ 'node:fs': { ...fs, readFileSync: (file: string | number, encoding?: unknown) =>
    file === 0 ? input : fs.readFileSync(file, encoding) }, 'node:path': path.posix,
  'node:os': { homedir: () => env.HOME } }, { process, Date: Clock, console: { log: (s: string) => { stdout += `${s}\n` } } })
    .load(fileURLToPath(new URL('../../../../../plugin/bin/wt-lane-consent-gate-hook.mjs', import.meta.url)))
  return { stdout, status: process.exitCode }
}
