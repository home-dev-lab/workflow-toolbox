import { readFileSync as readSource, existsSync as sourceExists, readdirSync as sourceEntries } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import ts from 'typescript'
import { files } from './virtual-file-operations.mjs'
import { FIXED_NOW } from './virtual-files.mjs'
import { virtualPath } from './virtual-path.mjs'

const compiled = new Map()
const requireBuiltin = createRequire(import.meta.url)
const pluginRoot = fileURLToPath(new URL('../../plugin/', import.meta.url))
export const sandboxEnv = { HOME: '/virtual/home', XDG_STATE_HOME: '/virtual/state', CLAUDE_CONFIG_DIR: '/virtual/config',
  WT_GUARD_JOURNAL_DIR: '/virtual/journal', WT_GUARD_JOURNAL_TEST_ORIGIN: '1', WT_GUARD_JOURNAL_NOW: '2026-01-15T12:00:00.000Z' }

function sourceFor(file) {
  if (files.existsSync(file)) return files.readFileSync(file, 'utf8')
  if (!file.startsWith(pluginRoot)) throw new Error(`source outside plugin: ${file}`)
  return readSource(file, 'utf8')
}

function compile(source) {
  if (!compiled.has(source)) compiled.set(source, ts.transpileModule(source.replace(/^#![^\n]*\n/, '').replaceAll('import.meta', '__meta')
    .replace(/catch\s*\((\w+)\)\s*\{/g, 'catch ($1) { if ($1?.virtualExit !== undefined) throw $1;'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText)
  return compiled.get(source)
}

function topLevelAwait(source) {
  let found = false
  const visit = (node) => {
    if (ts.isFunctionLike(node)) return
    if (ts.isAwaitExpression(node)) found = true
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile('module.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS))
  return found
}

export function fixedDate(now = FIXED_NOW) {
  return class extends Date {
    constructor(...args) { super(...(args.length ? args : [now])) }
    static now() { return now }
  }
}

function builtin(name, context) {
  if (name === 'fs') return new Proxy(context.fs, { ownKeys: (target) => [...new Set([...Reflect.ownKeys(files), ...Reflect.ownKeys(target)])],
    getOwnPropertyDescriptor: (target, key) => ({ configurable: true, enumerable: true, writable: true, value: target[key] }) })
  if (name === 'fs/promises') return Object.fromEntries(Object.keys(files).filter((key) => key.endsWith('Sync'))
    .map((key) => [key.slice(0, -4), (...args) => context.fs[key](...args)]))
  if (name === 'os') return { homedir: () => context.process.env.HOME || '/virtual/home', tmpdir: () => context.process.env.TMPDIR || '/virtual/tmp',
    userInfo: () => ({ uid: 1000, gid: 1000, username: 'fixture', homedir: '/virtual/home' }), platform: () => 'linux' }
  if (name === 'crypto') return { ...requireBuiltin('node:crypto'), randomBytes: (size) => {
    const bytes = Buffer.alloc(size); bytes.writeUInt32BE(++context.unique, Math.max(0, size - 4)); return bytes
  } }
  if (name === 'process') return context.process
  if (name === 'path') return contextPath(context)
  if (name === 'child_process') return childProcess(context)
  if (name === 'module') return { createRequire: () => context.load, syncBuiltinESMExports: () => {} }
  if (['net', 'http', 'https'].includes(name)) throw new Error(`unexpected network: ${name}`)
  return requireBuiltin(`node:${name}`)
}

// One module object per simulated process, as in Node: a preload that replaces a function reaches every importer.
function childProcess(context) {
  context.childProcess ??= { spawnSync: context.spawn, execFileSync: context.exec, spawn: context.asyncSpawn, execSync: context.exec }
  return context.childProcess
}

function contextPath(context) {
  return context.path || virtualPath(context.process.cwd, pluginRoot)
}

function execute(source, file, context, async = false) {
  const exports = {}
  const module = { exports }
  const meta = { url: pathToFileURL(file).href, dirname: path.dirname(file), filename: file }
  const code = compile(source)
  const hasAwait = async || topLevelAwait(code)
  const wrapper = vm.runInContext(`(${hasAwait ? 'async ' : ''}function(exports,module,require,__meta,__filename,__dirname){${code}\n})`, context.realm, { filename: file })
  const result = wrapper(exports, module, context.load, meta, file, path.dirname(file))
  return async ? result : module.exports
}

function settle(result, context, value) {
  let done = false, caught
  context.realm.__pending = result
  context.realm.__done = () => { done = true }
  context.realm.__fail = (error) => { caught = error; done = true }
  vm.runInContext('__pending.then(() => __done(), (error) => __fail(error))', context.realm)
  for (let poll = 0; !done && context.timers.length && poll < 100; poll++) {
    context.timers.shift()()
    vm.runInContext('', context.realm)
  }
  if (caught) throw caught
  if (!done) throw new Error('virtual program left pending work')
  return value
}

export function pluginContext(options = {}) {
  const output = { stdout: '', stderr: '', status: 0 }
  const stream = (key) => ({ write: (text) => { output[key] += text; return true }, on: () => {}, once: () => {} })
  const process = { env: { ...sandboxEnv, ...options.env }, argv: ['/virtual/node', options.entry || '/virtual/entry.mjs', ...(options.args || [])],
    cwd: () => options.cwd || '/virtual', pid: 123, ppid: 1, platform: 'linux', getuid: () => 1000, execPath: '/virtual/node',
    stdout: stream('stdout'), stderr: stream('stderr'), stdin: { on: (event, fn) => {
      if (event === 'data') fn(Buffer.from(options.input || ''))
      if (event === 'end') fn()
    } }, exitCode: 0,
    exit: (status) => { throw Object.assign(new Error('virtual exit'), { virtualExit: status }) }, on: () => {}, once: () => {} }
  const context = { process, output, fs: Object.assign(Object.create(files), options.fs), cache: new Map(), unique: 0, timers: [] }
  context.path = options.path ?? (options.realFilesystem ? { ...path, resolve: (...args) => path.resolve(process.cwd(), ...args) } : undefined)
  installFiles(context, options)
  context.exec = (command, args, settings) => {
    if (command !== '/virtual/node') throw Object.assign(new Error('not found'), { status: 1 })
    const result = runPlugin(args[0], { ...settings, args: args.slice(1), env: process.env })
    if (result.status !== 0) throw Object.assign(new Error(result.stderr), { status: result.status })
    return result.stdout
  }
  context.spawn = (command, args, settings) => runPlugin(args[0], { ...settings, args: args.slice(1), fs: context.fs })
  // A detached child is a test double the caller supplies; without one the simulated process refuses it.
  context.asyncSpawn = options.spawn ?? (() => { throw new Error('unexpected asynchronous child') })
  context.globals = { process, Buffer, URL, Error, SyntaxError, Date: fixedDate(options.now ?? FIXED_NOW), console: { log: (s) => process.stdout.write(`${s}\n`) },
    setTimeout: (fn, _ms, ...args) => { context.timers.push(() => fn(...args)); return context.timers.length }, clearTimeout: () => {}, AbortSignal, TextDecoder, TextEncoder,
    Atomics: { ...Atomics, wait: () => 'timed-out' }, SharedArrayBuffer, fetch: () => { throw new Error('unexpected fetch') } }
  context.load = (specifier) => load(specifier, options.entry || path.join(pluginRoot, 'bin/entry.mjs'), context)
  context.realm = vm.createContext(context.globals, { microtaskMode: 'afterEvaluate' })
  context.realm.global = context.realm
  return context
}

function installFiles(context, options) {
  if (options.realFilesystem) return installRealFiles(context, options)
  const read = context.fs.readFileSync
  const repository = (file) => typeof file === 'string' && file.startsWith(pluginRoot) && sourceExists(file)
  context.fs.readFileSync = (file, ...args) => {
    if (file === 0) return options.input || ''
    return repository(file) && !files.existsSync(file) ? readSource(file, ...args) : read(file, ...args)
  }
  context.fs.existsSync = (file) => files.existsSync(file) || repository(file)
  context.fs.realpathSync = (file) => repository(file) ? file : files.realpathSync(file)
  context.fs.realpathSync.native = context.fs.realpathSync
  context.fs.writeSync = (fd, text) => context.process[fd === 1 ? 'stdout' : 'stderr'].write(text)
  context.fs.writeFileSync = (file, data, settings) => {
    files.writeFileSync(file, data, settings)
    const at = vm.runInContext('Date.now()', context.realm) / 1000
    files.utimesSync(file, at, at)
  }
}

// Private-directory fixtures retain the kernel's filesystem semantics; only stdin and output
// descriptors belong to the simulated process rather than the test runner.
function installRealFiles(context, options) {
  context.fs = { ...options.fs }
  const read = context.fs.readFileSync
  context.fs.readFileSync = (file, ...args) => file === 0 ? options.input || '' : read(file, ...args)
  context.fs.writeSync = (fd, text) => {
    if (fd === 1 || fd === 2) return context.process[fd === 1 ? 'stdout' : 'stderr'].write(text)
    return options.fs.writeSync(fd, text)
  }
}

function endingAdapter(specifier, context) {
  if (specifier.endsWith('/host/read-hook-payload.mjs')) return {
    readHookPayload: (_input, callback) => {
      let value = null
      try { value = JSON.parse(context.fs.readFileSync(0, 'utf8')) } catch {}
      if (callback) callback(value)
      return value
    },
  }
  if (specifier.endsWith('/natural-exit.mjs')) return {
    naturalExit: (code) => { context.process.exitCode = code },
  }
  return null
}

function load(specifier, parent, context) {
  const adapter = endingAdapter(specifier, context)
  if (adapter) return adapter
  if (specifier === 'fs' || specifier === 'path' || specifier === 'os' || specifier === 'crypto') return builtin(specifier, context)
  if (specifier.startsWith('node:')) return builtin(specifier.slice(5), context)
  const file = specifier.startsWith('file:') ? fileURLToPath(specifier) : path.resolve(path.dirname(parent), specifier)
  if (file.endsWith('.json')) return JSON.parse(sourceFor(file))
  if (context.cache.has(file)) return context.cache.get(file)
  const previous = context.load
  context.load = (child) => load(child, file, context)
  try {
    const value = execute(sourceFor(file), file, context)
    context.cache.set(file, value)
    return value
  } finally { context.load = previous }
}

export function runVirtualCommand(command, args = [], options = {}) {
  if (isShellSettings(args)) {
    return runShell(command, args)
  }
  if (command !== '/virtual/node') throw new Error(`unexpected executable: ${command}`)
  if (args[0] === '--require') return runPlugin(args[2], { ...options, preload: args[1], args: args.slice(3) })
  if (args[0] === '--input-type=module' && args[1] === '-e') return runProgram(args[2], options)
  if (!args[0]?.endsWith('.mjs')) throw new Error(`unexpected argv: ${JSON.stringify(args)}`)
  return runPlugin(args[0], { ...options, args: args.slice(1) })
}

const isShellSettings = (args) => args && !Array.isArray(args) && args.shell === true

function runShell(command, options) {
  const words = command.match(/'[^']*'|[^ ]+/g).map((word) => word.replace(/^'|'$/g, ''))
  return runVirtualCommand(words[0], words.slice(1), options)
}

export function importPlugin(file, options = {}) {
  file = file instanceof URL ? fileURLToPath(file) : file
  const context = pluginContext({ ...options, entry: file })
  return load(pathToFileURL(file).href, file, context)
}

export function runPlugin(file, options = {}) {
  file = file instanceof URL ? fileURLToPath(file) : file
  const context = pluginContext({ ...options, entry: file })
  try {
    const preload = preloadPath(options)
    if (preload) execute(sourceFor(preload), preload, context)
    const source = sourceFor(file)
    if (topLevelAwait(source)) settle(execute(source, file, context, true), context)
    else load(pathToFileURL(file).href, file, context)
  }
  catch (error) { if (error.virtualExit === undefined) throw error; context.process.exitCode = error.virtualExit }
  return { ...context.output, status: context.process.exitCode }
}

export function runNarrativePlugin(file, options = {}) {
  file = file instanceof URL ? fileURLToPath(file) : file
  const context = pluginContext({ ...options, entry: file })
  context.realm.AbortController = AbortController
  try {
    const source = sourceFor(file)
    settle(execute(source, file, context, true), context)
  } catch (error) {
    if (error.virtualExit === undefined) throw error
    context.process.exitCode = error.virtualExit
  }
  return { ...context.output, status: context.process.exitCode }
}

function preloadPath(options) {
  if (options.preload) return options.preload
  const flags = options.env?.NODE_OPTIONS
  if (!flags) return null
  if (!flags.startsWith('--require ')) throw new Error(`unexpected preload flags: ${flags}`)
  return flags.slice('--require '.length)
}

export function runProgram(source, options = {}) {
  const context = pluginContext(options)
  const result = execute(source, path.join(pluginRoot, 'bin/eval.mjs'), context, true)
  try { settle(result, context) } catch (error) {
    if (error.virtualExit === undefined) throw error
    context.process.exitCode = error.virtualExit
  }
  return { ...context.output, status: context.process.exitCode }
}

export function copyRepository(from, to) {
  files.mkdirSync(to, { recursive: true })
  for (const entry of sourceEntries(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name), target = path.join(to, entry.name)
    if (entry.isDirectory()) copyRepository(source, target)
    else files.writeFileSync(target, readSource(source))
  }
}
