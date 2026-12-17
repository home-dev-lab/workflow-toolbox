import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createContext, Script } from 'node:vm'
import ts from 'typescript'
import * as files from './memory-files.js'
import * as path from 'node:path'
import * as url from 'node:url'
import * as crypto from 'node:crypto'

class Exit { constructor(readonly code: number) {} }
export const SCRIPT_NOW = 1_800_000_000_000
export class FixtureDate extends Date {
  constructor(value: string | number = SCRIPT_NOW) { super(value) }
  static override now() { return SCRIPT_NOW }
}

export function scriptContext(env: NodeJS.ProcessEnv, argv: string[], write: (text: string) => void, wait: (callback: () => void, ms: number) => void, now = () => SCRIPT_NOW) {
  class ContextDate extends FixtureDate {
    constructor(value: string | number = now()) { super(value) }
    static override now() { return now() }
  }
  return createContext({ Date: ContextDate, Buffer, URL, TextDecoder, AbortController,
    setTimeout: wait, clearTimeout: () => {}, console: { log: write },
    process: { env, argv: ['/fixture/node', ...argv], platform: 'linux', pid: 123, ppid: 1, cwd: () => '/fixture',
      stdout: { write, on: () => {} }, stderr: { write: () => {} }, exit: (code: number) => { throw new Exit(code) } },
  })
}

function nodeModule(name: string, context: ReturnType<typeof createContext>) {
  const real = privateFilesystem(name, context)
  if (real) return real
  if (name === 'node:fs') return { ...files, writeSync: (_fd: number, text: string) => text.length }
  if (name === 'node:fs/promises') return files.promises
  if (name === 'node:path') return path
  if (name === 'node:url') return url
  if (name === 'node:crypto') return { ...crypto, randomBytes: (size: number) => Buffer.alloc(size, 1), randomUUID: () => 'fixture-id' }
  if (name === 'node:os') return { homedir: () => context.process.env.HOME ?? '/fixture/home', tmpdir: files.tmpdir }
  if (name === 'node:child_process') return { execFileSync: () => { throw new Error('external process forbidden') } }
  throw new Error(`undeclared script dependency: ${name}`)
}

function privateFilesystem(name: string, context: ReturnType<typeof createContext>) {
  if (!context.filesystem) return null
  if (name === 'node:fs') return context.filesystem
  return name === 'node:fs/promises' ? context.filesystem.promises : null
}


function compile(file: string) {
  const source = readFileSync(file, 'utf8').replace(/^#![^\n]*/, '')
    .replaceAll('import.meta.url', JSON.stringify(url.pathToFileURL(file).href))
  return ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
}

export function loadScriptModule(file: string, context: ReturnType<typeof createContext>, cache = new Map<string, object>()): object {
  if (cache.has(file)) return cache.get(file)!
  const module = { exports: {} }
  cache.set(file, module.exports)
  const require = (name: string) => name.startsWith('.')
    ? loadScriptModule(resolve(dirname(file), name), context, cache) : nodeModule(name, context)
  const wrapper = new Script(`(function(require,module,exports){${compile(file)}\n})`, { filename: file })
  wrapper.runInContext(context)(require, module, module.exports)
  return module.exports
}

export async function runAsyncScript(file: string, context: ReturnType<typeof createContext>) {
  const manifest = resolve(dirname(file), '../.claude-plugin/plugin.json')
  if (!context.filesystem) {
    files.mkdirSync(dirname(manifest), { recursive: true })
    files.writeFileSync(manifest, readFileSync(manifest, 'utf8'))
  }
  const module = { exports: {} }
  const cache = new Map<string, object>()
  const require = (name: string) => name.startsWith('.')
    ? loadScriptModule(resolve(dirname(file), name), context, cache) : nodeModule(name, context)
  const wrapper = new Script(`(async function(require,module,exports){${compile(file)}\n})`, { filename: file })
  try { await wrapper.runInContext(context)(require, module, module.exports) }
  catch (error) { if (!(error instanceof Exit) || error.code !== 0) throw error }
}
