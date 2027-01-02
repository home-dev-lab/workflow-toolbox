import { expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
// @ts-expect-error Dependency-free release scanner is plain ESM.
import { auditPublicSurface } from '../../../scripts/shipped-public-surface.mjs'

const root = fileURLToPath(new URL('../../../..', import.meta.url))

it('ships no private names or test files in any marketplace source', () => {
  expect(auditPublicSurface(root)).toEqual([])
})
