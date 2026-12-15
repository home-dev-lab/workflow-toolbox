// Private filesystem roots and explicit process/OS adapters around complete production modules.
import * as fs from 'node:fs'
import * as crypto from 'node:crypto'
import * as path from 'node:path'
import * as url from 'node:url'
import * as events from 'node:events'
import * as util from 'node:util'
import { createRequire } from 'node:module'
import ts from 'typescript'
import { inProcessCli } from './in-process-cli.mjs'
import { hostProcessFields, runnerHost } from './host-model.mjs'

const bin = new URL('../../../../../plugin/bin/', import.meta.url)
const builtin = createRequire(import.meta.url)
const unavailable = () => { throw Object.assign(new Error('private host denied'), { code: 'EACCES' }) }
const unexpected = () => { throw new Error('unexpected external dependency') }
const sources = new Map()
const imports = new Map()

function executeModule(file, source, modules, globals) {
  // Reuse the existing loader's compiled execution path through its source option.
  return inProcessCli(file, { source, modules, globals }).exports
}

// The fake process takes its platform and getuid from the host model, so they agree with the files production sees.
export function lanePrivateHost(root, globals = {}, model = runnerHost()) {
  fs.writeFileSync(path.join(root, 'uid-map'), '         0          0 4294967295\n')
  const cache = new Map(), output = { stdout: '', stderr: '' }, emitter = new events.EventEmitter()
  const process = Object.assign(emitter, { env: { HOME: root, WT_LANE_HOST_STATE: path.join(root, 'state') },
    pid: 4242, ppid: 1, ...hostProcessFields(model, () => model.fs.statSync(root).uid), argv: ['/node', '/fixture'], execPath: '/node',
    uptime: () => 0, cwd: () => root, exitCode: 0,
    stdout: Object.assign(new events.EventEmitter(), { write: text => { output.stdout += text; return true } }),
    stderr: Object.assign(new events.EventEmitter(), { write: text => { output.stderr += text; return true } }), exit: unexpected })
  const adapter = { platform: model.platform, readProcessIdentity: () => ({ status: 'known', startIdentity: 'fixture-birth' }),
    readAvailableMemory: () => ({ mib: 8192, source: 'fixture' }),
    readProcessExecutionState: () => ({ status: 'gone' }), readProcessLiveness: () => ({ status: 'gone' }),
    readProcessGroupLiveness: () => ({ status: 'gone' }), readProcessSnapshot: () => ({ processes: [] }) }
  const host = { process, output, adapter, cache, sources: new Map(), serial: 0, fs: model.fs }
  const builtins = hostBuiltins(host)
  const load = (name) => loadModule(new URL(name, bin), host, builtins, globals)
  return { ...host, load }
}

function hostBuiltins(host) {
  const guardedFs = { ...host.fs, readFileSync: (file, ...args) => {
    if (file === '/proc/self/uid_map') return host.fs.readFileSync(path.join(host.process.env.HOME, 'uid-map'), ...args)
    if (typeof file === 'string' && file.startsWith('/proc/')) return unavailable()
    return host.fs.readFileSync(file, ...args)
  } }
  const explicitPath = { ...path, resolve: (...args) => path.resolve(host.process.cwd(), ...args) }
  return { 'node:fs': guardedFs, 'node:path': explicitPath, 'node:url': url, 'node:events': events, 'node:util': util,
    'node:crypto': { ...crypto, randomUUID: () => `fixture-${++host.serial}`, randomBytes: size => Buffer.alloc(size, ++host.serial) },
    'node:os': { constants: { signals: { SIGTERM: 15, SIGINT: 2, SIGHUP: 1 } }, tmpdir: () => host.process.env.HOME,
      userInfo: () => ({ homedir: host.process.env.HOME }), homedir: () => host.process.env.HOME },
    'node:child_process': { spawn: unexpected, spawnSync: unexpected, execFileSync: unexpected },
    'node:timers/promises': { setTimeout: async () => {}, setImmediate: async () => {} } }
}

function loadModule(file, host, builtins, globals) {
  if (host.cache.has(file.href)) return host.cache.get(file.href)
  const stub = moduleStub(file, host)
  if (stub) return stub
  if (!sources.has(file.href)) sources.set(file.href, fs.readFileSync(file, 'utf8'))
  const source = host.sources.get(file.href) ?? sources.get(file.href), modules = { ...builtins }
  if (!imports.has(source)) {
    const syntax = ts.createSourceFile(file.pathname, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
    imports.set(source, syntax.statements.map(statement => statement.moduleSpecifier?.text).filter(Boolean))
  }
  for (const name of imports.get(source)) {
    if (!(name in modules)) modules[name] = name.startsWith('node:') ? builtin(name) : loadModule(new URL(name, file), host, builtins, globals)
  }
  const result = executeModule(file, source, modules, { process: host.process, URL, Date: class extends Date {
    constructor(value = 1_700_000_000_000) { super(value) }
    static now() { return 1_700_000_000_000 }
  }, performance: { now: () => 0, timeOrigin: 1_700_000_000_000 },
  setTimeout: (...args) => globalThis.setTimeout(...args), clearTimeout: timer => globalThis.clearTimeout(timer),
  setInterval: (...args) => globalThis.setInterval(...args), clearInterval: timer => globalThis.clearInterval(timer),
  setImmediate: callback => queueMicrotask(callback), queueMicrotask, ...globals })
  host.cache.set(file.href, result)
  return result
}

function moduleStub(file, host) {
  if (file.href.endsWith('/host/adapter.mjs')) return { hostAdapter: host.adapter }
  if (file.href.endsWith('/host/lane-sandbox.mjs')) return {
    suiteLockCli: () => '/fixture/wt-suite-lock.mjs',
    // Production (lane-sandbox.mjs laneUnsandboxedAtStart): never sandboxed off Linux; on Linux the fixture has bwrap.
    laneUnsandboxedAtStart: () => host.process.platform !== 'linux', laneWritableForLaunch: () => candidate => Boolean(host.process.env.WT_LANE_SANDBOX_WRITE && candidate.startsWith(host.process.env.WT_LANE_SANDBOX_WRITE)),
  }
  return null
}
