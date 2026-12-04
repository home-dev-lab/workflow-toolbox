import { spawnSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { withoutRealDeps } from './helpers/no-real-deps.js'

it('the throwing dependency guard reaches clocks, timers and named launcher imports', () => {
  withoutRealDeps(() => {
    expect(() => Date.now()).toThrow('real dependency forbidden: now')
    expect(() => performance.now()).toThrow('real dependency forbidden: now')
    expect(() => setTimeout(() => {}, 0)).toThrow('real dependency forbidden: setTimeout')
    expect(() => spawnSync('unused')).toThrow('real dependency forbidden: spawnSync')
  })
  expect(Date.now()).toBeTypeOf('number')
})
