import { describe, expect, it } from 'vitest'
import { JUSTIFIED_EXCLUSIONS } from './helpers/operator-cli-population.js'

describe('cli-help — exclusion reasons are non-empty prose, not a placeholder', () => {
  for (const [name, reason] of Object.entries(JUSTIFIED_EXCLUSIONS)) {
    it(`${name}: has a real reason`, () => {
      expect(reason.length).toBeGreaterThan(20)
    })
  }
})
