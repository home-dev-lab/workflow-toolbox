import { spawnSync, HOOK_SPAWN_TIMEOUT_MS } from '../../../test-support/bounded-hook-spawn.mjs'
import { existsSync, readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { sealRuleNarrative } from '../../../test-support/rule-narrative-stub.js'
import { runSplitChild } from '../../../../plugin/bin/lib/rule-narrative-split.mjs'
import { fileEvent } from './helpers/file-event.js'

const hook = fileURLToPath(new URL('../../../../plugin/bin/wt-rule-convention-guard-hook.mjs', import.meta.url))
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

// These cases verify actual termination of hostile OS processes, not proposal formatting.
it.skipIf(process.platform === 'win32').each(['stall', 'grandchild', 'exit-descendant'])(
  'bounds a hostile %s child and prints the decision', mode => {
    const root = mkdtempSync(join(tmpdir(), 'narrative-containment-'))
    roots.push(root)
    const payload = { hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: root,
      tool_input: { file_path: join(root, 'rules/x.md'), content: 'Keep retries since 2026-10-01.' } }
    const run = spawnSync(process.execPath, [hook], { input: JSON.stringify(payload), encoding: 'utf8',
      env: sealRuleNarrative(root, { TEST_RULE_STUB_MODE: mode, WT_RULE_NARRATIVE_SPLIT_TIMEOUT_MS: '1000' }) })
    expect(run.status).toBe(0)
    const output = JSON.parse(run.stdout).hookSpecificOutput
    expect(output.permissionDecision).toBe('deny')
    expect(output.permissionDecisionReason).toContain('no proposal available')
    if (mode !== 'exit-descendant') expect(output.permissionDecisionReason).toContain('split deadline exceeded')
  }, HOOK_SPAWN_TIMEOUT_MS + 5000)

// The watchdog must exit an otherwise live process even when the injected promise never settles.
it.skipIf(process.platform === 'win32')('emits the decision and exits on its own watchdog when an injected split never resolves', () => {
  const root = mkdtempSync(join(tmpdir(), 'narrative-watchdog-'))
  roots.push(root)
  const payload = { hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: root,
    tool_input: { file_path: join(root, 'rules', 'x.md'), content: '2026-10-01' } }
  const script = `import { enrichDecision } from ${JSON.stringify(pathToFileURL(hook).href)};
    setInterval(() => {}, 1000);
    await enrichDecision(${JSON.stringify(payload)},
      [{lineNumber:1,tier:'deny',detector:'DATE (ISO)',match:'2026-10-01',snippet:'2026-10-01'}],
      [{lineNumber:1,text:'2026-10-01'}], () => new Promise(() => {}));`
  const env = sealRuleNarrative(root, { WT_RULE_NARRATIVE_SPLIT_TIMEOUT_MS: '1000', WT_GUARD_JOURNAL_DIR: join(root, 'journal') })
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env })
  expect(run.status, run.stderr).toBe(0)
  const output = JSON.parse(run.stdout).hookSpecificOutput
  expect(output.permissionDecision).toBe('deny')
  expect(output.permissionDecisionReason).toContain('split deadline exceeded')
  expect(existsSync(env.TEST_RULE_STUB_RECORD!)).toBe(false)
}, HOOK_SPAWN_TIMEOUT_MS + 5000)

function aliveOnProc(stat: string) {
  try { return !readFileSync(stat, 'utf8').includes(') Z ') }
  catch (error) {
    if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code!)) return false
    throw error
  }
}

// Positive /proc liveness followed by termination proves kernel process-group cleanup.
it.skipIf(process.platform !== 'linux')('kills a process-group grandchild positively observed alive before the kill', async () => {
  const root = mkdtempSync(join(tmpdir(), 'narrative-cleanup-'))
  roots.push(root)
  const env = sealRuleNarrative(root, { TEST_RULE_STUB_MODE: 'grandchild' })
  const controller = new AbortController()
  const result = runSplitChild({ instruction: 'fixture', stdin: '{"lines":[]}', timeoutMs: 20000, env, signal: controller.signal })
  let record: { pid: number; grandchild: number } | undefined
  try {
    const ready = fileEvent(root, () => existsSync(env.TEST_RULE_STUB_RECORD!))
    try { await ready.promise } finally { ready.close() }
    record = JSON.parse(readFileSync(env.TEST_RULE_STUB_RECORD!, 'utf8'))
    expect(record?.grandchild).toBeGreaterThan(0)
    const stat = `/proc/${record!.grandchild}/stat`
    expect(aliveOnProc(stat)).toBe(true)
    controller.abort()
    expect(await result).toEqual({ ok: false, reason: 'split deadline exceeded' })
    const goneUntil = Date.now() + 15000
    while (Date.now() < goneUntil && aliveOnProc(stat)) await new Promise(resolve => setTimeout(resolve, 10))
    expect(aliveOnProc(stat)).toBe(false)
  } finally {
    controller.abort()
    await result
    if (record?.pid) { try { process.kill(-record.pid, 'SIGKILL') } catch { /* gone */ } }
  }
}, HOOK_SPAWN_TIMEOUT_MS * 3 + 5000)
