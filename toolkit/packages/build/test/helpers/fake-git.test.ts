import { expect, it } from 'vitest'
import { fakeGit } from './fake-git.js'

it('matches exact argv and cwd, records options and reuses responses', () => {
  const git = fakeGit({ '["status","--porcelain"]': { cwd: '/repo', status: 137, stdout: ' M a\n', stderr: 'interrupted' } })
  const options = { cwd: '/repo', encoding: 'utf8', timeout: 500 }
  expect(git.run('git', ['status', '--porcelain'], options)).toMatchObject({ status: 137, stdout: ' M a\n', stderr: 'interrupted' })
  expect(git.run('git', ['status', '--porcelain'], options).status).toBe(137)
  expect(git.calls).toEqual([{ args: ['status', '--porcelain'], options }, { args: ['status', '--porcelain'], options }])
  expect(() => git.run('git', ['status'], options)).toThrow('unscripted git call')
  expect(() => git.run('git', ['status', '--porcelain'], { cwd: '/other' })).toThrow('unexpected cwd')
  expect(() => git.run('other', [], {})).toThrow('unexpected binary')
})
