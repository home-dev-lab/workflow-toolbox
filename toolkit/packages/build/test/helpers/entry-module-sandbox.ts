import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { Script } from 'node:vm'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

type SandboxOptions = {
  modules: Record<string, unknown>
  process: Record<string, unknown>
  source?: (file: string, text: string) => string
  replacements?: Record<string, string>
  clock?: () => number
}

let replacementFiles: Record<string, string> = {}
export function setSandboxReplacements(replacements: Record<string, string>) { replacementFiles = replacements }

// Execute the complete entry, including its original activation and error handling.
// Only committed source is read; every host capability used by that source is supplied.
export function moduleSandbox(entry: string, options: SandboxOptions) {
  const cache = new Map<string, { exports: Record<string, unknown> }>()
  const nativeRequire = createRequire(import.meta.url)
  function load(file: string): Record<string, unknown> {
    const cached = cache.get(file)
    if (cached) return cached.exports
    const module = { exports: {} }
    cache.set(file, module)
    const original = readFileSync(options.replacements?.[file] ?? replacementFiles[file] ?? file, 'utf8')
    const transformed = options.source ? options.source(file, original) : original
    const source = transformed.replace(/^#![^\n]*\n/, '').replaceAll('import.meta.url', JSON.stringify(pathToFileURL(file).href))
    const code = ts.transpileModule(source, { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
    } }).outputText
    const require = (name: string) => {
      if (Object.hasOwn(options.modules, name)) return options.modules[name]
      if (name.startsWith('.')) return load(resolve(dirname(file), name))
      if (['node:path', 'node:crypto', 'node:url'].includes(name)) return nativeRequire(name)
      throw new Error(`Unscripted module: ${name}`)
    }
    const run = new Script(`(function(require,module,exports,process,Date,console){${code}\n})`, { filename: file })
    const date = options.clock ? class extends FixedDate { static override now() { return options.clock!() } } : FixedDate
    run.runInThisContext()(require, module, module.exports, options.process, date, sandboxConsole(options.process))
    return module.exports
  }
  return load(entry)
}

class FixedDate extends Date {
  constructor(value: string | number = 1_800_000_000_000) { super(value) }
  static override now() { return 1_800_000_000_000 }
}

function sandboxConsole(process: Record<string, unknown>) {
  const output = process as { stdout: { write: (text: string) => void }; stderr: { write: (text: string) => void } }
  return {
    log: (...values: unknown[]) => output.stdout.write(`${values.join(' ')}\n`),
    error: (...values: unknown[]) => output.stderr.write(`${values.join(' ')}\n`),
  }
}
