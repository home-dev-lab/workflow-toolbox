// Execute complete committed modules with explicit host dependencies; no source assertions or child process.
import { Assert } from 'node:assert'
import * as realFs from 'node:fs'
import path from 'node:path'
import * as url from 'node:url'
import { createHash } from 'node:crypto'
import * as util from 'node:util'
import { createContext, runInContext } from 'node:vm'
import ts from 'typescript'
import { memoryFiles } from './unit-memory-files.mjs'
import { fixedDate, NOW } from './unit-host-clock.mjs'
import { repositoryReads } from './unit-host-files.mjs'
import { virtualPath } from '../../../../test-support/virtual-path.mjs'
import { processEnds } from './process-ends.mjs'

const root = path.resolve(url.fileURLToPath(new URL('../../../../../', import.meta.url)))
const compiled = new Map()
export const assert = new Assert({ strict: true, skipPrototype: true })
export const sourceOverrides = new Map()
export function replaceSource(file, source) { sourceOverrides.set(file, source); compiled.delete(file) }

function compile(file) {
  if (!compiled.has(file)) compiled.set(file, ts.transpileModule(sourceOverrides.get(file) ?? realFs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: file.replace(/\.mjs$/, '.ts'),
  }).outputText)
  return compiled.get(file)
}

export function unitHost(options = {}) {
  const clock = options.clock ?? { value: NOW }, stdout = [], stderr = [], callbacks = []
  const fs = options.nativeFs ? { ...options.nativeFs } : repositoryReads(options.fs ? { ...options.fs } : memoryFiles(() => clock.value), root)
  const process = processEnds({ env: options.env ?? {}, pid: 4242, platform: 'linux', argv: ['node', 'fixture'], execPath: '/node',
    getuid: () => 1000, cwd: () => '/fixture', exitCode: 0,
    stdout: { write: (text) => { stdout.push(String(text)); return true } }, stderr: { write: (text) => { stderr.push(String(text)); return true } },
    exit: (code) => { throw new Exit(code) }, on: (event, fn) => { assert.equal(event, 'exit'); callbacks.push(fn) } })
  const host = { fs, process, clock, stdout, stderr, callbacks, cache: new Map(), root }
  let serial = 0
  host.crypto = { createHash, randomUUID: () => `11111111-2222-4333-8444-${String(++serial).padStart(12, '0')}`,
    randomBytes: (size) => { const bytes = Buffer.alloc(size); bytes.writeUInt32BE(++serial, size - 4); return bytes } }
  const write = fs.writeSync
  fs.writeSync = (fd, ...args) => {
    if (fd !== 1 && fd !== 2) return write(fd, ...args)
    const [bytes, offset = 0, length = bytes.length] = args
    const value = Buffer.isBuffer(bytes) ? bytes.subarray(offset, offset + length) : Buffer.from(bytes)
    ;(fd === 1 ? stdout : stderr).push(value); return value.length
  }
  host.context = createContext({ Buffer, URL, JSON, Object, Array, Error, console: consoleFor(process), process, Date: fixedDate(() => clock.value),
    performance: { now: () => clock.value }, Atomics: { wait: (_array, _index, _value, ms) => { clock.value += ms } },
    SharedArrayBuffer, Int32Array, setTimeout: () => { throw new Error('unexpected timer') }, clearTimeout: () => {} }, { microtaskMode: 'afterEvaluate' })
  host.load = (file) => load(host, file)
  host.run = (source, globals = {}) => { Object.assign(host.context, globals); return runInContext(source, host.context) }
  return host
}

class Exit { constructor(code) { this.code = code } }

function consoleFor(process) {
  return { log: (...args) => process.stdout.write(args.join(' ') + '\n'), error: (...args) => process.stderr.write(args.join(' ') + '\n') }
}

function builtins(host, name) {
  const standard = { fs: host.fs, path: host.path ?? virtualPath(host.process.cwd, root), url, crypto: host.crypto, util, assert, 'assert/strict': assert,
    os: { homedir: () => host.process.env.HOME || '/fixture/home', tmpdir: () => '/tmp' },
    module: { syncBuiltinESMExports: () => {} }, child_process: {
      spawn: (...args) => host.spawn(...args), spawnSync: (...args) => host.spawn(...args),
    } }
  return standard[name.replace(/^node:/, '')]
}

function load(host, source) {
  const file = source.startsWith('file:') ? url.fileURLToPath(source) : path.resolve(source)
  if (host.cache.has(file)) return host.cache.get(file).exports
  const module = { exports: {} }; host.cache.set(file, module)
  const require = (name) => {
    const builtin = builtins(host, name)
    if (builtin) return builtin
    return host.load(name.startsWith('file:') ? name : path.resolve(path.dirname(file), name))
  }
  const code = compile(file).replace(/^#![^\n]*\n/, '').replaceAll('import.meta.url', JSON.stringify(url.pathToFileURL(file).href))
    .replaceAll('import.meta.dirname', JSON.stringify(path.dirname(file)))
  const execute = runInContext(`(function(require,module,exports,__filename,__dirname){${code}\n})`, host.context)
  execute(require, module, module.exports, file, path.dirname(file))
  return module.exports
}

export function runEntry(host, file, input = '', argv = []) {
  host.process.argv = ['/node', file, ...argv]
  const read = host.fs.readFileSync
  host.fs.readFileSync = (source, ...args) => source === 0 ? input : read(source, ...args)
  try { host.load(file) } catch (error) { if (!(error instanceof Exit)) throw error; host.process.exitCode = error.code }
  host.run('')
  for (const callback of host.callbacks) callback()
  host.fs.readFileSync = read
  return { status: host.process.exitCode, stdout: Buffer.concat(host.stdout.map((value) => Buffer.from(value))).toString(),
    stderr: Buffer.concat(host.stderr.map((value) => Buffer.from(value))).toString() }
}
