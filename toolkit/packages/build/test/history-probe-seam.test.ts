import { expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { historySkipReason } from './helpers/environment-guards.js'
import { withoutRealDeps } from './helpers/no-real-deps.js'

type Probe = NonNullable<Parameters<typeof historySkipReason>[2]>
type Reply = ReturnType<Probe>
const beforeSource = readFileSync(new URL('./helpers/history-before.mjs.txt', import.meta.url), 'utf8')
const compile = new Function('spawnSync', `${beforeSource}\nreturn historySkipReason`) as (spawn: Probe) => typeof historySkipReason
const reply = (stdout: string, status = 0): Reply => ({ status, signal: null, stdout, stderr: '' })
const cases = [
  [reply('true'), reply('')], [reply('false'), reply('1'.repeat(40))],
  [reply('false'), reply(`${'2'.repeat(40)} ${'1'.repeat(40)}\n${'1'.repeat(40)}`)],
  [reply('false'), reply('invalid')], [reply('false'), reply('1'.repeat(64))],
  [reply('true', 128), reply('', 128)], [reply('false'), reply('', 9)],
  [reply('false'), reply('', 143)],
]

function observe(results: Reply[], ci: string | undefined, original: boolean) {
  const calls: unknown[] = []
  const start: Probe = (command, args, options) => {
    calls.push([command, args, options])
    const result = results[calls.length - 1]
    if (!result) throw new Error('unexpected runner call')
    return result
  }
  const run = original ? compile(start) : (root: string, value: string | undefined) => historySkipReason(root, value, start)
  return { value: run('/history', ci), calls }
}

it('matches the original history outputs and exact ordered runner arguments across 40 scenarios', () => withoutRealDeps(() => {
  for (const results of cases) for (const ci of [undefined, '', '1', 'true', 'false']) {
    expect(observe(results, ci, false)).toEqual(observe(results, ci, true))
  }
}))

it('propagates runner failures without inventing missing-history evidence', () => withoutRealDeps(() => {
  const start = vi.fn(() => { throw Object.assign(new Error('missing binary'), { code: 'ENOENT' }) })
  expect(() => historySkipReason('/history', '', start)).toThrow('missing binary')
  expect(start).toHaveBeenCalledExactlyOnceWith('git', ['rev-parse', '--is-shallow-repository'], { cwd: '/history', encoding: 'utf8' })
}))

it.each([39, 40, 64, 65])('keeps the root-commit byte-length boundary at %i', (length) => withoutRealDeps(() => {
  const results = [reply('false'), reply('a'.repeat(length))]
  const result = observe(results, '', false)
  expect(result.value).toBe(length === 40 || length === 64
    ? 'local history-free repository: HEAD ancestry has 1 commit(s), ending at a parentless root' : null)
}))
