// integration: the default helper adapters must inspect real Git and append a real stage receipt.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
// @ts-expect-error runtime ESM launcher helpers
import { checkGitWorktree, writeLaneStage } from '../../../../plugin/bin/wt-lane.mjs'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'

it('uses the unchanged production defaults for Git inspection and stage writes', () => {
  const root = mkdtempSync(join(tmpdir(), 'lane-helper-entry-'))
  try {
    const result = spawnSync('git', ['init', '-q'], { cwd: root, env: sealedPluginCliEnv(root) })
    expect(result.status).toBe(0)
    expect(checkGitWorktree(root)).toBe(true)
    const log = join(root, 'nested/lane.log')
    writeLaneStage(log, 'running')
    expect(readFileSync(log, 'utf8')).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z stage=running\n$/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
