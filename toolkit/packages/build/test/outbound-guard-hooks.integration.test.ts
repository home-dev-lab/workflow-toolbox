// Integration: real CLI activation, stdin transport, exit codes and nested sibling-scan argv require a child process.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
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

it('the real hook CLI writes one spawn envelope and the real scan CLI reads it', () => {
  const { root, env } = environment()
  const result = spawnSync(process.execPath, [join(bin, 'wt-outbound-guard-hook.mjs')], { env, encoding: 'utf8', input: JSON.stringify({
    hook_event_name: 'PostToolUse', tool_name: 'Agent', session_id: 'synthetic',
    tool_input: { name: 'worker', description: 'fixture work' }, tool_response: { agent_id: 'child' },
  }) })
  expect(result.status).toBe(0)
  expect(result.stdout).toBe('')
  expect(result.stderr).toBe('')
  const record = JSON.parse(readFileSync(join(root, 'registry', 'synthetic.jsonl'), 'utf8'))
  expect(record).toMatchObject({ t: 'spawn', parentName: '(main-loop)', child: 'child', childName: 'worker', purpose: 'fixture work' })
  const scan = spawnSync(process.execPath, [join(bin, 'wt-spawn-registry-scan.mjs'), '--session', 'synthetic', '--json'], { env, encoding: 'utf8' })
  expect(scan.status).toBe(0)
  expect(JSON.parse(scan.stdout)).toMatchObject({ totalSpawns: 1, open: 1, flagged: [] })
})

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
