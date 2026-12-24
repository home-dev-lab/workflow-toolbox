import { expect, it } from 'vitest'
import { join } from 'node:path'
import { packPaths } from './helpers/pack-contract.js'

it('locates the Java diagnostics declaration beneath its pack directory', () => {
  const paths = packPaths('java')
  expect(paths.lspDeclarationPath).toBe(join(paths.packDir, '.lsp.json'))
})
