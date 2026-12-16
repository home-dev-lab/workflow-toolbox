import { fileURLToPath } from 'node:url'
import { it } from 'vitest'
import { standaloneLocks } from './helpers/tc-cp-1-runtime.js'

it.each([{ name: 'endpoint-relay-parity', count: 1 }, { name: 'endpoint-relay-defaults', count: 4 }])('$name standalone locks', async ({ name, count }) => {
  const script = fileURLToPath(new URL(`./${name}.test.mjs`, import.meta.url))
  await standaloneLocks(script, count)
})
