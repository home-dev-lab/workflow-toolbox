import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { memoryFiles } from './helpers/memory-files.mjs'

const entry = new URL('../../../../plugin/bin/wt-suite-lock.mjs', import.meta.url)

// Unlike a CLI runner this invokes the exported async API: process.exit is never emulated.
function suiteModules(modules, runtime, mutate) {
  const cache = new Map()
  function load(file) {
    if (cache.has(file)) return cache.get(file)
    const exports = {}, require = createRequire(file)
    cache.set(file, exports)
    const source = mutate(readFileSync(file, 'utf8'), file)
      .replaceAll('import.meta.url', JSON.stringify(pathToFileURL(file).href))
      .replaceAll('import.meta.dirname', JSON.stringify(path.dirname(file)))
    const code = ts.transpileModule(source, { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
    } }).outputText.replace(/^#![^\n]*\n/, '')
    const resolve = name => Object.hasOwn(modules, name) ? modules[name]
      : name.startsWith('.') ? load(require.resolve(name)) : require(name)
    const body = file === fileURLToPath(entry) ? `(async () => {${code}\n})()` : code
    const evaluation = runInNewContext(body, { ...runtime, exports, module: { exports }, require: resolve,
      Buffer, URL, TextDecoder, TextEncoder, structuredClone, Error, TypeError, Map, Set, AbortController })
    if (file === fileURLToPath(entry)) exports.evaluated = evaluation
    return exports
  }
  return load(fileURLToPath(entry))
}

function suiteRuntime(env) {
  const output = { stdout: '', stderr: '' }
  const process = Object.assign(new EventEmitter(), { env: { ...env }, pid: 41, ppid: 7, platform: 'linux',
    argv: ['fixture-node', 'fixture-importer'], execPath: '/fixture/node', cwd: () => '/fixture', getuid: () => 1000,
    stdout: { write(text) { output.stdout += text } },
    stderr: Object.assign(new EventEmitter(), { write(text) { output.stderr += text } }),
  })
  return { process, output, Date: class extends Date { static now() { return 42 } }, performance: { now: () => 42 } }
}

function suiteFiles() {
  const files = memoryFiles()
  return { ...files, constants: { O_RDONLY: 0, O_DIRECTORY: 65536, O_NOFOLLOW: 131072 }, readFileSync(file, encoding) {
    if (String(file).endsWith('/.claude-plugin/plugin.json')) return '{"version":"0.0.0"}'
    return files.readFileSync(file, encoding)
  } }
}

export function suiteEntrypointUnit({ env = {}, mutate = source => source, realRouting = false, routing } = {}) {
  const runtime = suiteRuntime({ WT_SUITE_LOCK: '0', WT_SUITE_LOCK_DIR: '/fixture/queue',
    WT_LAUNCHER_AGENT: 'fixture', CLAUDE_CODE_SESSION_ID: 'session', ...env })
  const children = [], completed = []
  let serial = 0
  const modules = {
    'node:fs': suiteFiles(), 'node:async_hooks': { AsyncLocalStorage },
    'node:crypto': { createHash, randomUUID: () => `nonce-${++serial}` },
    'node:os': { homedir: () => '/fixture/home', platform: () => 'linux' },
    'node:child_process': { spawn(command, args, options) {
      const child = Object.assign(new EventEmitter(), { command, args, options })
      children.push(child)
      return child
    } },
    './lib/host/entry-guard.mjs': { isInvokedDirectly: () => false },
    './lib/launcher-routing.mjs': { publishLauncherCompletion(completion, env) {
      if (env.WT_LAUNCHER_AGENT && env.WT_SUITE_LOCK_CONTEXT !== 'lane') completed.push({ completion, env })
    } },
  }
  if (realRouting) delete modules['./lib/launcher-routing.mjs']
  if (routing) modules['./lib/launcher-routing.mjs'] = routing
  const loaded = suiteModules(modules, runtime, mutate)
  function finish(index, code = 0) {
    assert.ok(children[index], `child ${index} must have started`)
    children[index].emit('spawn')
    children[index].emit('exit', code, null)
  }
  return { ...runtime, children, completed, loaded, finish }
}
