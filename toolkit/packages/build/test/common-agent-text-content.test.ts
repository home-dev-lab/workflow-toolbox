// Source-text locks on purpose: the two definitions are the delivered product. One common text serves every
// project, so what a project adds lives in its own file, and what makes a restart or a wait work stays here.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const read = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../../plugin/agent-templates/${name}.md`, import.meta.url)), 'utf8')
const skill = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../../plugin/skills/pilot-wave/${name}`, import.meta.url)), 'utf8')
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
})

describe('how an agent resumes, waits and is refused', () => {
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
})

describe('who waits, and when work counts as hung', () => {
  it.each(TEXTS)('%s calls a lane hung, never a silent pilot', (_name, text) => {
    expect(text).toContain('whose worktree and gate log have both stood still for 30 minutes is hung')
    expect(text).toContain('A lane still queued, or inside its declared wait, is not hung.')
    expect(text).not.toMatch(/lane or pilot of your wave that is alive/)
  })

  it('the orchestrator asks a silent pilot, and keeps a single waiter', () => {
    const text = TEXTS[1]![1]
    expect(text).toContain('A silent pilot is never stopped for its silence: send it one question')
    expect(text).toContain('Keep ONE waiter: arm the next one only when the previous one has ended.')
    expect(text).not.toContain('Re-arm after each wake')
  })

  it('one owner per awaited result, in the skill too', () => {
    const text = flat(skill('SKILL.md'))
    expect(text).toContain('One owner per awaited result: whoever started the work waits for it.')
    expect(text).not.toMatch(/YOUR main session owns the wake-ups|please wake me at settle/)
  })

  it.each([
    ...TEXTS,
    ['SKILL.md', flat(skill('SKILL.md'))],
    ['resolve-the-environment-brief.md', flat(skill('references/resolve-the-environment-brief.md'))],
  ] as const)('%s gives every round its own report name', (_name, text) => {
    expect(text).toContain('`<cardId>-r2-report.md`')
  })
})

describe('what the spawn brief and the intake carry', () => {
  it('a pilot reads the project facts before its first tracker call', () => {
    const text = TEXTS[0]![1]
    const at = (part: string): number => {
      expect(text.split(part), part).toHaveLength(2)
      return text.indexOf(part)
    }
    const order = ["**Read this project's facts file", 'The TASK TRACKER follows the same abstraction', 'verify via a FRESH tracker read', 'move it to In Progress'].map(at)
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  it('the spawn checklist exists once and carries the facts file', () => {
    expect(skill('SKILL.md')).toContain('`PROJECT_FACTS: <absolute path>`')
    expect(skill('references/compose-the-spawn-prompt.md')).not.toContain('The spawn prompt must carry:')
  })

  it.each(TEXTS)('%s states no model default that the resolver could contradict', (_name, text) => {
    expect(text).not.toMatch(/\(default `(?:sonnet|opus)`\)|defaults each key to/)
  })
})
