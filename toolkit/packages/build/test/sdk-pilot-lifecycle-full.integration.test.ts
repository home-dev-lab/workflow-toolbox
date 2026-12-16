// integration: the real Git and SDK registration adapters must create durable lifecycle receipts.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'

it('reports fixture commit stderr immediately when the initial commit fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'lifecycle-invalid-date-'))
  try {
    const env = sealedPluginCliEnv(root, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_DATE: 'not-a-git-date' })
    expect(spawnSync('git', ['init', '-q'], { cwd: root, env }).status).toBe(0)
    const result = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '--allow-empty', '-qm', 'base'], { cwd: root, env, encoding: 'utf8' })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('fatal: invalid date format: not-a-git-date')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
