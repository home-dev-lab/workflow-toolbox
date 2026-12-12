// The real CLI must read its argv and report a relay session without creating config state.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'

it('runs the watcher entry with relay argv and leaves its config directory empty', () => {
  const root = mkdtempSync(join(tmpdir(), 'quota-watch-entry-'))
  try {
    const run = spawnSync(process.execPath, [fileURLToPath(new URL('../../../../plugin/bin/wt-quota-watch.mjs', import.meta.url)), '--poll', '5'], {
      encoding: 'utf8', env: sealedPluginCliEnv(root, { CLAUDE_CONFIG_DIR: root, WT_SESSION_ROLE: 'relay' }),
    })
    expect([run.status, run.stdout, run.stderr]).toEqual([0,
      "QUOTA WATCH NOT ARMED: relay session (WT_SESSION_ROLE=relay) — this session only relays; it cannot act on this watcher's events\n", ''])
    expect(readdirSync(root)).toEqual([])
  } finally { rmSync(root, { recursive: true, force: true }) }
})
