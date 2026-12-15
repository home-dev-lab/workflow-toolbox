import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

type Modules = Record<string, unknown>
const compiled = new Map<string, { source: string; code: string }>()

function compile(absolute: string, readSource: (file: string) => string) {
  const source = readSource(absolute)
  const cached = compiled.get(absolute)
  if (cached?.source === source) return cached.code
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    transformers: { before: [replaceImportMeta(absolute)] },
  }).outputText
  compiled.set(absolute, { source, code })
  return code
}

// Execute the real module body, including its entry call, with isolated host adapters.
// Only source loading reads the checkout. Application reads go to the supplied fs.
export function moduleSandbox(modules: Modules, globals: Record<string, unknown>, readSource = defaultSource) {
  const cache = new Map<string, { exports: Record<string, unknown> }>()
  function load(file: string | URL): Record<string, unknown> {
    const absolute = resolve(modulePath(file))
    const cached = cache.get(absolute)
    if (cached) return cached.exports
    const module = { exports: {} }
    cache.set(absolute, module)
    const localRequire = createRequire(absolute)
    const requireModule = (specifier: string): unknown => {
      if (specifier in modules) return modules[specifier]
      if (specifier.startsWith('.')) return load(localRequire.resolve(specifier))
      return localRequire(specifier)
    }
    const code = compile(absolute, readSource)
    const asynchronous = hasTopLevelAwait(code)
    runInNewContext(asynchronous ? `(async () => {${code.replace(/^#![^\n]*\n/, '')}\n})()` : code, { ...globals, require: requireModule, module, exports: module.exports,
      __filename: absolute, __dirname: dirname(absolute), Buffer, URL, TextDecoder, TextEncoder,
      structuredClone, Error, TypeError, Map, Set }, { filename: absolute, ...(asynchronous ? { microtaskMode: 'afterEvaluate' as const } : {}) })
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
