// wave-preparer-agent.test.ts — shape gate over plugin/agents/wave-preparer.md.
//
// The agent checks candidate cards before an orchestrator wave and must stay unable to change
// anything: its tools allow-list names read tools only. Its ten checks and its output contract
// are what the spawning session parses, so their headings and the machine block are pinned here.
// The behaviour itself is measured outside the suite (a model run per card set); this file only
// stops an edit from silently widening the tools or dropping a check.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const AGENT_PATH = join(REPO_ROOT, 'plugin/agents/wave-preparer.md')

const ALLOWED_TOOLS = [
  'Read',
  'Grep',
  'Glob',
  'mcp__planka__get_card',
  'mcp__planka__get_comments',
  'mcp__planka__find_cards',
  'mcp__planka__search_cards_semantic',
  'mcp__plugin_atrium_atrium__read_history',
  'mcp__plugin_atrium_atrium__search_history',
  'mcp__plugin_atrium_atrium__list_rooms',
]

function frontmatterOf(content: string): string {
  return content.slice(0, content.indexOf('\n---', 4))
}

function fieldOf(frontmatter: string, key: string): string | undefined {
  return frontmatter.match(new RegExp(`^${key}: (.*)$`, 'm'))?.[1]?.trim()
}

describe('plugin/agents/wave-preparer.md', () => {
  const content = readFileSync(AGENT_PATH, 'utf8')
  const frontmatter = frontmatterOf(content)

  it('pins name, model, effort and the lean start', () => {
    expect(fieldOf(frontmatter, 'name')).toBe('wave-preparer')
    expect(fieldOf(frontmatter, 'model')).toBe('sonnet')
    expect(fieldOf(frontmatter, 'effort')).toBe('medium')
    expect(fieldOf(frontmatter, 'omitClaudeMd')).toBe('true')
  })

  it('declares exactly the read-only tools allow-list', () => {
    const tools = (fieldOf(frontmatter, 'tools') ?? '').split(',').map((t) => t.trim())
    expect(tools).toEqual(ALLOWED_TOOLS)
  })

  it('declares no turn cap and no field outside the documented set', () => {
    const keys = [...frontmatter.matchAll(/^([A-Za-z]+):/gm)].map((m) => m[1])
    expect(keys).toEqual(['name', 'description', 'model', 'effort', 'omitClaudeMd', 'tools'])
  })

  it('keeps all ten checks and the three statuses', () => {
    for (let n = 1; n <= 10; n += 1) {
      expect(content).toMatch(new RegExp(`^### C${n} `, 'm'))
    }
    expect(content).toContain('`done` / `not done` / `impossible`')
  })

  it('keeps the verdicts, the unverified marker and the machine block', () => {
    expect(content).toContain('READY (unverified: C4, C8)')
    expect(content).toMatch(/"verdict":"READY\|FIX-FIRST\|DROP"/)
    expect(content).toMatch(/"launch":"eligible\|blocked\|unknown"/)
    expect(content).toContain('it never means close the card')
  })
})
