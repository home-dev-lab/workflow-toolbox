import * as fs from 'node:fs'
import path from 'node:path'
import * as url from 'node:url'
import * as crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { createContext, runInContext } from 'node:vm'
import { AsyncLocalStorage } from 'node:async_hooks'
import ts from 'typescript'

type Options = { cwd?: string | undefined; env?: NodeJS.ProcessEnv; input?: string; encoding?: string; timeout?: number;
  modules?: Record<string, unknown>; operator?: boolean; platform?: string; now?: () => number;
  crash?: boolean; pause?: () => void; promise?: unknown }
type Result = { status: number; stdout: string; stderr: string; signal: null }
const nativeRequire = createRequire(import.meta.url)
const compiled = new Map<string, string>()
const NOW = 1_800_000_000_000

// Owned directories supply real Linux filesystem semantics. All other host inputs are explicit.
export function privateAdoptEnv(root: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { HOME: path.join(root, 'home'), CLAUDE_CONFIG_DIR: path.join(root, 'config'),
    XDG_STATE_HOME: path.join(root, 'state'), NPM_CONFIG_PREFIX: path.join(root, 'npm'), ...overrides }
}

export function privateOperatorCli(entry: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {},
  modules: Record<string, unknown> = {}) {
  fs.mkdirSync(env.CLAUDE_CONFIG_DIR || path.join(cwd, '.claude'), { recursive: true })
  return privateModuleCli(process.execPath, [entry, ...args], { operator: true, cwd, env,
    modules: { 'node:http': {}, 'node:fs/promises': {}, 'node:net': {}, 'node:timers/promises': {},
      'node:worker_threads': { isMainThread: true }, 'node:async_hooks': { AsyncLocalStorage },
      'node:os': { homedir: () => env.HOME || path.join(cwd, 'home'), platform: () => 'linux', tmpdir: () => cwd },
      'node:perf_hooks': { performance: { now: () => NOW } },
      'node:child_process': { spawnSync: unavailableCommand, execFileSync: unavailableCommand }, ...modules } })
}

function unavailableCommand(command: string, args: string[]) {
  if (typeof command !== 'string' || !Array.isArray(args)) throw new Error('unexpected command contract')
  return { status: null, signal: null, stdout: '', stderr: '', error: Object.assign(new Error('fixture command absent'), { code: 'ENOENT' }) }
}

function compile(file: string, operator = false, synchronous = false) {
  const source = fs.readFileSync(file, 'utf8')
  // This module serializes function.toString(); transpiler formatting would change shipped bytes.
  if (path.basename(file) === 'adopted-script-shim.mjs') {
    const names = [...source.matchAll(/export function (\w+)/g)].map(match => match[1]!)
    return importsAsVariables(source).replaceAll('export function ', 'function ') +
      '\n' + names.map(name => `exports.${name} = ${name};`).join('\n')
  }
  const key = file + '\0' + operator + '\0' + synchronous + '\0' + source
  if (!compiled.has(key)) compiled.set(key, ts.transpileModule((synchronous && file.endsWith('rollback-check.mjs') ? '(async function(){' : '') + importsAsVariables(source.replace(/^#![^\n]*\n/, '')
    .replaceAll('import.meta.url', JSON.stringify(url.pathToFileURL(file).href))
    .replaceAll('import.meta.dirname', JSON.stringify(path.dirname(file)))) + (synchronous && file.endsWith('rollback-check.mjs') ? '})().catch(error => { process.stderr.write(String(error)); process.exitCode = 1 })' : ''), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: synchronous ? ts.ScriptTarget.ES2016 : ts.ScriptTarget.ES2022, esModuleInterop: true },
    transformers: { before: [preserveExit, ...(operator ? [preservePromiseExit] : [])] },
  }).outputText)
  return compiled.get(key)!
}

function importsAsVariables(source: string) {
  const parsed = ts.createSourceFile('entry.ts', source, ts.ScriptTarget.ES2022, true)
  const transformed = ts.transform(parsed, [preserveImports])
  try {
    const printer = ts.createPrinter()
    for (let index = parsed.statements.length - 1; index >= 0; index--) {
      const statement = parsed.statements[index]!
      if (!ts.isImportDeclaration(statement)) continue
      const replacement = transformed.transformed[0]!.statements[index]!
      source = source.slice(0, statement.getStart(parsed)) + printer.printNode(ts.EmitHint.Unspecified, replacement, parsed) + source.slice(statement.end)
    }
    return source
  } finally { transformed.dispose() }
}

