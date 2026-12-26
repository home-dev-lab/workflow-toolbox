import * as fs from 'node:fs'
import * as path from 'node:path'
import * as url from 'node:url'
import * as crypto from 'node:crypto'
import { Script, createContext } from 'node:vm'
import ts from 'typescript'

// Like async-script, but filesystem operations use Linux semantics in a case-owned root.
function compile(file) {
  const source = fs.readFileSync(file, 'utf8').replace(/^#![^\n]*/, '')
    .replaceAll('import.meta.url', JSON.stringify(url.pathToFileURL(file).href))
  return ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
  } }).outputText
}

function fixtureClock(now) {
  return class extends Date {
    constructor(value = now()) { super(value) }
    static now() { return now() }
  }
}

export function privateModule(entry, root, process, now = () => 1_800_000_000_000, adapters = {}) {
  const modules = {
    'node:fs': fs, 'node:path': path, 'node:url': url, 'node:crypto': crypto,
    'node:os': { homedir: () => root, tmpdir: () => root }, ...adapters,
  }
  const context = createContext({ process, Date: fixtureClock(now), Buffer, URL, console })
  const cache = new Map()
  function load(file) {
    const cached = cache.get(file)
    if (cached) return cached.exports
    const module = { exports: {} }
    cache.set(file, module)
    const require = (name) => {
      if (name === '@workflow-toolbox/std') return load(url.fileURLToPath(new URL('../packages/std/src/index.ts', import.meta.url)))
      if (name.startsWith('.')) {
        const resolved = path.resolve(path.dirname(file), name)
        return load(fs.existsSync(resolved) ? resolved : resolved.replace(/\.js$/, '.ts'))
      }
      if (!(name in modules)) throw new Error(`undeclared private-module dependency: ${name}`)
      const adapter = modules[name]
      return adapter && typeof adapter === 'object' ? { ...adapter, default: adapter } : adapter
    }
    new Script(`(function(require,module,exports){${compile(file)}\n})`, { filename: file })
      .runInContext(context)(require, module, module.exports)
    return module.exports
  }
  return load(url.fileURLToPath(entry))
}
