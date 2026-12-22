import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const HOOK = join(ROOT, 'plugin/bin/wt-duplicate-pilot-guard-hook.mjs')
const CARD = '9000000000000000001'
const OWNER = 'a0123456789abcdef'
const NOW = '2026-10-03T12:00:00.000Z'
const OLD = '2026-10-01T12:00:00.000Z'
// The OS boundary turns a synchronous FIFO hang into a failure; this is not a speed assertion.
const HANG_BOUND_MS = 30_000
let root: string
let env: NodeJS.ProcessEnv

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wt-duplicate-pilot-'))
  for (const name of ['home', 'live', 'registry', 'journal', 'config']) mkdirSync(join(root, name))
  env = {
    HOME: join(root, 'home'), USERPROFILE: join(root, 'home'),
    CLAUDE_CONFIG_DIR: join(root, 'config'), CLAUDE_PLUGIN_DATA: '', WT_GUARD_MODE: 'enforce',
    WT_LIVENESS_DIR: join(root, 'live'), WT_OUTBOUND_GUARD_DIR: join(root, 'registry'),
    WT_GUARD_JOURNAL_DIR: join(root, 'journal'), WT_GUARD_JOURNAL_TEST_ORIGIN: '1',
    WT_GUARD_JOURNAL_NOW: NOW, WT_DUPLICATE_PILOT_HORIZON_H: '12',
    WT_FAIL_OPEN_TRACE_SELF_TEST: '', WT_SDK_ROLE_GUARD_FAILURE: '',
  }
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function pre() {
  return {
    hook_event_name: 'PreToolUse', tool_name: 'Agent', session_id: 'session-demo', tool_use_id: 'spawn-second',
    cwd: root, tool_input: { subagent_type: 'pilot', prompt: `PILOT-CARD: ${CARD}` },
  }
}
function spawn() {
  return { t: 'spawn', child: OWNER, subagentType: 'pilot', cardIds: [CARD], at: NOW }
}
function registry(records: unknown[]) {
  writeFileSync(join(root, 'registry', 'session-demo.jsonl'), records.map(r => JSON.stringify(r)).join('\n') + '\n')
}

describe('duplicate pilot spawn guard: real FIFO boundaries', () => {
  // Integration reason: only a real FIFO and child process prove a stale FIFO cannot block the hook.
  it.skipIf(process.platform === 'win32')('never opens registry files older than the horizon', () => {
    // A FIFO blocks any reader forever: the hook finishes only if it skips the stale file before reading it.
    registry([spawn()])
    const stale = join(root, 'registry', 'stale-session.jsonl')
    expect(spawnSync('mkfifo', [stale]).status).toBe(0)
    utimesSync(stale, new Date(OLD), new Date(OLD))
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(pre()), encoding: 'utf8', env, timeout: HANG_BOUND_MS })
    expect(r.error, 'the hook must not block on a stale registry file').toBeUndefined()
    expect(JSON.parse(r.stdout).hookSpecificOutput.additionalContext).toContain(OWNER)
  })
  // Integration reason: real fresh FIFOs in all three sources must not block a real hook process.
  it.skipIf(process.platform === 'win32')('never blocks on a fresh FIFO in the registry, liveness or journal', () => {
    registry([spawn()])
    for (const file of ['registry/stuck.jsonl', 'live/stuck.json', 'journal/2026-W41.ndjson']) {
      expect(spawnSync('mkfifo', [join(root, file)]).status).toBe(0)
    }
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(pre()), encoding: 'utf8', env, timeout: HANG_BOUND_MS })
    expect(r.error, 'the hook must not block on a special file').toBeUndefined()
    expect(JSON.parse(r.stdout).hookSpecificOutput.additionalContext).toContain(OWNER)
  })
})
