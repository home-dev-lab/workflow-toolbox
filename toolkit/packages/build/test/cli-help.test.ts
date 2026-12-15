import { describe, expect, it } from 'vitest'
import { JUSTIFIED_EXCLUSIONS, allOperatorCliFiles, BIN_DIR } from './helpers/operator-cli-population.js'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'

const files = allOperatorCliFiles()

it('discovers real files, and the exclusion list names only files that still exist', () => {
  expect(files.length).toBeGreaterThan(0)
  for (const name of Object.keys(JUSTIFIED_EXCLUSIONS)) expect(files).toContain(name)
})
it('plugin/bin contains nonempty quota probe source', () => {
  expect(readFileSync(join(BIN_DIR, 'wt-quota-probe.mjs'), 'utf8').length).toBeGreaterThan(0)
})

describe('cli-help — exclusion reasons are non-empty prose, not a placeholder', () => {
  for (const [name, reason] of Object.entries(JUSTIFIED_EXCLUSIONS)) {
    it(`${name}: has a real reason`, () => {
      expect(reason.length).toBeGreaterThan(20)
    })
  }
})
