import { it } from 'vitest'
// @ts-expect-error Standalone executable model contracts.
import { resolutionContracts } from '../../../test-support/model-resolution-contract.mjs'

it.each(resolutionContracts as [string, () => Promise<void>][])('uses consistent model settings at %s', async (_name, run) => {
  await run()
})
