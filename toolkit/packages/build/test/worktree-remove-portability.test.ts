import { posix, win32 } from 'node:path'
import { expect, it } from 'vitest'
import { isOrchestratorSource, removalGit, resetFixture, existsSync, mkdirSync, writeFileSync } from './helpers/worktree-remove-memory.js'

it.each([posix, win32])('removal git double accepts $sep spellings of the same fixture paths', (path) => {
  resetFixture()
  const project = '/fixture/repo'
  const tree = '/fixture/trees/first'
  mkdirSync('/fixture/repo', { recursive: true }); mkdirSync(tree, { recursive: true }); writeFileSync(`${tree}/marker`, 'x')
  const git = removalGit(project)
  const spelled = (value: string) => path.resolve(value)
  expect(git('git', ['-C', spelled(tree), 'rev-parse', '--git-common-dir'], { cwd: spelled('/fixture/trees'), encoding: 'utf8' }))
    .toContain('.git')
  git('git', ['-C', spelled(project), 'worktree', 'remove', '--force', spelled(tree)], { cwd: spelled(project), stdio: 'inherit' })
  expect(existsSync(tree)).toBe(false)
})

it.each([posix, win32])('orchestrator source detection accepts $sep paths', (path) => {
  expect(isOrchestratorSource(path.join('/fixture', 'bin', 'wt-run-orchestrator.mjs'))).toBe(true)
  expect(isOrchestratorSource(path.join('/fixture', 'bin', 'other.mjs'))).toBe(false)
})
