import { fileURLToPath } from 'node:url'
import { posix, win32 } from 'node:path'
import { expect, it } from 'vitest'
import { moduleSandbox } from '../../packages/build/test/helpers/entry-module-sandbox.js'

it.each([posix, win32])('quality lint paths preserve $sep spelling and reject missing coverage', async (path) => {
  const module = moduleSandbox(fileURLToPath(new URL('../quality-changed-lint.mjs', import.meta.url)), {
    process: {}, modules: { 'node:path': path, eslint: {}, 'typescript-eslint': {},
      './quality-changed-measure.mjs': {}, './quality-changed-functions.mjs': {} },
  })
  const lintText = module.lintText as (eslint: unknown, root: string, file: string, text: string) => Promise<unknown>
  const eslint = {
    calculateConfigForFile: async () => ({ rules: {
      complexity: [2, 10], 'max-lines-per-function': [2, { max: 40, skipBlankLines: true, skipComments: true, IIFEs: true }],
      '@typescript-eslint/no-explicit-any': [2],
    } }),
    lintText: async (_text: string, options: { filePath: string }) => {
      expect(options.filePath).toBe(path.join('/fixture', 'code.mjs'))
      return []
    },
  }
  await expect(lintText(eslint, '/fixture', 'code.mjs', '')).rejects.toThrow('eslint did not lint')
})
