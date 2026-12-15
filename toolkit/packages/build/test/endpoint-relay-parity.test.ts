import { execFileSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it.each([{ name: 'endpoint-relay-parity', count: 1 }, { name: 'endpoint-relay-defaults', count: 4 }])('$name standalone locks', ({ name, count }) => {
  const script = fileURLToPath(new URL(`./${name}.test.mjs`, import.meta.url))
  const output = execFileSync(process.execPath, ['--test', script], { encoding: 'utf8', timeout: 20_000 })
  expect(output).toMatch(new RegExp(`(?:pass ${count}|# pass ${count})`))
})
