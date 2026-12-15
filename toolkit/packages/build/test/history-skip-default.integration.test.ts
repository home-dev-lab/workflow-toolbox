// Integration: the optional history runner defaults to real Git and must observe a genuine parentless repository.
import { expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { historySkipReason } from './helpers/environment-guards.js'

it('uses the omitted Git runner for a real parentless history', ({ skip }) => {
  const root = mkdtempSync(path.join(tmpdir(), 'history-default-'))
  try {
    const env = { HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'absent-config'), PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }
    const init = spawnSync('git', ['init', '--quiet', root], { env, encoding: 'utf8' })
    if ((init.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') skip('Git absent; default-runner integration needs real Git')
    expect(init.status, init.stderr).toBe(0)
    const commit = spawnSync('git', ['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'synthetic'], { cwd: root, env, encoding: 'utf8' })
    expect(commit.status, commit.stderr).toBe(0)
    expect(historySkipReason(root, '')).toBe('local history-free repository: HEAD ancestry has 1 commit(s), ending at a parentless root')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