function preserveImports(context: ts.TransformationContext) {
  const factory = context.factory
  const visit: ts.Visitor = node => {
    if (!ts.isImportDeclaration(node) || !node.importClause) return ts.visitEachChild(node, visit, context)
    const declarations: ts.VariableDeclaration[] = []
    const required = () => factory.createCallExpression(factory.createIdentifier('require'), undefined, [node.moduleSpecifier])
    if (node.importClause.name) declarations.push(factory.createVariableDeclaration(node.importClause.name, undefined, undefined, required()))
    const bindings = node.importClause.namedBindings
    if (bindings && ts.isNamespaceImport(bindings)) declarations.push(factory.createVariableDeclaration(bindings.name, undefined, undefined, required()))
    if (bindings && ts.isNamedImports(bindings)) for (const item of bindings.elements) {
      declarations.push(factory.createVariableDeclaration(item.name, undefined, undefined,
        factory.createElementAccessExpression(required(), factory.createStringLiteral((item.propertyName ?? item.name).text))))
    }
    return factory.createVariableStatement(undefined, factory.createVariableDeclarationList(declarations, ts.NodeFlags.Const))
  }
  return (node: ts.SourceFile) => ts.visitNode(node, visit) as ts.SourceFile
}

function preserveExit(context: ts.TransformationContext) {
  const visit: ts.Visitor = node => {
    if (ts.isCatchClause(node) && node.variableDeclaration && ts.isIdentifier(node.variableDeclaration.name)) {
      const name = node.variableDeclaration.name
      const guard = context.factory.createIfStatement(context.factory.createBinaryExpression(name,
        ts.SyntaxKind.EqualsEqualsEqualsToken, context.factory.createIdentifier('__exit')), context.factory.createThrowStatement(name))
      return context.factory.updateCatchClause(node, node.variableDeclaration,
        context.factory.updateBlock(node.block, [guard, ...node.block.statements.map(statement => ts.visitNode(statement, visit) as ts.Statement)]))
    }
    return ts.visitEachChild(node, visit, context)
  }
  return (node: ts.SourceFile) => ts.visitNode(node, visit) as ts.SourceFile
}

export function privateAdoptCli(command: string, args: string[], options: Options = {}): Result {
  if (command !== process.execPath) throw new Error(`unexpected executable: ${command}`)
  const entry = args[0]!
  if (path.basename(entry) !== 'install.mjs') throw new Error(`unexpected entry: ${entry}`)
  return privateModuleCli(command, args, options)
}

/** The existing interpreter also executes complete operator entries with explicit host adapters. */
export function privateModuleCli(command: string, args: string[], options: Options): Result {
  const entry = args[0]!
  const result: Result = { status: 0, stdout: '', stderr: '', signal: null }
  const env = options.env ?? {}
  const cwd = options.cwd ?? path.dirname(env.HOME!)
  const stopped = new Error('fixture exit')
  const child = childProcess(command, entry, args, env, cwd, result, stopped)
  child.platform = options.platform ?? child.platform
  const fixtureFs = options.modules?.['node:fs'] as { realpathSync?: (file: string) => string } | undefined
  if (fixtureFs?.realpathSync) child.cwd = () => fixtureFs.realpathSync!(cwd)
  const { now } = options
  const realm = createContext({ process: child, Buffer, URL, Error, TextEncoder, TextDecoder, Date: now ? class extends Clock { static override now() { return now() } } : Clock, __exit: stopped,
    console: { log: (text: string) => child.stdout.write(text + '\n') },
    Atomics: { wait: () => { options.pause?.(); return 'timed-out' } }, SharedArrayBuffer, Int32Array }, { microtaskMode: 'afterEvaluate' })
  if (options.operator) Object.assign(realm, operatorGlobals(child))
  if (options.promise) Object.assign(realm, { Promise: options.promise })
  const modules = { ...hostModules(child, options), ...options.modules }
  if (options.operator) {
    modules['node:process'] = child
    modules['node:fs'] = operatorFilesystem(child)
  }
  const load = moduleLoader(entry, modules, realm, stopped, options.operator, Boolean(options.promise))
  try { load(entry) } catch (error) {
    // `crash` mirrors an interpreter dying on an uncaught error: status 1, the stack on stderr.
    if (!options.crash) throw error
    result.status = 1
    result.stderr += String((error as Error).stack)
  }
  return result
}

class Clock extends Date { constructor(value: string | number = NOW) { super(value) } static override now() { return NOW } }

function childProcess(command: string, entry: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, result: Result, stopped: Error) {
  const stream = (name: 'stdout' | 'stderr') => ({ write: (value: string) => { result[name] += value; return true }, on: () => {} })
  return { env, platform: 'linux', pid: 4242, execPath: command, execArgv: [] as string[], on: () => {}, removeListener: () => {}, argv: [command, entry, ...args.slice(1)],
    cwd: () => fs.realpathSync(cwd), stdout: stream('stdout'), stderr: stream('stderr'),
    get exitCode() { return result.status }, set exitCode(code: number) { result.status = code },
    exit: (code: number) => { result.status = code; throw stopped } }
}

