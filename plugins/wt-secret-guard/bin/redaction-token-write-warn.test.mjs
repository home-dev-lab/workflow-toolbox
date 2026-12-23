import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { warningLine } from './redaction-token-write-warn-core.mjs'

const token = 'secret:' + 'assignment' + '#' + 'b1c2d3'
const payload = (name, data) => ({ hook_event_name: 'PreToolUse', tool_name: name, tool_input: data, cwd: '/synthetic/project' })

test('parsed hook warns only using additionalContext for all generic surfaces', async () => {
  const cases = [['Write', { content: token }], ['Edit', { new_string: token }], ['MultiEdit', { edits: [{ new_string: token }] }], ['NotebookEdit', { new_source: token }], ['Bash', { command: `git commit -m '${token}'` }], ['mcp__atrium__speak', { text: token }]]
  for (const [name, data] of cases) {
    const output = JSON.parse(await warningLine(payload(name, data)))
    assert.deepEqual(Object.keys(output), ['hookSpecificOutput'])
    assert.deepEqual(Object.keys(output.hookSpecificOutput), ['hookEventName', 'additionalContext'])
    assert.equal(output.hookSpecificOutput.hookEventName, 'PreToolUse')
    const text = output.hookSpecificOutput.additionalContext
    for (const word of ['warn-only', 'went through', 'REPAIR', 'never guess', 'grep -nE']) assert.ok(text.includes(word))
    assert.equal(text.includes(token), false)
  }
})

test('parsed hook is silent for clean exempt and unsupported calls', async () => {
  const cases = ['{', payload('Write', { content: 'clean' }), payload('Write', { content: token, file_path: 'plugins/wt-secret-guard/docs/a.md' }), payload('Bash', { command: `printf '%s' '${token}'` }), payload('mcp__other__comment', { text: token }), { ...payload('Write', { content: token }), hook_event_name: 'PostToolUse' }]
  for (const input of cases) {
    assert.equal(await warningLine(input), '')
  }
})

test('other events do not load the scanner', async () => {
  const load = () => { throw new Error('unexpected scanner load') }
  for (const input of [null, {}, { hook_event_name: 'PostToolUse' }]) assert.equal(await warningLine(input, load), '')
})

test('scanner load failure rejects for the wrapper to handle', async () => {
  const missing = new Error('missing scanner')
  await assert.rejects(warningLine(payload('Write', { content: token }), () => { throw missing }), missing)
})

// Executable reference of the original inline logic; compare output and call order.
async function originalLine(input, loadScan) {
  if (input?.hook_event_name !== 'PreToolUse') return ''
  const { scanHookInput, warningContext } = await loadScan()
  const result = scanHookInput(input)
  if (result.exempt || !result.total) return ''
  const additionalContext = warningContext(input.tool_name, result)
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext } }) + '\n'
}

async function observed(run, input, answer, failure) {
  const calls = []
  const load = async () => {
    calls.push('load')
    if (failure) throw failure
    return {
      scanHookInput: value => { calls.push(['scan', value]); return answer },
      warningContext: (tool, result) => { calls.push(['context', tool, result]); return 'synthetic context' },
    }
  }
  try { return { output: await run(input, load), calls } }
  catch (error) { return { error, calls } }
}

test('extracted logic matches original output, errors and ordered scanner calls', async () => {
  const inputs = [null, {}, { hook_event_name: 'PostToolUse' }, payload('Write', {}), payload('MultiEdit', {}), payload('Bash', {})]
  for (const input of inputs) {
    for (const answer of [{ total: 0 }, { total: 2 }, { total: 2, exempt: true }]) {
      for (const failure of [undefined, new Error('scanner unavailable')]) {
        assert.deepEqual(await observed(warningLine, input, answer, failure), await observed(originalLine, input, answer, failure))
      }
    }
  }
})

test('plugin registers all persisted generic tools with a five-second timeout', () => {
  const config = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../.claude-plugin/plugin.json'), 'utf8'))
  assert.ok(config.hooks.PreToolUse, 'PreToolUse matcher must be registered')
  const entry = config.hooks.PreToolUse[0]
  const tools = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'mcp__plugin_atrium_atrium__speak', 'mcp__plugin_atrium_atrium__amend_held_message', 'mcp__plugin_atrium_atrium__edit_message', 'mcp__atrium__speak']
  assert.deepEqual(entry.matcher.split('|'), tools)
  assert.equal(entry.hooks[0].timeout, 5)
  assert.equal(entry.hooks[0].command, 'node "${CLAUDE_PLUGIN_ROOT}/bin/redaction-token-write-warn.mjs"')
  assert.ok(config.hooks.SessionStart)
})
