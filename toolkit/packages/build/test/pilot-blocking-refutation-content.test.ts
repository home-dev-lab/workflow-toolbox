import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const COPIES = ['plugin/agent-templates', 'plugin/launch-agents/agents']

describe.each(COPIES)('%s pilot blocking-finding challenge', (directory) => {
  const pilot = readFileSync(join(ROOT, directory, 'pilot.md'), 'utf8')
  const step = pilot.split('6. **Gates ↔ review**')[1]?.split('7. **Report**')[0] ?? ''
  const text = step.replace(/\s+/g, ' ')

  it('challenges blocking findings before sending surviving findings to the implementer', () => {
    expect(text).toContain('**Blocking-finding challenge**')
    expect(text).toContain('After a review reports blocking findings, use one fresh independent read-only reader at a tier no lower than the reviewer’s')
    expect(text).toContain('give it the diff and finding statements, without the reviewer’s reasoning or your opinion')
    expect(text).toContain('try to disprove every blocking finding against the code')
    expect(text).toContain('Only standing findings reach the same implementer in the findings file for red-first fixes')
  })

  it('requires evidence to reject a finding and preserves unanswered or unclear findings', () => {
    expect(text).toContain('Each answer is `stands` or `disproved`, the latter citing file and line')
    expect(text).toContain('Missing or unclear answers count as standing')
    expect(text).toContain('Keep each disproved finding’s disposition as `rejected with evidence` and its citation')
    expect(text).toContain('When reader and reviewer disagree about the same code line, you arbitrate and record why')
  })

  it('excludes clear reviews, test-or-text-only fix rounds and already-targeted small follow-ups', () => {
    expect(text).toContain('Skip this reader when the review has no blocking findings, when every finding in the fix round concerns tests or text, or when a small follow-up fix already has one targeted reader')
  })

  it('counts blocking, disproved and standing findings in the final report', () => {
    expect(text).toContain('In the final report, count blocking findings, disproved findings and standing findings')
  })

  it('names the challenge in the paired watchdog review duty', () => {
    const watchdog = readFileSync(join(ROOT, directory, 'pilot-watchdog.md'), 'utf8')
    expect(watchdog).toContain('step 6 blocking-finding challenge')
  })
})
