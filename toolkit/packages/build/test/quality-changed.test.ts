import { expect, it } from 'vitest'
import { join } from 'node:path'
// @ts-expect-error Node ESM quality module
import { lintText } from '../../../scripts/quality-changed-lint.mjs'
// @ts-expect-error Node ESM quality module
import { git as stageGit } from '../../../scripts/quality-changed-git.mjs'

it.each(['absent result', 'ignored result', 'wrong path', 'wrong config'])('coverage invariant rejects %s', async (mode) => {
  const eslint = {
    calculateConfigForFile: async () => ({ rules: mode === 'wrong config' ? {} : {
      complexity: [2, 10], 'max-lines-per-function': [2, { max: 40, skipBlankLines: true, skipComments: true, IIFEs: true }],
      '@typescript-eslint/no-explicit-any': [2],
    } }),
    lintText: async (text: string, options: { filePath: string }) => {
      expect(text).toBe('')
      expect(options.filePath).toBe(join('/fixture', 'code.mjs'))
      return mode === 'absent result' ? [] : [{ filePath: join('/fixture', mode === 'wrong path' ? 'other.mjs' : 'code.mjs'),
        messages: mode === 'ignored result' ? [{ message: 'File ignored because of a matching ignore pattern.' }] : [] }]
    },
  }
  await expect(lintText(eslint, '/fixture', 'code.mjs', '')).rejects.toThrow(mode === 'wrong config' ? 'owner config missing' : 'eslint did not lint')
})

it('Git wrapper bounds every subprocess and forces no lazy fetch over caller environment', () => {
  const calls: unknown[] = []
  const result = stageGit('/fixture', ['show', 'HEAD:file'], { GIT_NO_LAZY_FETCH: '0' },
    (command: string, args: string[], options: unknown) => { calls.push([command, args, options]); return 'fixture bytes' })
  expect(result).toBe('fixture bytes')
  expect(calls).toEqual([['git', ['-C', '/fixture', 'show', 'HEAD:file'], {
    env: { GIT_NO_LAZY_FETCH: '1' }, timeout: 120000, encoding: 'utf8', maxBuffer: 268435456, stdio: ['ignore', 'pipe', 'pipe'],
  }]])
})
