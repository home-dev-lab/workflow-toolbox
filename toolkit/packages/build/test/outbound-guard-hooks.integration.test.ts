// Integration: real CLI activation, stdin transport, exit codes and nested sibling-scan argv require a child process.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'

const bin = fileURLToPath(new URL('../../../../plugin/bin/', import.meta.url))
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function environment() {
  const root = mkdtempSync(join(tmpdir(), 'outbound-cli-')); roots.push(root)
  return { root, env: { HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, 'config'),
    WT_OUTBOUND_GUARD_DIR: join(root, 'registry'), CLAUDE_PLUGIN_DATA: join(root, 'data'), XDG_STATE_HOME: join(root, 'state') } }
}

it('the real heartbeat and session-start CLIs execute their sibling scan', () => {
  const { env } = environment()
  const heartbeat = spawnSync(process.execPath, [join(bin, 'wt-registry-heartbeat-hook.mjs')], {
    env, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'synthetic' }),
  })
  expect(heartbeat.status).toBe(0)
  expect(heartbeat.stdout).toBe('{}')
  const start = spawnSync(process.execPath, [join(bin, 'wt-session-start-registry-hook.mjs')], {
    env, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'synthetic' }),
  })
  expect(start.status).toBe(0)
  expect(start.stdout).toContain(`node ${join(bin, 'wt-spawn-registry-scan.mjs')} --session synthetic --quiet-min 20`)
})
