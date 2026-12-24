import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { moduleSandbox } from './module-sandbox.js'
// @ts-expect-error shared runtime clock has no declarations
import { fixedDate } from './unit-host-clock.mjs'

type Environment = Record<string, string | undefined>
type Options = { input?: string; env?: Environment; encoding?: string; filesystem?: FilesystemDecorator; clock?: () => number }
/** Optional seam over the private filesystem, e.g. a read that fails the way one OS fails it. */
export type FilesystemDecorator = (files: typeof fs) => typeof fs
const instant = 1_797_120_000_000
const roots = new Set<string>()
const repository = fileURLToPath(new URL('../../../../../', import.meta.url)).replace(/[\\/]$/, '')

/** Register an existing caller-owned temporary directory for in-process CLI fixtures. */
export function allowPrivateRoot(root: string) {
  roots.add(resolve(root))
  roots.add(resolve(fs.realpathSync(root)))
}

export function mkdtempSync(prefix: string) {
  const root = fs.mkdtempSync(prefix)
  roots.add(resolve(root))
  // The OS may hand back another spelling of the same directory (macOS: /var/folders -> /private/var/folders).
  roots.add(resolve(fs.realpathSync(root)))
  return root
}

function privateFilesystem() {
  const adapter = { ...fs }
  for (const method of ['readFileSync', 'writeFileSync', 'appendFileSync', 'existsSync', 'statSync', 'lstatSync', 'readdirSync', 'realpathSync', 'openSync', 'mkdirSync', 'rmSync', 'copyFileSync', 'renameSync'] as const) {
    const operation = fs[method]
    Object.assign(adapter, { [method]: (file: unknown, ...args: unknown[]) => {
      const path = typeof file === 'string' ? resolve(file) : ''
      if (path && ![repository, ...roots].some((root) => path === root || path.startsWith(`${root}${sep}`))) {
        if (method === 'existsSync') return false
        throw Object.assign(new Error(`ENOENT: private fixture has no ${String(file)}`), { code: 'ENOENT' })
      }
      return Reflect.apply(operation, fs, [file, ...args])
    } })
  }
  return adapter
}

/** Execute the original entry and all its imports, with real files in caller-owned roots. */
export function privateRuntime(home: string, env: Environment = {}, input = '', args: string[] = [], filesystem: FilesystemDecorator = (files) => files, clock?: () => number) {
  let stdout = '', stderr = '', status = 0
  // A given clock replaces performance.now() only.
  let now = instant
  const exit = new Error('private CLI exit')
  const process = { env, argv: ['node', ...args], execPath: 'node', pid: 42, ppid: 1, platform: 'linux',
    cwd: () => home, getuid: () => 1000, on: () => {},
    stdout: { write: (text: string) => { stdout += text; return true } },
    stderr: { write: (text: string) => { stderr += text; return true } },
    get exitCode() { return status }, set exitCode(value: number) { status = value },
    exit: (code: number) => { status = code; throw exit } }
  const unavailable = () => { throw new Error('unexpected external dependency') }
  const spawnSync = (binary: string, argv: string[], options: Options) => {
    if (binary !== 'node' || !['wt-memory-index-check.mjs', 'wt-check-observer-pairing.mjs'].includes(basename(argv[0]!))) unavailable()
    return runPrivateCli(binary, argv, { ...options, env })
  }
  const files = filesystem(privateFilesystem())
  const sandbox = moduleSandbox({ 'node:fs': { ...files, readFileSync: (file: fs.PathOrFileDescriptor, ...rest: unknown[]) =>
    file === 0 ? input : Reflect.apply(files.readFileSync, files, [file, ...rest]),
  writeSync: (fd: number, text: string) => { if (fd === 1) stdout += text; else if (fd === 2) stderr += text; else throw new Error('unexpected output descriptor'); return Buffer.byteLength(text) } },
  'node:os': { homedir: () => env.HOME || home, tmpdir },
  'node:child_process': { spawnSync, spawn: unavailable, exec: unavailable, execSync: unavailable, execFile: unavailable, execFileSync: unavailable, fork: unavailable } },
  { process, JSON, Date: fixedDate(() => now), performance: { now: clock ?? (() => now) },
    Atomics: { wait: (_array: unknown, _index: number, _value: number, ms: number) => { now += ms; return 'timed-out' } }, SharedArrayBuffer, Int32Array,
    console: { log: (...text: unknown[]) => { stdout += `${text.join(' ')}\n` }, error: (...text: unknown[]) => { stderr += `${text.join(' ')}\n` } } })
  return { load: sandbox.load, execute(file: string) {
    try { sandbox.load(file) } catch (error) { if (error !== exit) throw error }
    return { stdout, stderr, status, signal: null }
  } }
}

