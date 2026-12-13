// Integration: the real CLI must preserve argv parsing, stdout JSON and its process exit status.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'

it('prints a usage verdict and exits 2 for an omitted agent selector', () => {
  const script = fileURLToPath(new URL('../../../../plugin/bin/wt-check-observer-pairing.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [script, '--subagents-dir', '/unused'], { encoding: 'utf8' })
  expect(result.status).toBe(2)
  expect(result.stderr).toBe('')
  expect(JSON.parse(result.stdout)).toEqual({
    status: 'unknown', failureClass: 'usage',
    reason: 'usage: wt-check-observer-pairing.mjs --subagents-dir <dir> (--agent-id <rawId> | --name <observedAgentName>) [--window-sec 300]',
  })
})
