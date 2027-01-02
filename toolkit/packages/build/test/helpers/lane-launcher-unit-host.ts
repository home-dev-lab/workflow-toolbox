import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { moduleSandbox } from './module-sandbox.js'
import { memoryFiles } from './memory-files.js'
// @ts-expect-error Plain ESM module-linking adapter.
import { sourceFunctions } from '../../../../test-support/source-functions.mjs'

const ROOT = fileURLToPath(new URL('../../../../..', import.meta.url))
const LAUNCHER = path.join(ROOT, 'plugin/bin/wt-lane.mjs')
const forbidden = () => { throw new Error('unexpected external dependency') }

// Load complete modules, replacing only host boundaries. Source reads are committed inputs;
// launcher reads/writes use memory, and all clocks, process identity and environments are explicit.
export function laneLauncherUnitHost() {
  let time = 1_800_000_000_000
  const files = memoryFiles().fs
  const clock = class extends Date {
    constructor(value: string | number = time) { super(value) }
    static override now() { return time }
  }
  const process = { env: {} as NodeJS.ProcessEnv, pid: 4242, platform: 'linux', execPath: '/node',
    argv: ['/node', '/fixture'], uptime: () => 1, cwd: () => '/fixture', stderr: { write: forbidden as (text: unknown) => boolean } }
  const globals = { process, Date: clock, Int32Array, SharedArrayBuffer,
    Atomics: { wait: (_array: unknown, _index: number, _value: number, ms: number) => { time += ms } } }
  const modules: Record<string, unknown> = { 'node:fs': files, 'node:os': {},
    'node:process': { platform: 'linux' },
    'node:child_process': { spawn: forbidden, spawnSync: forbidden },
    './lib/host/entry-guard.mjs': { isInvokedDirectly: () => false },
    './host/suite-lock-project.mjs': {}, './host/launcher-events.mjs': {} }
  const sandbox = moduleSandbox(modules, globals)
  const load = (name: string) => sandbox.load(path.join(ROOT, 'plugin/bin', name))
  const launcherId = sourceFunctions(path.join(ROOT, 'plugin/bin/lib/host/launcher-events.mjs'), ['launcherId'], {}).launcherId
  modules['./host/launcher-events.mjs'] = { launcherId }
  return { files, process, globals, load, now: () => time,
    advance: (ms: number) => { time += ms },
    functions: (names: string[], imports: Record<string, unknown> = {}) => sourceFunctions(LAUNCHER, names, { path, ...globals, ...imports }),
    module: () => isolatedLauncher({ files, process, globals, load }, launcherId),
  }
}

export function launcherParser(host: ReturnType<typeof laneLauncherUnitHost>) {
  return host.module().parse as (args: string[]) => Record<string, unknown> & {
    error?: string; priority?: string; minAvailableMib?: number; lockPriority?: string | null; allowMissingInstall?: boolean
  }
}

type ParserHost = {
  files: ReturnType<typeof memoryFiles>['fs']
  process: { env: NodeJS.ProcessEnv }
  globals: Record<string, unknown>
  load: (name: string) => Record<string, unknown>
}

function isolatedLauncher(host: ParserHost, launcherId: unknown) {
  const modules: Record<string, unknown> = { 'node:fs': host.files,
    'node:path': { ...path.posix, resolve: (...parts: string[]) => path.posix.resolve('/fixture', ...parts) },
    './lib/launcher-routing.mjs': { launcherId, launcherEnvIdentity: () => host.process.env.WT_LAUNCHER_AGENT ?? null },
    './lib/host/entry-guard.mjs': { isInvokedDirectly: () => false },
    './lib/lane-deadline-core.mjs': host.load('lib/lane-deadline-core.mjs'),
    './lib/suite-lock-priority.mjs': host.load('lib/suite-lock-priority.mjs'),
    './lib/host/lane-sandbox.mjs': { laneWritableForLaunch: () => () => false },
    './lib/host/lane-install-readability.mjs': { nodeModulesReadRefusal: () => null },
    './lib/host/lane-host-dir.mjs': { laneWritablePath: () => false, laneHostStateRoot: () => '/host', laneHostDir: () => '/host/fixture' },
  }
  const dependencies = new Proxy(modules, {
    has: (target, name: string) => name in target || name.startsWith('.') || name.startsWith('node:'),
    get: (target, name: string) => target[name] ?? {},
  })
  return moduleSandbox(dependencies, host.globals).load(LAUNCHER)
}
