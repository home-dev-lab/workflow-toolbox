import { readFileSync } from 'node:fs'
import paths, { dirname, resolve } from 'node:path'
import { createContext, Script } from 'node:vm'
import ts from 'typescript'
import * as files from './memory-files.js'
import { virtualFixturePaths } from './fixture-paths.mjs'

let instant = 1_800_000_000_000
const pending: { at: number, callback: () => void }[] = []
export function scheduleScriptEvent(callback: () => void, ms: number) { pending.push({ at: instant + ms, callback }) }

function advance(ms: number) {
  instant += ms
  for (const timer of pending.splice(0)) {
    if (timer.at <= instant) timer.callback()
    else pending.push(timer)
  }
}

class FixtureDate extends Date {
  constructor(value: string | number = instant) { super(value) }
  static override now() { return instant }
}

class Exit {
  constructor(readonly status: number) {}
}

function execute(file: string, context: ReturnType<typeof createContext>, cache: Map<string, object>, pathApi = paths, filesystem: object = files): object {
  const cached = cache.get(file)
  if (cached) return cached
  const module = { exports: {} }
  cache.set(file, module.exports)
  const require = (name: string) => {
    if (name === 'node:fs') return filesystem
    if (name === 'node:path') return pathApi
    if (!name.startsWith('.')) throw new Error(`undeclared script dependency: ${name}`)
    return execute(resolve(dirname(file), name), context, cache, pathApi, filesystem)
  }
  const source = ts.transpileModule(readFileSync(file, 'utf8').replace(/^#![^\n]*/, ''), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const wrapper = new Script(`(function(require, module, exports) {${source}\n})`, { filename: file })
  wrapper.runInContext(context)(require, module, module.exports)
  return module.exports
}

export function execFileSync(binary: string, args: string[], options: { encoding: string; paths?: typeof paths; filesystem?: object }): string {
  if (binary !== process.execPath || options.encoding !== 'utf8') throw new Error('unexpected script invocation')
  let stdout = ''
  const context = createContext({ Date: FixtureDate, SharedArrayBuffer, Int32Array,
    Atomics: { wait: (_array: unknown, _index: number, _value: number, ms: number) => advance(ms) },
    process: { argv: [binary, ...args], stdout: { write: (text: string) => { stdout += text } },
      stderr: { write: () => { throw new Error('unexpected stderr') } }, exit: (status: number) => { throw new Exit(status) } },
  })
  const pathApi = scriptPaths(args, options)
  try { execute(args[0]!, context, new Map(), pathApi, options.filesystem) } catch (error) {
    if (!(error instanceof Exit)) throw error
    if (error.status !== 0) throw Object.assign(new Error(`script exited ${error.status}`), { status: error.status, stdout })
  }
  return stdout
}

function scriptPaths(args: string[], options: { paths?: typeof paths; filesystem?: object }) {
  if (options.paths != null) return options.paths
  if (options.filesystem) return paths
  return args.slice(1).some(value => /^[A-Za-z]:[\\/]/.test(value)) ? paths.win32 : virtualFixturePaths
}
