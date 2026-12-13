// integration: proves real Git worktree porcelain and the queue hook's original stdin/JSON entry contract.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'
// @ts-expect-error runtime .mjs module
import { registeredWorktrees } from '../../../../plugin/bin/lib/lane-live-scan.mjs'

it('enumerates a real repository and its linked worktree through git, without a wall-clock bound', () => {
  const root = mkdtempSync(join(tmpdir(), 'queue-git-contract-'))
  try {
    const repo = join(root, 'repo'), lane = join(root, 'lane')
    mkdirSync(repo)
    const env = sealedPluginCliEnv(root, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' })
    const git = (args: string[]) => expect(spawnSync('git', ['-c', 'commit.gpgSign=false', ...args], { cwd: repo, env }).status).toBe(0)
    git(['init', '--quiet'])
    writeFileSync(join(repo, 'seed.txt'), 'seed', 'utf8')
    git(['add', 'seed.txt'])
    git(['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '--quiet', '-m', 'seed'])
    git(['worktree', 'add', '--quiet', '-b', 'lane-branch', lane])
    const untimedSpawn = (command: string, args: string[], options: Record<string, unknown>) => {
      const untimed: Record<string, unknown> = { ...options, env }; delete untimed.timeout
      return spawnSync(command, args, untimed)
    }
    const scan = registeredWorktrees(repo, { spawnSyncImpl: untimedSpawn })
    expect(scan.status).toBe('known')
    const canonical = (path: string) => realpathSync.native(path)
    expect(scan.worktrees.map(canonical)).toEqual([canonical(repo), canonical(lane)])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('the real queue hook entry silently accepts a retried Stop before probing dependencies', () => {
  const root = mkdtempSync(join(tmpdir(), 'queue-cli-contract-'))
  try {
    const hook = fileURLToPath(new URL('../../../../plugin/bin/wt-queue-not-empty-gate-hook.mjs', import.meta.url))
    const result = spawnSync(process.execPath, [hook], { cwd: root, encoding: 'utf8', env: sealedPluginCliEnv(root), input: '{"stop_hook_active":true}' })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe('')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
