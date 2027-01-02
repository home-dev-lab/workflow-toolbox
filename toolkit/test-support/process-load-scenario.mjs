import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const SOURCE = new URL('../scripts/process-enumeration-load.mjs', import.meta.url)

function scenarioSpawn(options, calls) {
  let workers = 0
  return (command, args, settings) => {
    calls.push(['spawn', command, args, settings])
    const child = new EventEmitter()
    child.pid = 100 + workers
    child.send = (message) => calls.push(['send', child.pid, message])
    if (args.includes('--worker')) {
      workers++
      queueMicrotask(() => child.emit('message', { ready: true, childPid: 200 + workers, descriptors: 8 }))
    } else {
      queueMicrotask(() => child.emit('exit', options.code ?? null, options.signal ?? null))
    }
    return child
  }
}

export async function runLoadScenario(options = {}, source = readFileSync(SOURCE, 'utf8')) {
  const calls = [], timers = []
  let stdout = '', stderr = ''
  const process = new EventEmitter()
  Object.assign(process, { execPath: '/node', platform: 'linux', env: { ONLY: 'fixture' },
    argv: ['/node', '/harness', '--workers', '6', '--', '/command', 'literal & arg'],
    kill: (...args) => calls.push(['kill', ...args]),
    exit: (code) => calls.push(['exit', code]),
    stdout: { write: (text) => { stdout += text } }, stderr: { write: (text) => { stderr += text } } })
  const context = { process, spawn: scenarioSpawn(options, calls),
    requireSuiteLease: async () => { calls.push(['lease']) },
    setTimeout(callback, ms) {
      const timer = { callback, ms, unref() { calls.push(['unref', ms]) } }
      timers.push(timer)
      return timer
    },
    clearTimeout(timer) { calls.push(['clear', timer.ms]) },
    fileURLToPath: () => '/harness', isInvokedDirectly: () => true,
    openSync: (...args) => { calls.push(['open', ...args]); return calls.length },
    closeSync: (...args) => calls.push(['close', ...args]),
  }
  // The direct-entry condition is executed unchanged; only ESM linking is replaced.
  const script = source.replace(/^import .*\n/gm, '').replaceAll('import.meta.url', '"file:///harness"')
  const completion = runInNewContext(script.replace('leasedMain().catch', 'globalThis.completion = leasedMain().catch') + '\nglobalThis.completion', context)
  await completion
  if (options.interrupt) process.emit(options.interrupt)
  return { status: process.exitCode, stdout, stderr, calls, timers }
}
