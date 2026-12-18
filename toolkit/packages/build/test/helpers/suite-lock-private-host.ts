import * as fs from 'node:fs'
import * as os from 'node:os'
import * as crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import { basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { runInNewContext } from 'node:vm'
import { moduleSandbox } from './module-sandbox.js'

// @ts-expect-error plugin runtime modules have no TypeScript declarations.
type Runtime = typeof import('../../../../../plugin/bin/lib/suite-lock.mjs')

const plugin = resolve(import.meta.dirname, '../../../../../plugin')
const unexpected = () => { throw new Error('unexpected external dependency') }
const uidFor = (root: string, base: typeof fs) => () => base.statSync(root).uid

// `options.files` is the real filesystem under the POSIX mode overlay; a test passes a Windows-shaped one to
// prove the overlay keeps the host's POSIX claim true where Node reports no owner uid and mode 0o666.
export function suiteLockPrivateHost(root: string, options: { files?: typeof fs } = {}) {
  const base = options.files ?? fs
  const clock = { value: 1_700_000_000_000, monotonic: 0 }
  const output = { stdout: '', stderr: '' }
  const stream = (name: keyof typeof output) => Object.assign(new EventEmitter(), {
    write: (text: unknown) => { output[name] += String(text); return true },
  })
  const process = Object.assign(new EventEmitter(), {
    pid: 4242, ppid: 4241, platform: 'linux', argv: ['/node', '/fixture'], execPath: '/node',
    env: { HOME: root, WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: '', WT_SUITE_LOCK_PROJECT: 'fixture' },
    cwd: () => root, getuid: uidFor(root, base), stdout: stream('stdout'), stderr: stream('stderr'),
  })
  const starts = new Map([[4242, 123], [4241, 122], [4343, 124]])
  Object.assign(process, { kill: (pid: number, signal: number) => {
    if (signal !== 0) return unexpected()
    if (!starts.has(pid)) throw Object.assign(new Error('no such process'), { code: 'ESRCH' })
    return true
  } })
  const identity = {
    currentPidNamespace: () => 'pid:[42]', processStartTime: (pid: number) => starts.get(pid) ?? null,
    pidNamespaceHasProcesses: (namespace: string) => namespace === 'pid:[42]',
  }
  const adapter = { readProcessLiveness: (pid: number) => ({ status: pid > 2147483647 ? 'unknown' : starts.has(pid) ? 'alive' : 'gone' }) }
  const globals = privateGlobals(process, clock)
  const childProcess: { spawn: (...args: unknown[]) => unknown; spawnSync: (...args: unknown[]) => unknown; execFileSync: (...args: unknown[]) => unknown } = {
    spawn: unexpected, spawnSync: unexpected, execFileSync: unexpected,
  }
  const modules = privateModules({ root, base }, identity, adapter, globals, childProcess)
  const files = modules['node:fs'] as typeof fs
  const sources = new Map<string, string>()
  const sandbox = moduleSandbox(modules, globals, file => privateSource(file, sources.get(file)))
  return { process, clock, output, starts, identity, adapter, globals, sources, childProcess, files,
    load: (name: string): Runtime => sandbox.load(resolve(plugin, 'bin', name)),
  }
}

function privateSource(file: string, source = fs.readFileSync(file, 'utf8')) {
  if (basename(file) !== 'wt-suite-lock.mjs') return source
  const code = ts.transpileModule(source.replaceAll('import.meta.url', JSON.stringify(pathToFileURL(file).href)), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText.replace(/^#![^\n]*\n/, '')
  return `(async () => { ${code}\n })()`
}

function privateGlobals(process: unknown, clock: { value: number; monotonic: number }) {
  return { process, Date: class extends Date {
    constructor(value: string | number = clock.value) { super(value) }
    static now() { return clock.value }
  }, performance: { now: () => clock.monotonic }, SharedArrayBuffer, Int32Array, AbortController,
  Atomics: { wait: (_array: unknown, _index: number, _value: number, ms: number) => {
    clock.value += ms; clock.monotonic += ms; return 'timed-out'
  } },
  setTimeout: (callback: () => void, ms: number) => {
    const timer = { cancelled: false, unref() { timer.cancelled = true } }
    queueMicrotask(() => { if (!timer.cancelled) { clock.value += ms; clock.monotonic += ms; callback() } })
    return timer
  }, clearTimeout: (timer: { cancelled: boolean }) => { timer.cancelled = true },
  setInterval: () => ({ unref() {} }), clearInterval: () => {}, queueMicrotask }
}

function privateModules({ root, base }: { root: string; base: typeof fs }, identity: object, adapter: object, globals: ReturnType<typeof privateGlobals>, childProcess: object) {
  let serial = 0
  const modules: Record<string, unknown> = {
    'node:fs': { ...privatePosixFiles(base), readlinkSync: (file: string, ...args: unknown[]) => {
      if (file.startsWith('/proc/')) throw Object.assign(new Error('no such file'), { code: 'ENOENT' })
      return Reflect.apply(fs.readlinkSync, fs, [file, ...args])
    } },
    'node:crypto': { ...crypto, randomUUID: () => `11111111-2222-4333-8444-${String(++serial).padStart(12, '0')}` },
    'node:os': { homedir: () => root, tmpdir: () => root, uptime: () => 1000, constants: os.constants },
    'node:child_process': childProcess,
    'node:net': { connect: unexpected, createServer: unexpected },
    'node:timers/promises': { setTimeout: unexpected, setImmediate: unexpected },
  }
  return new Proxy(modules, {
    has: (target, name: string) => name in target || dependency(name, identity, adapter, globals) !== undefined,
    get: (target, name: string) => target[name] ?? dependency(name, identity, adapter, globals),
  })
}

function privatePosixFiles(base: typeof fs = fs) {
  const modes = new Map<string, number>()
  const stat = (file: fs.PathLike, follow: boolean, options?: fs.StatOptions) => {
    const info = follow ? base.statSync(file, options) : base.lstatSync(file, options)
    if (!info) return info
    const mode = (Number(info.mode) & ~0o7777) | (modes.get(String(file)) ?? (info.isDirectory() ? 0o700 : 0o600))
    return Object.assign(info, { mode: typeof info.mode === 'bigint' ? BigInt(mode) : mode })
  }
  return { ...base, statSync: (file: fs.PathLike, options?: fs.StatOptions) => stat(file, true, options), lstatSync: (file: fs.PathLike, options?: fs.StatOptions) => stat(file, false, options),
    chmodSync: (file: fs.PathLike, mode: number) => { base.chmodSync(file, mode); modes.set(String(file), mode) } }
}

export function installSuiteCommandDouble(host: ReturnType<typeof suiteLockPrivateHost>) {
  host.childProcess.spawn = (command: unknown, args: unknown, options: unknown) => {
    if (command !== '/node' || !Array.isArray(args) || args.length !== 2 || args[0] !== '-e') return unexpected()
    const settings = options as { stdio: string; shell: boolean; env: Record<string, string> }
    if (settings.stdio !== 'inherit' || settings.shell !== false) return unexpected()
    const child = Object.assign(new EventEmitter(), { pid: 4343, kill: unexpected })
    queueMicrotask(() => {
      child.emit('spawn')
      const stopped = new Error('fixture exit')
      let status = 0
      const process = { ...host.process, env: settings.env, stdout: host.process.stdout, stderr: host.process.stderr,
        exit: (code: number) => { status = code; throw stopped } }
      try { runInNewContext(String(args[1]), { process, require: (name: string) => {
        if (name !== 'fs' && name !== 'node:fs') return unexpected()
        return fs
      } }) } catch (error) { if (error !== stopped) { child.emit('error', error); return } }
      host.clock.monotonic += 17
      child.emit('exit', status, null)
    })
    return child
  }
}

function dependency(name: string, identity: object, adapter: object, globals: ReturnType<typeof privateGlobals>) {
  if (name.endsWith('/pid-namespace.mjs')) return identity
  if (name.endsWith('/adapter.mjs')) return { hostAdapter: adapter }
  if (name.endsWith('/lane-sandbox.mjs')) return { insideChildUserNamespace: () => false }
  if (name.endsWith('/artifact-server.mjs')) return { pidAlive: (pid: number) => pid > 2147483647 || (adapter as { readProcessLiveness(pid: number): { status: string } }).readProcessLiveness(pid).status !== 'gone' }
  if (name.endsWith('/platform.mjs')) return { hostPlatform: 'linux', readHostPlatform: () => 'linux', suiteLockBootClock: () => ({ uptimeMs: 1_000_000, bootId: 'fixture-boot' }) }
  if (name === 'node:perf_hooks') return { performance: globals.performance }
  return undefined
}
