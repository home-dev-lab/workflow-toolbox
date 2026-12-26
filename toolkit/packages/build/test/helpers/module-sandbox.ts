import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createContext, runInContext, Script } from 'node:vm'
import ts from 'typescript'

type Modules = Record<string, unknown>
type Compiled = { source: string; script: Script; asynchronous: boolean }
const compiled = new Map<string, Compiled>()

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/

// The module body runs inside a function that takes its globals by name, so modules sharing one context keep their own
// top-level names, and each keeps the globals it was loaded with.
function wrap(code: string, asynchronous: boolean, names: string[]) {
  const body = `(${asynchronous ? 'async ' : ''}function () {${code.replace(/^#![^\n]*/, '')}\n}).call(globalThis)`
  return `(function ({ ${names.join(', ')} }) { return ${body} })`
}

function compile(absolute: string, readSource: (file: string) => string, names: string[]): Compiled {
  const source = readSource(absolute)
  const key = [absolute, ...names].join('\0')
  const cached = compiled.get(key)
  if (cached?.source === source) return cached
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    transformers: { before: [replaceImportMeta(absolute)] },
  }).outputText
  const asynchronous = hasTopLevelAwait(code)
  const entry = { source, script: new Script(wrap(code, asynchronous, names), { filename: absolute }), asynchronous }
  compiled.set(key, entry)
  return entry
}

// Execute the real module body, including its entry call, with isolated host adapters.
// Only source loading reads the checkout. Application reads go to the supplied fs.
// One context serves every synchronous module of a sandbox: V8 precise coverage keeps each context alive until the
// worker ends, and one context per module and per run filled the heap of a file that runs a hook hundreds of times.
export function moduleSandbox(modules: Modules, globals: Record<string, unknown>, readSource = defaultSource, resolveImport?: (parent: string, specifier: string) => string) {
  const cache = new Map<string, { exports: Record<string, unknown> }>()
  const shared = createContext({})
  let suppliedNames: string[] = []
  function load(file: string | URL): Record<string, unknown> {
    const absolute = resolve(modulePath(file))
    const cached = cache.get(absolute)
    if (cached) return cached.exports
    const module = { exports: {} }
    cache.set(absolute, module)
    const localRequire = createRequire(absolute)
    const requireModule = (specifier: string): unknown => {
      if (specifier in modules) return modules[specifier]
      if (specifier.startsWith('.')) return load(resolveImport ? resolveImport(absolute, specifier) : localRequire.resolve(specifier))
      return localRequire(specifier)
    }
    const scope = { ...globals, require: requireModule, module, exports: module.exports,
      __filename: absolute, __dirname: dirname(absolute), Buffer, URL, TextDecoder, TextEncoder,
      structuredClone, Error, TypeError, Map, Set }
    const names = Object.keys(scope).filter((name) => IDENTIFIER.test(name))
    const { script, asynchronous } = compile(absolute, readSource, names)
    const context = asynchronous ? createContext({}, { microtaskMode: 'afterEvaluate' }) : shared
    if (!asynchronous) {
      for (const name of suppliedNames) if (!Object.hasOwn(scope, name)) Reflect.deleteProperty(shared, name)
      suppliedNames = Object.keys(scope)
    }
    script.runInContext(Object.assign(context, scope))(scope)
    // The body ran after the evaluation ended; its promise jobs wait for the next evaluation in that context.
    if (asynchronous) runInContext('0', context)
    return module.exports
  }
  return { load }
}

function hasTopLevelAwait(code: string) {
  let asynchronous = false
  const visit = (node: ts.Node) => {
    if (ts.isFunctionLike(node)) return
    if (ts.isAwaitExpression(node)) asynchronous = true
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile('module.js', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS))
  return asynchronous
}

// A file URL's `pathname` keeps the drive of a Windows path behind a slash ('/D:/a/x.mjs'), which `resolve` on Windows
// turns into 'D:\D:\a\x.mjs'. Take a URL as a URL, and refuse that spelling on every host so the mistake shows on Linux too.
const URL_PATHNAME_OF_DRIVE = /^\/[A-Za-z]:[\\/]/

function modulePath(file: string | URL) {
  if (file instanceof URL) return fileURLToPath(file)
  if (URL_PATHNAME_OF_DRIVE.test(file)) {
    throw new Error(`module path is a file URL pathname with a drive letter: ${file}; pass the URL or fileURLToPath(url)`)
  }
  return file
}

function defaultSource(file: string) {
  return readFileSync(file, 'utf8')
}

function replaceImportMeta(file: string): ts.TransformerFactory<ts.SourceFile> {
  return (context) => {
    const visit: ts.Visitor = (node) => {
      if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
        return context.factory.createObjectLiteralExpression([
          context.factory.createPropertyAssignment('url', context.factory.createStringLiteral(pathToFileURL(file).href)),
          context.factory.createPropertyAssignment('dirname', context.factory.createStringLiteral(dirname(file))),
          context.factory.createPropertyAssignment('filename', context.factory.createStringLiteral(fileURLToPath(pathToFileURL(file)))),
        ])
      }
      return ts.visitEachChild(node, visit, context)
    }
    return (source) => ts.visitNode(source, visit) as ts.SourceFile
  }
}