/** In-memory fixtures need no native private-root allocation or path registration. */
export function memoryRuntime(files: typeof fs, home: string, env: Environment = {}, input = '', args: string[] = []) {
  let stdout = '', stderr = '', status = 0
  let now = instant
  const exit = new Error('memory CLI exit')
  const unavailable = () => { throw new Error('unexpected external dependency') }
  const process = { env, argv: ['node', ...args], execPath: 'node', pid: 42, ppid: 1, platform: 'linux',
    cwd: () => home, getuid: () => 1000, on() {},
    stdout: { write: (text: string) => { stdout += text; return true } },
    stderr: { write: (text: string) => { stderr += text; return true } },
    get exitCode() { return status }, set exitCode(value: number) { status = value },
    exit: (code: number) => { status = code; throw exit } }
  const sandbox = moduleSandbox({ 'node:fs': { ...files,
    readFileSync: (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => file === 0 ? input : Reflect.apply(files.readFileSync, files, [file, ...rest]),
    writeSync: (fd: number, text: string) => { if (fd === 1) stdout += text; else stderr += text; return Buffer.byteLength(text) } },
  'node:os': { homedir: () => env.HOME || home, tmpdir: () => resolve('/virtual/tmp') },
  'node:child_process': { spawnSync: (binary: string, argv: string[], options: Options) => {
    if (binary !== 'node' || !['wt-memory-index-check.mjs', 'wt-check-observer-pairing.mjs'].includes(basename(argv[0]!))) unavailable()
    return memoryRuntime(files, home, env, options.input, argv).execute(argv[0]!)
  }, spawn: unavailable, exec: unavailable, execSync: unavailable, execFile: unavailable, execFileSync: unavailable, fork: unavailable } },
  { process, JSON, Date: fixedDate(() => now), performance: { now: () => now },
    Atomics: { wait: (_array: unknown, _index: number, _value: number, ms: number) => { now += ms; return 'timed-out' } }, SharedArrayBuffer, Int32Array,
    console: { log: (...text: unknown[]) => { stdout += `${text.join(' ')}\n` }, error: (...text: unknown[]) => { stderr += `${text.join(' ')}\n` } } },
  file => files.readFileSync(file, 'utf8'), (parent, specifier) => resolve(dirname(parent), specifier))
  return { load: sandbox.load, execute(file: string) {
    try { sandbox.load(file) } catch (error) { if (error !== exit) throw error }
    return { stdout, stderr, status, signal: null }
  } }
}

export function runPrivateCli(binary: string, argv: string[], options: Options = {}) {
  if (binary !== 'node' || options.encoding !== 'utf8') throw new Error('expected node entry with utf8 output')
  const home = mkdtempSync(join(tmpdir(), 'wt-private-cli-'))
  try { return privateRuntime(home, options.env, options.input, argv, options.filesystem, options.clock).execute(argv[0]!) }
  finally { fs.rmSync(home, { recursive: true, force: true }) }
}

export function execPrivateCli(binary: string, argv: string[], options: Options) {
  const result = runPrivateCli(binary, argv, options)
  if (result.status) throw Object.assign(new Error(`CLI exited ${result.status}`), result)
  return result.stdout
}
