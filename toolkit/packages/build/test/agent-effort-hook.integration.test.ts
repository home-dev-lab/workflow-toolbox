// integration: runs the command the plugin registers, because only its real output shows that an agent start gets the effort and no approval.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const plugin = fileURLToPath(new URL('../../../../plugin/', import.meta.url))

function registeredScript() {
  const manifest = JSON.parse(readFileSync(join(plugin, '.claude-plugin', 'plugin.json'), 'utf8'))
  const entries = manifest.hooks.PreToolUse as { matcher: string; hooks: { command: string }[] }[]
  const commands = entries.filter(entry => entry.matcher === 'Agent').flatMap(entry => entry.hooks.map(hook => hook.command))
  const [command, ...others] = commands.filter(text => text.includes('agent-effort'))
  expect(others).toEqual([])
  const script = /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/(.+)"$/.exec(command ?? '')?.[1]
  return join(plugin, script ?? 'not-registered')
}

function start(toolInput: object, options: object) {
  const root = mkdtempSync(join(tmpdir(), 'agent-effort-'))
  try {
    const config = join(root, 'config')
    mkdirSync(config)
    writeFileSync(join(config, 'settings.json'), JSON.stringify({ pluginConfigs: { 'workflow-toolbox@test': { options } } }))
    const env = { PATH: process.env.PATH, HOME: root, USERPROFILE: root, TMPDIR: root, TEMP: root, TMP: root, SystemRoot: process.env.SystemRoot, CLAUDE_CONFIG_DIR: config, CLAUDE_PLUGIN_ROOT: plugin }
    const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: toolInput })
    const result = spawnSync(process.execPath, [registeredScript()], { encoding: 'utf8', input, env })
    expect(result.status, result.stderr).toBe(0)
    return result.stdout
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

it('gives the registered start the chosen effort, every other field unchanged, and approves nothing', () => {
  const call = { subagent_type: 'workflow-toolbox:wt-reviewer', prompt: 'Review', isolation: 'worktree' }
  expect(JSON.parse(start(call, { wt_reviewer_effort: 'high', leaf_effort: 'low' }))).toEqual({
    hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { subagent_type: 'workflow-toolbox:wt-reviewer', prompt: 'Review', isolation: 'worktree', effort: 'high' } },
  })
})

it('says nothing when the effort is named on the call or left at its default', () => {
  const call = { subagent_type: 'workflow-toolbox:wt-reviewer', prompt: 'Review' }
  expect(start({ ...call, effort: 'low' }, { wt_reviewer_effort: 'high' })).toBe('')
  expect(start(call, {})).toBe('')
})
