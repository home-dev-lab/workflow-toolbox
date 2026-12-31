// Repository-source contract: filesystem reads below are committed plugin inputs only.
import { readFileSync, readdirSync } from 'node:fs'
import { expect, it } from 'vitest'
// @ts-expect-error Standalone plugin helpers have no declaration surface.
import * as defaults from '../../../../plugin/bin/lib/executor-defaults.mjs'
import manifest from '../../../../plugin/.claude-plugin/plugin.json'

const agents = new URL('../../../../plugin/agents/', import.meta.url)
const effortDefaults = () => defaults.AGENT_EFFORT_DEFAULTS as Record<string, string> | undefined
const optionName = (name: string) => `${name.replaceAll('-', '_')}_effort`

it('covers every shipped agent with a setting whose default matches its header', () => {
  const files = readdirSync(agents).filter(name => name.endsWith('.md')).sort()
  expect(Object.keys(effortDefaults() ?? {}).sort()).toEqual(files.map(name => name.slice(0, -3)).sort())
  const config = manifest.userConfig as Record<string, { default?: unknown; description: string; title: string }>
  for (const file of files) {
    const name = file.slice(0, -3)
    const header = readFileSync(new URL(file, agents), 'utf8').split('---')[1]!
    const expected = /^effort:\s*(\S+)/m.exec(header)?.[1] ?? ''
    expect(effortDefaults()?.[name], name).toBe(expected)
    expect(config[optionName(name)]?.default, name).toBe(expected)
    expect(config[optionName(name)]?.title, name).toBeTruthy()
    expect(config[optionName(name)]?.description, name).toContain(`WT_${optionName(name).toUpperCase()}`)
  }
})

async function decide(input: Record<string, unknown>, settings: Record<string, string> = {}) {
  // @ts-expect-error Standalone plugin helpers have no declaration surface.
  const { agentEffortDecision } = await import('../../../../plugin/bin/lib/agent-effort.mjs')
  return agentEffortDecision(input, (key: string) => settings[key] ?? effortDefaults()?.[Object.keys(effortDefaults() ?? {}).find(name => optionName(name) === key)!])
}

const spawn = { subagent_type: 'workflow-toolbox:wt-reviewer', name: 'review', isolation: 'worktree', run_in_background: true, prompt: 'Review', extra: { keep: true } }

it('adds effort while preserving every spawn field and permission handling', async () => {
  const result = await decide(spawn, { wt_reviewer_effort: 'high' })
  expect(result).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...spawn, effort: 'high' } } })
  expect(spawn).not.toHaveProperty('effort')
})

it.each(['xhigh', '', undefined])('keeps an explicitly supplied effort %s', async effort => {
  expect(await decide({ ...spawn, effort }, { wt_reviewer_effort: 'high' })).toBeNull()
})

it('leaves defaults and session inheritance alone', async () => {
  for (const name of Object.keys(effortDefaults() ?? {})) {
    expect(await decide({ subagent_type: `workflow-toolbox:${name}` })).toBeNull()
  }
  expect(await decide({ subagent_type: 'workflow-toolbox:leaf' }, { leaf_effort: 'high' })).toMatchObject({ hookSpecificOutput: { updatedInput: { effort: 'high' } } })
})

it.each(['other:wt-reviewer', 'wt-reviewer', 'workflow-toolbox:missing', undefined, 'workflow-toolbox:toString'])('does not read settings for unrelated agent %s', async subagent_type => {
  // @ts-expect-error Standalone plugin helpers have no declaration surface.
  const { agentEffortDecision } = await import('../../../../plugin/bin/lib/agent-effort.mjs')
  expect(agentEffortDecision({ subagent_type }, () => { throw new Error('must not read') })).toBeNull()
})

it.each(['typo', 'max', 'high\ninvalid'])('warns without changing the call for invalid effort %s', async value => {
  const result = await decide(spawn, { wt_reviewer_effort: value })
  expect(result.systemMessage).toContain('wt_reviewer_effort')
  expect(result.systemMessage).toContain('known variants:')
  expect(result.systemMessage).not.toMatch(/[\r\n]/)
  expect(result).not.toHaveProperty('hookSpecificOutput')
})

it('reads only the selected setting once', async () => {
  // @ts-expect-error Standalone plugin helpers have no declaration surface.
  const { agentEffortDecision } = await import('../../../../plugin/bin/lib/agent-effort.mjs')
  const calls: string[] = []
  agentEffortDecision(spawn, (key: string) => { calls.push(key); return 'high' })
  expect(calls).toEqual(['wt_reviewer_effort'])
})
