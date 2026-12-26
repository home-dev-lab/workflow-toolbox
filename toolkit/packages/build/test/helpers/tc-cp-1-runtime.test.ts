import { fileURLToPath } from 'node:url'
import { it } from 'vitest'
import { standaloneLocks } from './tc-cp-1-runtime.js'

it('executes standalone assertions with native strict semantics', async () => {
  await standaloneLocks(fileURLToPath(new URL('./tc-cp-1-assertions.mjs', import.meta.url)), 1)
})
