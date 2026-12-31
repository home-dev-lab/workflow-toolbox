import { describe, expect, it } from 'vitest'
import { spawningWorkers } from '../../../scripts/spawning-workers.mjs'

describe('workers of the process-spawning test project', () => {
  it.each([[3, 2], [4, 2], [12, 2], [18, 3], [24, 4], [40, 6], [128, 6]])('a machine with %i cores gets %i', (cores, workers) => {
    expect(spawningWorkers({ cores })).toBe(workers)
  })

  it('takes the requested number instead of the default', () => {
    expect(spawningWorkers({ requested: '4', cores: 40 })).toBe(4)
  })

  it('never goes above the limit set for every test project', () => {
    expect(spawningWorkers({ cores: 40, ceiling: 1 })).toBe(1)
    expect(spawningWorkers({ requested: '5', cores: 40, ceiling: 2 })).toBe(2)
  })

  it.each(['0', '-1', '2.5', 'many'])('refuses %s', requested => {
    expect(() => spawningWorkers({ requested, cores: 40 })).toThrow(/positive integer/)
  })
})
