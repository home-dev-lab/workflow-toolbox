// orchestrator-pace-pilot-count-content.test.ts — content lock for the orchestrator's pace rule:
// the quota pace verdict moves the number of pilots an orchestrator runs, around the base cap
// its spawn prompt gives. Each verdict word maps to exactly one count action, and an unknown
// verdict never adds a pilot.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const raw = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8')
const read = (rel: string): string => raw(rel).replace(/\s+/g, ' ')

const TEMPLATE = 'plugin/agent-templates/pilot-orchestrator.md'
const LAUNCH_COPY = 'plugin/launch-agents/agents/pilot-orchestrator.md'
const COMPOSE = 'plugin/skills/pilot-wave/references/compose-the-spawn-prompt.md'

function tableRow(text: string, verdict: string): string {
  const row = text.split('\n').find((line) => line.trim().startsWith(`| ${verdict}`))
  return row ?? ''
}

describe('orchestrator pilot count follows the quota pace', () => {
  const text = raw(TEMPLATE)

  it('maps each verdict word to one count action', () => {
    expect(tableRow(text, 'slow down')).toMatch(/no new pilot/)
    expect(tableRow(text, 'hold')).toMatch(/at most the base cap/)
    expect(tableRow(text, 'take more work')).toMatch(/at most one pilot above the base cap/)
  })

  it('never lets an unknown verdict add a pilot', () => {
    const row = tableRow(text, 'unknown')
    expect(row).toMatch(/stale/)
    expect(row).toMatch(/as hold/)
    expect(row).toMatch(/never adds a pilot/)
    expect(row).not.toMatch(/above the base cap/)
  })

  it('keeps acceleration inside the closed card list and the heavy-job queue limit', () => {
    const flat = read(TEMPLATE)
    expect(flat).toMatch(/inside your closed card list/)
    expect(flat).toMatch(/queue limit for heavy jobs/)
    expect(flat).toMatch(/never retry under another agent type/)
    expect(flat).toMatch(/Journal the line you read and the count decision/)
  })

  it('names the PILOT-CAP base-cap line in the definition and in the spawn composer', () => {
    expect(read(TEMPLATE)).toContain('`PILOT-CAP: <n>`')
    expect(read(COMPOSE)).toContain('`PILOT-CAP: <n>`')
  })

  it('ships the launch copy identical to the adopted template', () => {
    expect(raw(LAUNCH_COPY)).toBe(text)
  })
})
