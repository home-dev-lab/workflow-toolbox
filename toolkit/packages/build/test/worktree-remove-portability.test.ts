import { join, posix, win32 } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { afterEach, expect, it } from 'vitest'
import { isOrchestratorSource, removalGit, existsSync, mkdirSync, writeFileSync } from './helpers/worktree-remove-memory.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it.each([posix, win32])('removal git double accepts $sep spellings of the same fixture paths', (path) => {
  const root = mkdtempSync(join(tmpdir(), 'wt-removal-paths-')); roots.push(root)
  const project = join(root, 'repo')
  const tree = join(root, 'trees', 'first')
  mkdirSync(project, { recursive: true }); mkdirSync(tree, { recursive: true }); writeFileSync(join(tree, 'marker'), 'x')
  const git = removalGit(project)
  const spelled = (value: string) => path.sep === '/' ? value.replaceAll('\\', '/') : path.resolve('C:\\', value)
  expect(git('git', ['-C', spelled(tree), 'rev-parse', '--git-common-dir'], { cwd: spelled(join(root, 'trees')), encoding: 'utf8' }))
    .toContain('.git')
  git('git', ['-C', spelled(project), 'worktree', 'remove', '--force', spelled(tree)], { cwd: spelled(project), stdio: 'inherit' })
  expect(existsSync(tree)).toBe(false)
})

it.each([posix, win32])('orchestrator source detection accepts $sep paths', (path) => {
  expect(isOrchestratorSource(path.join('/fixture', 'bin', 'wt-run-orchestrator.mjs'))).toBe(true)
  expect(isOrchestratorSource(path.join('/fixture', 'bin', 'other.mjs'))).toBe(false)
})
