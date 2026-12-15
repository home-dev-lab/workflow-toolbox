import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { posix as path } from 'node:path'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

interface Entry { kind: 'file' | 'dir' | 'link'; text: string; mtimeMs: number }
interface Instrument { directory: string; env: Record<string, string | undefined>; previous: string | undefined }
interface Lifecycle {
  enableChildProcessCoverage: (root: string, env?: Record<string, string | undefined>) => Instrument
  disableChildProcessCoverage: (instrument: Instrument) => void
}

export function coverageSandbox() {
  const entries = new Map<string, Entry>([['/', { kind: 'dir', text: '', mtimeMs: 0 }]])
  const state = { now: 10_000_000, serial: 0 }
  const calls: unknown[][] = []
  const pending: (() => void)[] = []
  const proc = Object.assign(new EventEmitter(), { platform: 'linux', pid: 41, env: {} as Record<string, string | undefined>, kill: (pid: number, signal: string | number) => { calls.push(['kill', pid, signal]) } })
  const files = memoryFiles(entries, state, calls)
  const modules = { 'node:fs': files, 'node:path': path, 'node:child_process': { execFileSync: () => { throw new Error('unexpected external process') } } }
  const source = readFileSync(new URL('../scripts/child-process-coverage-lifecycle.mjs', import.meta.url), 'utf8')
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, allowJs: true } }).outputText
  const exports = {} as Lifecycle
  runInNewContext(compiled, { exports, require: (name: keyof typeof modules) => modules[name], process: proc,
    Date: { now: () => state.now }, queueMicrotask: (fn: () => void) => pending.push(fn) })
  const flush = () => { while (pending.length) pending.shift()!() }
  const initialize = () => initializeProvider(exports)
  return { ...exports, entries, state, calls, proc, files, flush, initialize }
}

function initializeProvider(lifecycle: Lifecycle) {
  class Base {
    options = { reportsDirectory: '/reports' }
    initialize() {}
  }
  const modules = {
    'node:fs': { rmSync() {} }, 'node:fs/promises': {}, 'node:path': path, 'node:url': {},
    '@vitest/coverage-v8': {}, '@vitest/coverage-v8/dist/provider.js': { V8CoverageProvider: Base },
    './coverage-stamp.mjs': { readTreeIdentity: () => ({}) }, './child-process-coverage-lifecycle.mjs': lifecycle,
  }
  const source = readFileSync(new URL('../scripts/child-process-coverage-provider.mjs', import.meta.url), 'utf8')
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, allowJs: true } }).outputText
  const exports = {} as { default: { getProvider: () => Promise<{ initialize: (ctx: unknown) => void }> } }
  runInNewContext(compiled, { exports, require: (name: keyof typeof modules) => modules[name] })
  return exports.default.getProvider()
}

function memoryFiles(entries: Map<string, Entry>, state: { now: number; serial: number }, calls: unknown[][]) {
  const get = (name: string) => {
    const entry = entries.get(name)
    if (!entry) throw Object.assign(new Error(`missing ${name}`), { code: 'ENOENT' })
    return entry
  }
  const stat = (name: string) => {
    const entry = get(name)
    return { mtimeMs: entry.mtimeMs, isFile: () => entry.kind === 'file', isDirectory: () => entry.kind === 'dir', isSymbolicLink: () => entry.kind === 'link' }
  }
  const put = (name: string, entry: Entry) => {
    const parent = memoryPath(entries, path.dirname(name))
    if (get(parent).kind !== 'dir') throw new Error('parent is not a directory')
    entries.set(path.join(parent, path.basename(name)), entry)
  }
  const mkdirSync = (name: string, options?: { recursive?: boolean }) => {
    if (entries.has(name)) return
    if (options?.recursive && !entries.has(path.dirname(name))) mkdirSync(path.dirname(name), options)
    put(name, { kind: 'dir', text: '', mtimeMs: state.now })
    calls.push(['mkdir', name, options])
  }
  return { constants: { O_RDONLY: 0, O_NOFOLLOW: 131072 }, lstatSync: stat, mkdirSync,
    readdirSync: (name: string, options?: { withFileTypes?: boolean }) => {
      const directory = memoryPath(entries, name)
      get(directory)
      const names = [...entries.keys()].filter((key) => key !== directory && path.dirname(key) === directory).map((key) => path.basename(key))
      return options?.withFileTypes ? names.map((child) => ({ name: child, ...stat(path.join(directory, child)) })) : names
    },
    mkdtempSync: (prefix: string) => { const name = `${prefix}${++state.serial}`; mkdirSync(name); return name },
    readFileSync: (name: string) => { calls.push(['read', name]); const entry = get(memoryPath(entries, name)); if (entry.kind !== 'file') throw new Error('not a file'); return entry.text },
    writeFileSync: (name: string, text: string, options?: unknown) => { calls.push(['write', name, text, options]); put(name, { kind: 'file', text, mtimeMs: state.now }) },
    renameSync: (from: string, to: string) => { calls.push(['rename', from, to]); put(to, get(from)); entries.delete(from) },
    rmSync: (name: string, options: unknown) => { calls.push(['rm', name, options]); for (const key of entries.keys()) if (key === name || key.startsWith(`${name}/`)) entries.delete(key) },
  }
}

function memoryPath(entries: Map<string, Entry>, name: string): string {
  const parts = name.split('/').filter(Boolean)
  let result = '/'
  for (const part of parts) {
    result = path.join(result, part)
    const entry = entries.get(result)
    if (entry?.kind === 'link') result = entry.text
  }
  return result
}
