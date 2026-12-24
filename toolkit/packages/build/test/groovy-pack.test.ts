import { expect, it } from 'vitest'
import { join } from 'node:path'
import { packPaths } from './helpers/pack-contract.js'

it('locates the Groovy pack manifest beneath its pack directory', () => {
  const paths = packPaths('groovy')
  expect(paths.manifestPath).toBe(join(paths.packDir, 'pack.json'))
})
