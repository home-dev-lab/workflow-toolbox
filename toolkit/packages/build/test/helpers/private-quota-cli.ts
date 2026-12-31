import * as fs from 'node:fs'
import type * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import * as url from 'node:url'
import * as crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createContext, runInContext } from 'node:vm'
import ts from 'typescript'
import { processEnds } from './process-ends.mjs'

export const QUOTA_NOW = 1_800_000_000_000
const plugin = new URL('../../../../../plugin/bin/', import.meta.url)
type Options = {
  env?: NodeJS.ProcessEnv, args?: string[], cwd?: string, home: string,
  now?: () => number, fs?: Partial<typeof fs>, promises?: Partial<typeof fsp>,
  probe?: (env: NodeJS.ProcessEnv) => unknown,
  fetch?: (endpoint: string, options: { headers: Record<string, string> }) => unknown, alive?: (pid: number) => boolean,
  source?: (file: string, source: string) => string,
}

function fakeProcess(options: Options, result: { status: number, stdout: string, stderr: string }) {
  const stream = (key: 'stdout' | 'stderr') => Object.assign(new EventEmitter(), {
    write: (value: string) => { result[key] += value; return true },
  })
  return processEnds({ env: { ...options.env }, argv: [] as string[], platform: 'linux', pid: 41, ppid: 7,
    execPath: '/fixture/node', cwd: () => options.cwd ?? options.home,
    stdout: stream('stdout'), stderr: stream('stderr'),
    get exitCode() { return result.status }, set exitCode(code: number) { result.status = code },
    exit: (status: number) => { result.status = status; throw Object.assign(new Error('fixture exit'), { virtualExit: status }) },
  }, code => { result.status = code })
}

function clock(options: Options) {
  return class extends Date {
    constructor(value: string | number = (options.now ?? (() => QUOTA_NOW))()) { super(value) }
    static override now() { return (options.now ?? (() => QUOTA_NOW))() }
  }
}

function childAdapter(options: Options, pending: Array<() => void>) {
  return { spawn: (binary: string, args: string[], settings: { stdio: string[], env: NodeJS.ProcessEnv }) => {
    const index = options.args?.indexOf('--probe') ?? -1
    const expectedProbe = index < 0 ? url.fileURLToPath(new URL('wt-quota-probe.mjs', plugin)) : options.args![index + 1]
    if (binary !== '/fixture/node' || JSON.stringify(args) !== JSON.stringify([expectedProbe]) || settings.stdio.join(',') !== 'ignore,pipe,pipe') throw new Error('unexpected probe invocation')
    if (!settings.env.CLAUDE_CONFIG_DIR || !['0', '1'].includes(settings.env.WT_SESSION_CONFIG_DIR_SET!)) throw new Error('unpinned probe environment')
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => { throw new Error('unexpected kill') } })
    pending.push(() => { const payload = options.probe?.(settings.env)
      child.stdout.emit('data', Buffer.from(JSON.stringify(payload)))
      child.emit('close', 0)
    })
    return child
  } }
}

