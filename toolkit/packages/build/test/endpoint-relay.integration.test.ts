// These standalone locks exercise the real default loopback transport and Node startup instrumentation.
import { execFileSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it.each([{ name: 'wt-lane-all-429', count: 1 }])('$name real dependency contract', ({ name, count }) => {
  const script = fileURLToPath(new URL(`./${name}.integration.test.mjs`, import.meta.url))
  const output = execFileSync(process.execPath, ['--test', script], { encoding: 'utf8', timeout: 20_000 })
  expect(output).toMatch(new RegExp(`(?:pass ${count}|# pass ${count})`))
})
