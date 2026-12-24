import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { moduleSandbox } from './module-sandbox.js'
import { EventEmitter } from 'node:events'
import { pathToFileURL } from 'node:url'

export async function secondOpinionWorker(source: string, missing = false) {
  const messages: unknown[] = [], calls: string[] = []
  const formatter = moduleSandbox({ './entry-guard.mjs': { isInvokedDirectly: () => false },
    'node:worker_threads': {}, 'node:fs': {}, 'node:child_process': {} }, {}).load(
    new URL('../../../../../plugin/bin/lib/host/admission-process.mjs', import.meta.url))
  const requireModule = (name: string): unknown => {
    if (name === 'node:worker_threads') return { parentPort: { postMessage: (value: unknown) => messages.push(value), close: () => calls.push('close') },
      workerData: { repo: '/fixture/repo', request: '/fixture/request', env: {}, moduleVariable: 'WT_SECOND_OPINION_ADMISSION', admission: { path: '/fixture/policy # space.mjs' } } }
    if (name === 'node:url') return { pathToFileURL: (file: string) => { calls.push(file); return pathToFileURL(file) } }
    if (name === './admission.mjs') return formatter
    if (name !== pathToFileURL('/fixture/policy # space.mjs').href || missing) throw new Error('policy import failed')
    const exports = {}
    runInNewContext(compile(source), { exports, Error, Object })
    return exports
  }
  const worker = new URL('../../../../../plugin/bin/lib/host/admission-worker.mjs', import.meta.url)
  await runInNewContext(`(async () => { ${compile(readFileSync(worker, 'utf8'))}\n })()`, {
    require: requireModule, exports: {}, Error,
    setInterval: () => { calls.push('keepalive'); return 1 }, clearInterval: () => calls.push('clear'),
  })
  return { value: messages[0], messages, calls }
}

function compile(source: string) {
  return ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText
}

export async function secondOpinionDeadline() {
  let instant = 1000
  const worker = new EventEmitter()
  let terminate = 0
  const api = moduleSandbox({ './entry-guard.mjs': { isInvokedDirectly: () => false },
    'node:worker_threads': { Worker: class { constructor() { return worker } } },
    'node:fs': {}, 'node:child_process': {} }, {
    performance: { now: () => instant },
    setTimeout: () => 1, clearTimeout: () => {},
  }).load(new URL('../../../../../plugin/bin/lib/host/admission-process.mjs', import.meta.url))
  Object.assign(worker, { terminate: async () => { terminate++ } })
  const run = api.workerAdmission as (options: object, env: object, timeout: number, variable: string, silent: boolean, admission: object) => Promise<string | null>
  const pending = run({ repo: '/fixture', request: '/fixture/request' }, {}, 100, 'WT_FIXTURE_ADMISSION', false, { path: '/fixture/policy.mjs' })
  instant = 1100
  worker.emit('message', null)
  worker.emit('exit', 0)
  return { value: await pending, terminate }
}

export async function secondOpinionBounded(platform: string, path: string, verdict: string | null | (() => Promise<string | null>) = null) {
  let started = false
  const child = Object.assign(new EventEmitter(), { pid: 42, exitCode: 0, signalCode: null, connected: false,
    stdout: { resume() {}, destroy() {} }, stderr: { resume() {}, destroy() {} },
    send() { void Promise.resolve().then(() => typeof verdict === 'function' ? verdict() : verdict)
      .then(refusal => child.emit('message', { refusal })) },
    stdio: [null, null, null, null, { on() {}, destroy() {}, end() { child.emit('exit', 0) } }],
  })
  const api = moduleSandbox({ 'node:worker_threads': {}, 'node:child_process': {}, './entry-guard.mjs': { isInvokedDirectly: () => false } }, {
    process: { platform: 'linux', execPath: '/fixture/node', stderr: { write() {} } },
    performance: { now: () => 1000 }, setTimeout: () => 1, clearTimeout: () => {},
  }).load(new URL('../../../../../plugin/bin/lib/host/admission.mjs', import.meta.url))
  const run = api.boundedAdmission as (options: object, env: object, settings: object) => Promise<string | null>
  const value = await run({ repo: '/fixture/repo', request: '/fixture/request' }, {}, {
    moduleVariable: 'WT_SECOND_OPINION_ADMISSION', timeoutVariable: 'WT_SECOND_OPINION_ADMISSION_TIMEOUT_MS', admission: { path },
    host: { platform, fork: () => { started = true; return child } },
  })
  return { value, started }
}