function moduleLoader(entry: string, modules: Record<string, unknown>, realm: ReturnType<typeof createContext>, stopped: Error, operator = false, synchronous = false) {
  const cache = new Map<string, { exports: Record<string, unknown> }>()
  const load = (file: string): Record<string, unknown> => {
    if (cache.has(file)) return cache.get(file)!.exports
    const module = { exports: {} }; cache.set(file, module)
    const require = (name: string): unknown => name === 'node:module' && operator
      ? { createRequire: () => require, syncBuiltinESMExports: () => {} } : Object.hasOwn(modules, name) ? modules[name]
      : name.startsWith('node:') ? pureBuiltin(name)
        : load(name.startsWith('file:') ? url.fileURLToPath(name) : path.resolve(path.dirname(file), name))
    const async = (file === entry || operator) && !synchronous
    const code = operator ? compile(file, true, synchronous).replaceAll('require(', '__load(') : compile(file)
    const parameter = operator ? '__load' : 'require'
    const fn = runInContext(`(${async ? 'async ' : ''}function(${parameter},module,exports){${code}\n})`, realm)
    Object.assign(realm, { __fn: fn, __require: require, __module: module })
    const pending = runInContext('__fn(__require, __module, __module.exports)', realm)
    if (async) finish(pending, realm, stopped)
    return module.exports
  }
  return load
}

function operatorGlobals(child: ReturnType<typeof childProcess>) {
  const input = new Map<string, () => void>()
  for (const stream of [child.stdout, child.stderr]) {
    const write = stream.write
    Object.assign(stream, { write: (value: string, done?: () => void) => { write(value); done?.(); return true } })
  }
  Object.assign(child, { ppid: 1, uptime: () => 0, on: () => {}, once: () => {}, removeListener: () => {},
    stdin: { on: (name: string, callback: () => void) => { input.set(name, callback) }, resume: () => {}, setEncoding: () => {} } })
  return { AbortController, AbortSignal, performance: { now: () => NOW },
    setTimeout: (callback: () => void) => { if (input.has('end')) callback(); return { unref: () => {} } }, clearTimeout: () => {},
    console: { log: (...text: unknown[]) => child.stdout.write(text.join(' ') + '\n'),
      error: (...text: unknown[]) => child.stderr.write(text.join(' ') + '\n') } }
}

function operatorFilesystem(child: ReturnType<typeof childProcess>) {
  return { ...fs, writeSync: (fd: number, value: string) => {
    if (fd !== 1 && fd !== 2) return fs.writeSync(fd, value)
    child[fd === 1 ? 'stdout' : 'stderr'].write(value)
    return Buffer.byteLength(value)
  } }
}

function preserveCatchCallback(node: ts.CallExpression, context: ts.TransformationContext, visit: ts.Visitor): ts.Node {
  const callback = node.arguments[0]
  if (!callback) return ts.visitEachChild(node, visit, context)
  const factory = context.factory
  const parameter = factory.createIdentifier('__failure')
  const guard = factory.createIfStatement(factory.createBinaryExpression(parameter,
    ts.SyntaxKind.EqualsEqualsEqualsToken, factory.createIdentifier('__exit')), factory.createReturnStatement())
  const call = factory.createCallExpression(ts.visitNode(callback, visit) as ts.Expression, undefined, [parameter])
  const updated = factory.createArrowFunction(undefined, undefined,
    [factory.createParameterDeclaration(undefined, undefined, parameter)], undefined, undefined,
    factory.createBlock([guard, factory.createReturnStatement(call)], true))
  return factory.updateCallExpression(node, ts.visitNode(node.expression, visit) as ts.Expression,
    node.typeArguments, [updated, ...node.arguments.slice(1)])
}

function preservePromiseExit(context: ts.TransformationContext) {
  const visit: ts.Visitor = node => ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
    && node.expression.name.text === 'catch' ? preserveCatchCallback(node, context, visit) : ts.visitEachChild(node, visit, context)
  return (node: ts.SourceFile) => ts.visitNode(node, visit) as ts.SourceFile
}

function pureBuiltin(name: string) {
  if (!['node:util', 'node:buffer', 'node:assert', 'node:assert/strict'].includes(name)) throw new Error(`unprovided host module: ${name}`)
  return nativeRequire(name)
}

function hostModules(child: { env: NodeJS.ProcessEnv; cwd: () => string }, options: Options): Record<string, unknown> {
  const paths = { ...path, resolve: (...args: string[]) => path.resolve(child.cwd(), ...args) }
  return { 'node:fs': { ...fs, readFileSync: (file: fs.PathOrFileDescriptor, ...args: unknown[]) => file === 0
    ? options.input ?? '' : Reflect.apply(fs.readFileSync, fs, [file, ...args]) },
  'node:path': paths, 'node:url': url, 'node:crypto': { ...crypto, randomUUID: () => '11111111-2222-4333-8444-555555555555' },
  'node:os': { homedir: () => child.env.HOME || path.join(child.cwd(), 'home') },
  'node:child_process': { spawnSync: privateAdoptCli, spawn: () => { throw new Error('unexpected asynchronous child') } } }
}

function finish(pending: Promise<unknown>, realm: ReturnType<typeof createContext>, stopped: Error) {
  let done = false, failure: unknown
  Object.assign(realm, { __pending: pending, __done: () => { done = true }, __failed: (error: unknown) => { failure = error; done = true } })
  runInContext('__pending.then(() => __done(), error => __failed(error))', realm)
  if (!done) throw new Error('installer left pending external work')
  if (failure && failure !== stopped) throw failure
}
