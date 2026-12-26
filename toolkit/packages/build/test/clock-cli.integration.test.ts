// Integration: real Node entry points verify argv, stdin, exit codes and default host adapters.
import { afterEach, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'

const bin = fileURLToPath(new URL('../../../../plugin/bin/', import.meta.url))
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'clock-cli-')); roots.push(root)
  return { root, env: { HOME: root, XDG_STATE_HOME: join(root, 'state'), CLAUDE_CONFIG_DIR: join(root, 'config'),
    CLAUDE_CODE_SESSION_ID: 'fixture-session', WT_GUARD_JOURNAL_DIR: join(root, 'journal'),
    WT_GUARD_JOURNAL_TEST_ORIGIN: '1', WT_OUTBOUND_GUARD_DIR: join(root, 'registry'),
    WT_DELEGATE_WAKE_DIR: join(root, 'wake') } }
}

function run(name: string, f: ReturnType<typeof fixture>, args: string[] = [], input = '{}') {
  return spawnSync(process.execPath, [join(bin, name), ...args], { cwd: f.root, env: f.env, input, encoding: 'utf8' })
}

it('the producer entry writes a snapshot consumed by the real Stop entry', () => {
  const f = fixture()
  mkdirSync(join(f.root, '.claude')); writeFileSync(join(f.root, '.claude/planka.json'), '{"boardId":"b1"}')
  run('wt-autonomy-arm.mjs', f, ['--project', f.root])
  const produced = run('wt-actionable-snapshot-producer-hook.mjs', f, [], JSON.stringify({
    hook_event_name: 'PostToolUse', tool_name: 'mcp__planka__get_board', cwd: f.root, tool_input: { boardId: 'b1' },
    tool_response: { content: [{ type: 'text', text: JSON.stringify({ id: 'b1', lists: [
      { name: 'Next', cards: [{ id: '100020', name: 'Ready', description: 'Depends-on: none' }] },
    ] }) }] },
  }))
  const transcript = join(f.root, 'session.jsonl'); writeFileSync(transcript, '{}\n')
  const stopped = run('wt-actionable-gate-hook.mjs', f, [], JSON.stringify({
    hook_event_name: 'Stop', cwd: f.root, transcript_path: transcript, session_id: 'fixture-session',
  }))
  expect(produced.status, produced.stderr).toBe(0)
  expect(stopped.status, stopped.stderr).toBe(0)
  expect(JSON.parse(stopped.stdout).hookSpecificOutput).toEqual({ hookEventName: 'Stop',
    additionalContext: expect.stringContaining('1 actionable item(s) remain') })
})
