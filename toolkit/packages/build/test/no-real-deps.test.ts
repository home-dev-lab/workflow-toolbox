import { spawnSync } from 'node:child_process'
import { expect, it, vi } from 'vitest'
import { withoutRealDeps } from './helpers/no-real-deps.js'

// The guard's replacements are captured inside the guard and invoked only after their identity is checked,
// so a regressed guard fails on identity and never reaches the real clock, timer or launcher.
it('the throwing dependency guard reaches clocks, timers and named launcher imports', () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1234)
  const real = { now: Date.now, performanceNow: performance.now, setTimeout: globalThis.setTimeout, spawnSync }
  try {
    const guarded = withoutRealDeps(() => ({ now: Date.now, performanceNow: performance.now, setTimeout: globalThis.setTimeout, spawnSync }))
    for (const key of Object.keys(real) as (keyof typeof real)[]) expect(guarded[key], key).not.toBe(real[key])
    expect(guarded.now).toThrow('real dependency forbidden: now')
    expect(guarded.performanceNow).toThrow('real dependency forbidden: now')
    expect(guarded.setTimeout).toThrow('real dependency forbidden: setTimeout')
    expect(guarded.spawnSync).toThrow('real dependency forbidden: spawnSync')
    expect({ now: Date.now, performanceNow: performance.now, setTimeout: globalThis.setTimeout, spawnSync }).toEqual(real)
    expect(Date.now).toBe(now)
    expect(now()).toBe(1234)
  } finally { now.mockRestore() }
})
