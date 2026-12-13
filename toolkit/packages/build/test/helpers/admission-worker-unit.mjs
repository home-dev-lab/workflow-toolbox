import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { inProcessCli } from './in-process-cli.mjs'

export function admissionWorkerUnit(options, source) {
  const calls = [], timers = new Map()
  let instant = 1000
  const workers = []
  class Worker extends EventEmitter {
    constructor(url, settings) {
      super(); assert.ok(url.href.endsWith('/admission-worker.mjs'))
      calls.push(['worker', settings]); workers.push(this)
      this.stdout = { resume: () => calls.push(['stdout']) }
      this.stderr = { resume: () => calls.push(['stderr']) }
    }
    async terminate() { calls.push(['terminate']); return 0 }
  }
  const result = inProcessCli(new URL('../../../../../plugin/bin/lib/host/admission-process.mjs', import.meta.url), { source, modules: {
    'node:worker_threads': { Worker }, './entry-guard.mjs': { isInvokedDirectly: () => false },
    'node:fs': { readFileSync() { throw new Error('unexpected filesystem') } },
    'node:child_process': { spawn() { throw new Error('unexpected child') } },
  }, globals: { URL, performance: { now: () => instant },
    setTimeout(callback, delay) { calls.push(['timer', delay]); timers.set(1, callback); return 1 },
    clearTimeout(timer) { calls.push(['clear', timer]); timers.delete(timer) } },
  })
  const run = result.exports.workerAdmission
  const pending = run({ repo: '/fixture/repo', request: '/fixture/request' }, { FIXTURE: 'env' }, 100, 'WT_FIXTURE_ADMISSION', true, { path: '/fixture/policy.mjs' })
  const worker = workers[0]
  assert.ok(worker)
  if (options.timeout) { instant = 1100; timers.get(1)() }
  else {
    if (Object.hasOwn(options, 'verdict')) worker.emit('message', options.verdict)
    if (options.error) worker.emit('error', new Error(options.error))
    worker.emit('exit', options.code ?? 0)
  }
  return pending.then(value => ({ value, calls }))
}