/** Evaluate complete entries with real private-root fs and explicit fake host boundaries. */
export function quotaCli(name: string, options: Options) {
  const result = { status: 0, stdout: '', stderr: '' }
  const process = fakeProcess(options, result)
  const entry = path.isAbsolute(name) ? url.pathToFileURL(name) : new URL(name, plugin)
  process.argv = ['node', url.fileURLToPath(entry), ...(options.args ?? [])]
  const timers = new Map<number, () => void>()
  const pending: Array<() => void> = []
  let timerId = 0
  const globals = { process, Date: clock(options), URL, AbortController,
    console: { log: (text: string) => { result.stdout += `${text}\n` }, error: (text: string) => { result.stderr += `${text}\n` } },
    fetch: options.fetch ?? (() => { throw new Error('unexpected network') }),
    setTimeout: (callback: () => void, ms: number) => { const id = ++timerId; timers.set(id, callback); if (ms === 0) pending.push(() => { if (timers.delete(id)) callback() }); return id },
    clearTimeout: (id: number) => { timers.delete(id) },
  }
  const fileApi = { ...fs, ...options.fs, writeSync: (fd: number, text: string) => { result[fd === 1 ? 'stdout' : 'stderr'] += text; return Buffer.byteLength(text) } }
  const promises = { readFile: fs.readFileSync, writeFile: fs.writeFileSync, rename: fs.renameSync, ...options.promises }
  const builtins: Record<string, unknown> = { 'node:fs': fileApi, 'node:fs/promises': promises,
    'node:path': path, 'node:url': url, 'node:crypto': { ...crypto, randomUUID: () => 'fixture-id' },
    'node:os': { homedir: () => options.home }, 'node:child_process': childAdapter(options, pending) }
  return finishCli(entry, options, globals, builtins, result, pending)
}

function finishCli(entry: URL, options: Options, globals: object, builtins: Record<string, unknown>, result: { status: number, stdout: string, stderr: string }, pending: Array<() => void>) {
  const realm = createContext({ ...globals, Buffer, Error }, { microtaskMode: 'afterEvaluate' })
  const load = moduleLoader(options, builtins, realm)
  try { realm.done = load(entry, true).done } catch (error) {
    if (isExit(error)) return result
    throw error
  }
  settleEntry(realm, pending)
  return result
}

function isExit(error: unknown) { return error instanceof Error && 'virtualExit' in error }

function settleEntry(realm: ReturnType<typeof createContext>, pending: Array<() => void>) {
  runInContext('globalThis.settled = false; done.then(() => { globalThis.settled = true }, error => { globalThis.failure = error; globalThis.settled = true })', realm)
  for (let count = 0; !realm.settled && count < 1000; count++) { pending.shift()?.(); runInContext('', realm) }
  if (!realm.settled) throw new Error('quota entry left pending work')
  if (realm.failure && !isExit(realm.failure)) throw realm.failure
}

function moduleLoader(options: Options, builtins: Record<string, unknown>, realm: ReturnType<typeof createContext>) {
  const cache = new Map<string, Record<string, unknown>>()
  const load = (file: URL, async = false): Record<string, unknown> => {
    if (cache.has(file.href)) return cache.get(file.href)!
    const original = fs.readFileSync(file, 'utf8')
    const source = options.source?.(url.fileURLToPath(file), original) ?? original
    const modules: Record<string, unknown> = { ...builtins }
    installImports(source, file, modules, options, load)
    const compiled = ts.transpileModule(source.replace(/^#![^\n]*/, '').replaceAll('import.meta.url', JSON.stringify(file.href))
      .replace(/catch\s*\((\w+)\)\s*\{/g, 'catch ($1) { if ($1?.virtualExit !== undefined) throw $1;'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
    const exports = {}
    const require = (name: string) => { if (!(name in modules)) throw new Error(`unprovided import: ${name}`); return modules[name] }
    const wrapper = runInContext(`(${async ? 'async ' : ''}function(require,exports){${compiled}\n})`, realm, { filename: url.fileURLToPath(file) })
    realm.wrapper = wrapper
    realm.moduleRequire = require
    realm.moduleExports = exports
    const done = runInContext('wrapper(moduleRequire, moduleExports)', realm)
    cache.set(file.href, exports)
    return async ? { done } : exports
  }
  return load
}

function installImports(source: string, file: URL, modules: Record<string, unknown>, options: Options, load: (file: URL) => unknown) {
  for (const match of source.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
    const specifier = match[1]!
    if (specifier === './lib/host/process-signal-boundary.mjs') modules[specifier] = { retainProcessOwner: options.alive ?? (() => false) }
    else if (specifier.startsWith('.')) modules[specifier] = load(new URL(specifier, file))
  }
}
