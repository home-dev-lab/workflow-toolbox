// integration: the native command-line entry must recognize --help before arming its timer.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'

it('runs the native wake-floor entry and publishes its CLI usage', () => {
  const root = mkdtempSync(join(tmpdir(), 'wake-floor-entry-'))
  try {
    const result = spawnSync(process.execPath, [resolve(import.meta.dirname, '../../../../plugin/bin/wt-wake-floor.mjs'), '--help'], {
      encoding: 'utf8', env: sealedPluginCliEnv(root),
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('wt-wake-floor')
    expect(result.stdout).toContain('--project <dir>')
    expect(result.stdout).toContain('--poll <seconds>')
    expect(result.stderr).toBe('')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
