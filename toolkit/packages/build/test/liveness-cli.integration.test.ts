// Integration: the real watcher entry must parse argv and publish the relay skip line before scanning.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'

it('runs the watcher CLI and exits without arming a relay session', () => {
  const script = fileURLToPath(new URL('../../../../plugin/bin/wt-arc-watch.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [script], { encoding: 'utf8', env: { WT_SESSION_ROLE: 'relay' } })
  expect(result.status).toBe(0)
  expect(result.stderr).toBe('')
  expect(result.stdout).toBe('ARC WATCH NOT ARMED: relay session (WT_SESSION_ROLE=relay) — this session only relays; it cannot act on this watcher\'s events\n')
})
