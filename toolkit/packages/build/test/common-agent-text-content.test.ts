// Source-text locks on purpose: the two definitions are the delivered product. One common text serves every
// project, so what a project adds lives in its own file, and what makes a restart or a wait work stays here.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const read = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../../plugin/agent-templates/${name}.md`, import.meta.url)), 'utf8')
const flat = (text: string): string => text.replace(/\s+/g, ' ')
const TEXTS = ['pilot', 'pilot-orchestrator'].map((name) => [name, flat(read(name))] as const)

describe('one common text for every project', () => {
  it.each(TEXTS)('%s takes the project facts from the brief, then from the project file', (_name, text) => {
    expect(text).toContain('Its path is the `PROJECT_FACTS` line of your spawn brief')
    expect(text).toContain('a path named there that you cannot read is reported')
    expect(text).toContain('look for `.claude/pilot-project.md` in the directory you started in')
    expect(text).toContain('it never widens an authorization')
  })

  it.each(TEXTS)('%s stays silent when a project has no such file', (_name, text) => {
    expect(text).toContain('Finding none, or reading `PROJECT_FACTS: none`, is normal: say nothing about it.')
  })

  it('the orchestrator passes the path to every pilot', () => {
    expect(TEXTS[1]![1]).toContain('Put `PROJECT_FACTS: <absolute path of that file>` in every pilot brief')
  })

  it.each(TEXTS)('%s follows a restart message and hands the paragraph on', (_name, text) => {
    expect(text).toContain('whoever started you sends you a message that begins with "The session was restarted". That message is part of this mission')
    expect(text).toContain('Put this paragraph, word for word, in the brief of every agent you start.')
  })

  it.each(TEXTS)('%s wakes itself from a bounded wait and names it once', (_name, text) => {
    expect(text).toContain('`run_in_background: true`, `timeout: 3600000`')
    expect(text).toMatch(/once, for information, what you wait on and which file you watch/)
  })

  it.each(TEXTS)('%s reports a refusal instead of routing around it', (_name, text) => {
    expect(text).toContain('**A guard that refuses is reported, never routed around**')
  })

  it.each(TEXTS)('%s adds one memory file per lesson and edits no other entry', (_name, text) => {
    expect(text).toMatch(/one new file per lesson, plus one line appended to its index[;,] never edit another entry/)
  })

  it.each(TEXTS)('%s forbids only a Bash pattern in disallowedTools', (_name, text) => {
    expect(text).toContain('NEVER A `Bash(...)` PATTERN IN `disallowedTools`')
    expect(text).not.toContain('NO `disallowedTools` HERE')
  })

  it.each(TEXTS)('%s states no model default that the resolver could contradict', (_name, text) => {
    expect(text).not.toMatch(/\(default `(?:sonnet|opus)`\)|defaults each key to/)
  })
})
