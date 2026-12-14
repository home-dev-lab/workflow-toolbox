// integration: proves the real hook entry reads stdin, writes its envelope, and persists prompt state.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it('wires the prompt hook through the native Node adapter', () => {
  const root = mkdtempSync(join(tmpdir(), 'wt-grounding-entry-'))
  try {
    const config = join(root, 'config'), state = join(root, 'state')
    mkdirSync(config)
    const registry = join(config, 'grounding-sources.json')
    writeFileSync(registry, '[{"family":"native-fixture","query":"missing-fixture {{query}}","holds":"fixture","stale_after_days":1}]')
    const hook = fileURLToPath(new URL('../../../../plugin/bin/wt-grounding-prompt-hook.mjs', import.meta.url))
    const result = spawnSync(process.execPath, [hook], { cwd: root, encoding: 'utf8',
      env: { HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: config, PATH: '', WT_GROUNDING_STATE_DIR: state,
        WT_GROUNDING_DEFAULT_REGISTRY: registry, CLAUDE_PLUGIN_OPTION_GROUNDING_SOURCES: registry },
      input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'entry', cwd: root, prompt: 'check the fixture' }) })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit',
      additionalContext: 'Before settling checkable facts: state your prediction; ask which sources could confirm or refute it; treat any departure in either direction as a finding to explain. Applicable source families: native-fixture.' } })
    expect(readdirSync(state)).toEqual(['entry--prompt.json'])
    expect(JSON.parse(readFileSync(join(state, 'entry--prompt.json'), 'utf8'))).toEqual({ contextKey: 'initial', promptNumber: 1, lastPromptFired: 1 })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

function nativeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'wt-grounding-adapter-'))
  const config = join(root, 'config')
  mkdirSync(config)
  const registry = join(config, 'grounding-sources.json')
  writeFileSync(registry, '[{"family":"native-fixture","query":"missing-fixture {{query}}","holds":"fixture","stale_after_days":1}]')
  return { root, env: { HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: config, PATH: '',
    WT_GROUNDING_STATE_DIR: join(root, 'state'), WT_GUARD_JOURNAL_DIR: join(root, 'journal'), WT_GUARD_JOURNAL_TEST_ORIGIN: '1',
    WT_GROUNDING_DEFAULT_REGISTRY: registry, CLAUDE_PLUGIN_OPTION_GROUNDING_SOURCES: registry,
    CLAUDE_PLUGIN_OPTION_GROUNDING_PRE_SEND: 'refuse' } }
}

it('wires the pre-send entry, synchronous notice writer and native journal', () => {
  const { root, env } = nativeFixture()
  try {
    const transcript = join(root, 'session.jsonl')
    writeFileSync(transcript, '{"type":"user","message":{"role":"user","content":"prepare"}}\n')
    const hook = fileURLToPath(new URL('../../../../plugin/bin/wt-grounding-pre-send-hook.mjs', import.meta.url))
    const result = spawnSync(process.execPath, [hook], { cwd: root, env, encoding: 'utf8', input: JSON.stringify({
      hook_event_name: 'PreToolUse', session_id: 'entry', cwd: root, transcript_path: transcript,
      tool_name: 'mcp__plugin_atrium_atrium__speak', tool_input: { message: 'claim' } }) })
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: 'Ground the outbound claim first: what is your prediction, which sources could confirm or refute it, and what departure in either direction needs explaining? Countable families: built-in Read/Grep/Glob/LSP; registered MCP reads; registered shell recipes; native-fixture. No grounding query appears since the last human message. This exact retry will pass.' } })
    const journal = readdirSync(env.WT_GUARD_JOURNAL_DIR)
    expect(journal).toHaveLength(1)
    expect(JSON.parse(readFileSync(join(env.WT_GUARD_JOURNAL_DIR, journal[0]!), 'utf8'))).toMatchObject({
      guard: 'wt-grounding-pre-send-hook.mjs', decision: 'blocked', class: 'refused', origin: 'test', session: 'entry' })
    expect(JSON.parse(readFileSync(join(env.WT_GROUNDING_STATE_DIR, 'entry--main.json'), 'utf8')).refusedKeys).toHaveLength(1)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('wires the sources CLI argv slice and public registry adapter', () => {
  const { root, env } = nativeFixture()
  try {
    const cli = fileURLToPath(new URL('../../../../plugin/bin/wt-grounding-sources.mjs', import.meta.url))
    const result = spawnSync(process.execPath, [cli, 'list', '--json'], { cwd: root, env, encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout)).toEqual([{ family: 'native-fixture', query: 'missing-fixture {{query}}',
      holds: 'fixture', stale_after_days: 1, layer: 'user', source: env.CLAUDE_PLUGIN_OPTION_GROUNDING_SOURCES, missing: true }])
  } finally { rmSync(root, { recursive: true, force: true }) }
})
