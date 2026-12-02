import { execFileSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it('locks the model bridge observation and all-429 worker verdict', () => {
  const script = fileURLToPath(new URL('./wt-lane-all-429.test.mjs', import.meta.url))
  const output = execFileSync(process.execPath, ['--test', script], { encoding: 'utf8', timeout: 20_000 })
  expect(output).toMatch(/(?:pass 7|# pass 7)/)
})

it('locks cross-connection accounting and the actual worker shutdown wiring', () => {
  const script = fileURLToPath(new URL('./wt-lane-all-429-review.node.test.mjs', import.meta.url))
  const output = execFileSync(process.execPath, ['--test', script], { encoding: 'utf8', timeout: 20_000 })
  expect(output).toMatch(/pass 32/)
})
