// integration: real Git must emit the porcelain rename and hash format the unit adapter consumes.
import { execFileSync, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'

it('captures a real rename through the CLI and reports both vacated and destination paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'postdiff-contract-'))
  const env = { HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' }
  const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env })
  const cli = resolve(import.meta.dirname, '../../../../plugin/bin/wt-lane-postdiff-check.mjs')
  try {
    git(['init', '-q']); writeFileSync(join(root, 'old-name.ts'), 'export {}\n'); git(['add', '.'])
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture'])
    const before = join(root, 'before.txt')
    const snapshot = spawnSync(process.execPath, [cli, 'snapshot', '--worktree', root, '--out', before], { encoding: 'utf8', env })
    expect(snapshot.status).toBe(0); expect(readFileSync(before, 'utf8')).toBe('')
    git(['mv', 'old-name.ts', 'src-new-name.ts'])
    expect(git(['status', '--porcelain=v1', '-z', '--untracked-files=all'])).toBe('R  src-new-name.ts\0old-name.ts\0?? before.txt\0')
    const result = spawnSync(process.execPath, [cli, 'check', '--worktree', root, '--before', before, '--brief-paths', 'src'], { encoding: 'utf8', env })
    expect(result.status).toBe(3)
    expect(result.stdout).toContain('OUT-OF-BRIEF  old-name.ts')
    expect(result.stdout).toContain('OUT-OF-BRIEF  src-new-name.ts')
    expect(result.stderr).toContain('nothing was reverted')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
