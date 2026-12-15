import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'

const source = resolve(import.meta.dirname, '../../../test-support/bounded-hook-spawn.mjs')

function bounded(run: (...args: unknown[]) => unknown) {
  return moduleSandbox({ 'node:child_process': { spawnSync: run, execFileSync: run } }, {}).load(source) as {
    spawnSync: (command: string, args?: string[] | object, options?: object) => unknown
    execFileSync: (command: string, args?: string[], options?: object) => unknown
  }
}

it.each(['spawnSync', 'execFileSync'] as const)('%s preserves arguments and enforces the default OS deadline', (method) => {
  const calls: unknown[][] = [], result = { status: 7, stdout: 'output' }
  const host = bounded((...args) => { calls.push(args); return result })
  expect(host[method]('node', ['hook.mjs'], { encoding: 'utf8', killSignal: 'SIGTERM' })).toBe(result)
  expect(calls).toEqual([['node', ['hook.mjs'], { encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' }]])
})

it.each([0, -1, Infinity, NaN, 0.5])('rejects invalid deadline %s without launching a child', (timeout) => {
  let calls = 0
  expect(() => bounded(() => { calls++ }).spawnSync('node', [], { timeout })).toThrow(/positive integer/)
  expect(calls).toBe(0)
})

it.each(['spawnSync', 'execFileSync'] as const)('%s turns native timeout into a named failure with the native result', (method) => {
  const error = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })
  const result = { error, signal: 'SIGKILL', stdout: 'partial' }
  const host = bounded(() => { if (method === 'execFileSync') throw error; return result })
  let failure: unknown
  try { host[method]('node', ['--import', pathToFileURL('guard-preload.mjs').href, 'wt-example-hook.mjs'], { timeout: 17 }) }
  catch (caught) { failure = caught }
  expect(failure).toMatchObject({ message: 'stalled hook child: wt-example-hook.mjs exceeded 17 ms',
    cause: error, result: method === 'execFileSync' ? error : result })
})

it('preserves options overloads and non-timeout errors', () => {
  const calls: unknown[][] = [], error = Object.assign(new Error('missing'), { code: 'ENOENT' })
  const host = bounded((...args) => { calls.push(args); return { error, status: null } })
  expect(host.spawnSync('node', { input: 'source', encoding: 'utf8' })).toEqual({ error, status: null })
  expect(calls[0]).toEqual(['node', [], { input: 'source', encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' }])
  expect(() => bounded(() => { throw error }).execFileSync('node')).toThrow(error)
})
