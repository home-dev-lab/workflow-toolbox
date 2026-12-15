// integration: compare static checkout enumeration with real Git, including ignored and deleted files.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { repositoryFiles } from './helpers/repository-files.js'

it('enumerates tracked plus untracked checkout bytes exactly like the Git surface scan', () => {
  const root = mkdtempSync(join(tmpdir(), 'repository-files-'))
  const env = { HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env })
  try {
    git(['init', '-q']); writeFileSync(join(root, '.gitignore'), 'ignored/\n*.cache\n')
    for (const name of ['tracked.txt', 'gone.txt', 'forced.cache', 'unicode-é.txt']) writeFileSync(join(root, name), 'fixture')
    git(['add', '.']); git(['add', '-f', 'forced.cache']); rmSync(join(root, 'gone.txt'))
    mkdirSync(join(root, 'ignored')); writeFileSync(join(root, 'ignored/no.txt'), 'ignored')
    writeFileSync(join(root, 'untracked.txt'), 'fixture'); writeFileSync(join(root, 'temp.cache'), 'ignored')
    const expected = git(['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0')
      .filter((name) => name && name !== 'gone.txt').sort()
    expect(repositoryFiles(root, true)).toEqual(expected)
    expect(repositoryFiles(root, false)).toEqual(['.gitignore', 'forced.cache', 'tracked.txt', 'unicode-é.txt'])
    git(['update-index', '--index-version=3'])
    expect(repositoryFiles(root, true)).toEqual(expected)
    git(['update-index', '--index-version=4'])
    expect(repositoryFiles(root, true)).toEqual(expected)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('scans only tracked surfaces by default, excluding untracked generated files', () => {
  const root = mkdtempSync(join(tmpdir(), 'repository-files-'))
  const env = { HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env })
  try {
    git(['init', '-q'])
    writeFileSync(join(root, '.gitignore'), '.claude-plugin/types/\n')
    writeFileSync(join(root, 'tracked.txt'), 'fixture')
    git(['add', '.'])
    const generated = join(root, 'plugin/.claude-plugin/types/probe')
    mkdirSync(generated, { recursive: true })
    writeFileSync(join(generated, 'index.d.ts'), 'export interface Probe {}\n')
    writeFileSync(join(root, 'untracked.txt'), 'fixture')
    expect(repositoryFiles(root)).toEqual(['.gitignore', 'tracked.txt'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})
