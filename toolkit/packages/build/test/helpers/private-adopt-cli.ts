import * as fs from 'node:fs'
import path from 'node:path'
import * as url from 'node:url'
import * as crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { createContext, runInContext } from 'node:vm'
import ts from 'typescript'

type Options = { cwd?: string | undefined; env?: NodeJS.ProcessEnv; input?: string; encoding?: string; timeout?: number }
type Result = { status: number; stdout: string; stderr: string; signal: null }
const nativeRequire = createRequire(import.meta.url)
const compiled = new Map<string, string>()
const NOW = 1_800_000_000_000

// Owned directories supply real Linux filesystem semantics. All other host inputs are explicit.
export function privateAdoptEnv(root: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { HOME: path.join(root, 'home'), CLAUDE_CONFIG_DIR: path.join(root, 'config'),
    XDG_STATE_HOME: path.join(root, 'state'), NPM_CONFIG_PREFIX: path.join(root, 'npm'), ...overrides }
}

function compile(file: string) {
  const source = fs.readFileSync(file, 'utf8')
  // This module serializes function.toString(); transpiler formatting would change shipped bytes.
  if (path.basename(file) === 'adopted-script-shim.mjs') {
    const names = [...source.matchAll(/export function (\w+)/g)].map(match => match[1]!)
    return importsAsVariables(source).replaceAll('export function ', 'function ') +
      '\n' + names.map(name => `exports.${name} = ${name};`).join('\n')
  }
  const key = file + '\0' + source
  if (!compiled.has(key)) compiled.set(key, ts.transpileModule(importsAsVariables(source.replace(/^#![^\n]*\n/, '')
    .replaceAll('import.meta.url', JSON.stringify(url.pathToFileURL(file).href))
    .replaceAll('import.meta.dirname', JSON.stringify(path.dirname(file)))), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    transformers: { before: [preserveExit] },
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
  const result: Result = { status: 0, stdout: '', stderr: '', signal: null }
  const env = options.env ?? {}
  const cwd = options.cwd ?? path.dirname(env.HOME!)
  const stopped = new Error('fixture exit')
  const child = childProcess(command, entry, args, env, cwd, result, stopped)
  const realm = createContext({ process: child, Buffer, URL, Error, TextEncoder, TextDecoder, Date: Clock, __exit: stopped,
    console: { log: (text: string) => child.stdout.write(text + '\n') },
    Atomics: { wait: () => 'timed-out' }, SharedArrayBuffer, Int32Array }, { microtaskMode: 'afterEvaluate' })
  const load = moduleLoader(entry, hostModules(child, options), realm, stopped)
  load(entry)
  return result
}

class Clock extends Date { constructor(value: string | number = NOW) { super(value) } static override now() { return NOW } }

function childProcess(command: string, entry: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, result: Result, stopped: Error) {
  const stream = (name: 'stdout' | 'stderr') => ({ write: (value: string) => { result[name] += value; return true }, on: () => {} })
  return { env, platform: 'linux', pid: 4242, execPath: command, argv: [command, entry, ...args.slice(1)],
    cwd: () => fs.realpathSync(cwd), stdout: stream('stdout'), stderr: stream('stderr'),
    get exitCode() { return result.status }, set exitCode(code: number) { result.status = code },
    exit: (code: number) => { result.status = code; throw stopped } }
}

function moduleLoader(entry: string, modules: Record<string, unknown>, realm: ReturnType<typeof createContext>, stopped: Error) {
  const cache = new Map<string, { exports: Record<string, unknown> }>()
  const load = (file: string): Record<string, unknown> => {
    if (cache.has(file)) return cache.get(file)!.exports
    const module = { exports: {} }; cache.set(file, module)
    const require = (name: string): unknown => Object.hasOwn(modules, name) ? modules[name]
      : name.startsWith('node:') ? pureBuiltin(name)
        : load(name.startsWith('file:') ? url.fileURLToPath(name) : path.resolve(path.dirname(file), name))
    const async = file === entry
    const fn = runInContext(`(${async ? 'async ' : ''}function(require,module,exports){${compile(file)}\n})`, realm)
    Object.assign(realm, { __fn: fn, __require: require, __module: module })
    const pending = runInContext('__fn(__require, __module, __module.exports)', realm)
    if (async) finish(pending, realm, stopped)
    return module.exports
  }
  return load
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
