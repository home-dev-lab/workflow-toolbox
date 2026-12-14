// Integration: proves the real CLI entry and Git worktree-removal adapter agree with the unit protocol.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const cli = fileURLToPath(new URL('../../../../plugin/bin/wt-worktree-remove.mjs', import.meta.url))

it('runs the public CLI entry and removes a real unretained worktree through the default Git adapter', () => {
  const root = mkdtempSync(join(tmpdir(), 'remove-contract-'))
  const project = join(root, 'repo'), target = join(root, 'tree')
  const env = { PATH: process.env.PATH, HOME: root, CLAUDE_CONFIG_DIR: root,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, env, encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
  }
  try {
    git('init', '-q', project)
    git('-C', project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'base')
    git('-C', project, 'worktree', 'add', '-q', '-b', 'topic', target)
    const result = spawnSync(process.execPath, [cli, '--dir', target, '--force'], { cwd: root, env, encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe(`removed worktree ${target}\n`)
    expect(result.stderr).toBe('')
    expect(existsSync(target)).toBe(false)
    const help = spawnSync(process.execPath, [cli, '--help'], { cwd: root, env, encoding: 'utf8' })
    expect(help.status).toBe(0)
    expect(help.stdout).toBe('Usage: node wt-worktree-remove.mjs --dir <absolute-worktree-path> [--board-id <id>] [--force]\n')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
