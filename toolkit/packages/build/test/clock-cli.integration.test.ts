// Integration: real Node entry points verify argv, stdin, exit codes and default host adapters.
import { afterEach, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

it('the warning hook reads stdin and emits its complete warn-only event', () => {
  const f = fixture()
  const result = run('wt-find-newermt-format-guard-hook.mjs', f, [], JSON.stringify({
    hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'find . -newermt yesterday' },
  }))
  expect(result.status).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse',
    additionalContext: expect.stringContaining('find -newermt "yesterday"') } })
})

it('arming uses the real clock and filesystem and status reads the same marker', () => {
  const f = fixture()
  const before = Date.now()
  const armed = run('wt-autonomy-arm.mjs', f, ['--project', f.root])
  const marker = join(f.env.XDG_STATE_HOME, 'wt-queue-gate', `engine-${f.root.replace(/[^A-Za-z0-9-]/g, '-')}.json`)
  const value = JSON.parse(readFileSync(marker, 'utf8'))
  expect(armed.status).toBe(0)
  expect(armed.stdout).toContain(`AUTONOMY MANDATE: armed — ${marker}`)
  expect(value).toMatchObject({ sessionId: 'fixture-session', projectDir: f.root })
  expect(value.declaredAtMs).toBeGreaterThanOrEqual(before)
  expect(value.declaredAtMs).toBeLessThanOrEqual(Date.now())
  expect(value.declaredAt).toBe(new Date(value.declaredAtMs).toISOString())
  expect(run('wt-autonomy-arm.mjs', f, ['--project', f.root, '--status']).status).toBe(0)
})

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

it('the watcher argv route emits the absent-mandate remedy and exits after one poll', () => {
  const f = fixture()
  const result = run('wt-autonomy-watch.mjs', f, ['--once', '--project', f.root])
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('mandate=absent')
  expect(result.stdout).toContain('wt-autonomy-arm.mjs')
})

it('the scanner argv route refuses a non-agent acknowledgement with exit 2', () => {
  const f = fixture()
  const result = run('wt-delegate-wake-scan.mjs', f, ['--session', join(f.root, 'session.jsonl'), '--ack', 'worker'])
  expect(result.status).toBe(2)
  expect(result.stderr).toBe('wt-delegate-wake-scan: not a raw agent id: worker\n')
  expect(result.stdout).toBe('')
})
