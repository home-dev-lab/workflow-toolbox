import { readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { expect, it } from 'vitest'
import { withoutRealDeps } from './helpers/no-real-deps.js'

const before = readFileSync(new URL('./fixtures/held-processes-before.mjs.txt', import.meta.url), 'utf8')
const current = readFileSync(new URL('../../../test-support/held-processes.mjs', import.meta.url), 'utf8')

function evaluate(source: string, platform: string, failure?: string) {
  const calls: unknown[] = [], events = new EventEmitter()
  let pid = 40
  const spawn = (...args: unknown[]) => {
    calls.push(['spawn', ...args])
    return Object.assign(new EventEmitter(), { pid: ++pid as number | undefined, exitCode: null as number | null,
      signalCode: null as string | null, kill: (signal: string) => calls.push(['child.kill', signal]) })
  }
  const process = { platform, on: (name: string, listener: () => void) => { calls.push(['on', name]); events.on(name, listener) },
    kill: (...args: unknown[]) => { calls.push(['kill', ...args]); if (failure) throw Object.assign(Error(failure), { code: failure }) } }
  const exports: Record<string, (...args: unknown[]) => ReturnType<typeof spawn>> = {}
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  runInNewContext(compiled, { exports, process, require: (name: string) => {
    expect(name).toBe('node:child_process'); return { spawn }
  } })
  return { api: exports, calls, events }
}

function exercise(source: string, platform: string, mode: string) {
  const f = evaluate(source, platform, ['ESRCH', 'EPERM'].includes(mode) ? mode : undefined)
  const child = f.api.spawnHeld!('fixture-node', ['', 'λ'], { stdio: 'pipe', detached: false })
  const second = f.api.spawnHeld!('second')
  if (mode === 'exited') { child.exitCode = 7; child.emit('exit', 7) }
  if (mode === 'signalled') child.signalCode = 'SIGTERM'
  if (mode === 'missing-pid') child.pid = undefined
  let error: string | undefined
  try { f.api.stopHeld!(child, mode === 'signal' ? 'SIGTERM' : undefined) } catch (caught) { error = (caught as Error).message }
  f.events.emit('exit'); f.api.reapHeld!()
  return { calls: f.calls, error, returned: [child.pid, second.pid] }
}

const modes = ['live', 'exited', 'signalled', 'missing-pid', 'signal', 'ESRCH', 'EPERM']
it.each(['linux', 'darwin', 'win32'].flatMap(platform => modes.map(mode => [platform, mode])))('matches the original outputs, errors and ordered calls (%s, %s)', (platform, mode) => withoutRealDeps(() => {
  expect(exercise(current, platform!, mode!)).toEqual(exercise(before, platform!, mode!))
}))

it('the comparison detects a deliberately reversed process-group signal', () => withoutRealDeps(() => {
  const mutated = current.replace('host.kill(-child.pid, signal)', 'host.kill(child.pid, signal)')
  expect(exercise(mutated, 'linux', 'live')).not.toEqual(exercise(before, 'linux', 'live'))
}))
