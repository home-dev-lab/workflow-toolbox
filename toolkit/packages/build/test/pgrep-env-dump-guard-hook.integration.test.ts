// Integration: the real hook executable must carry enforcement across its stdin/stdout process boundary.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const HOOK = fileURLToPath(new URL('../../../../plugin/bin/wt-pgrep-env-dump-guard-hook.mjs', import.meta.url))
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function run(command: string, mode?: string, agent_id?: string) {
  const root = mkdtempSync(join(tmpdir(), 'wt-pgrep-boundary-'))
  roots.push(root)
  const home = join(root, 'home')
  mkdirSync(home)
  return spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, agent_id }),
    encoding: 'utf8', cwd: root,
    env: { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: home, XDG_STATE_HOME: join(root, 'state'),
      WT_PGREP_GUARD_MODE: mode, WT_GUARD_JOURNAL_DIR: join(root, 'journal') },
  })
}

describe('real hook process enforce boundary', () => {
  // Reason: checks the executable's serialized denial and silence, rather than just the matcher.
  it('denies a subagent invocation and stays silent on its quoted mention', () => {
    const denied = run('pgrep -fa synthetic-fixture', 'enforce', 'worker')
    expect(denied.status).toBe(0)
    expect(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
    expect(run('echo "pgrep -fa synthetic-fixture"', 'enforce', 'worker').stdout).toBe('')
  })
})
