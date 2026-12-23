import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { composeRules, loadRules } from '../../../../plugin/bin/lib/rules-manifest.mjs'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { independentBrief } from '../../../../plugin/bin/lib/lifecycle-brief.mjs'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { PLAN_SHAPE_DESCRIPTION, planShapeProblem } from '../../../../plugin/bin/lib/lifecycle-plan-shape.mjs'

const plugin = new URL('../../../../plugin/', import.meta.url)
const read = (file: string) => readFileSync(new URL(file, plugin), 'utf8')
const heading = '# Existing tools before designing'
const rule = () => read('rules/wt-existing-tools-first.md')
const brief = (phase: string) => independentBrief({ phase, context: '', artifacts: [], reportPath: 'report.md' })
const directives = [
  'Before designing', 'open-source or operating-system tools', 'own documentation',
  'Tell the user before', 'what each covers', 'left to build', 'recommendation',
  'none found', 'Use or extend', 'fixed project constraint', '## Existing tools',
  'what was searched', 'decision for each tool', 'one table', 'maintenance',
  'cost', "without the user's approval", 'measured health', 'never from memory',
  'archived', 'licence', 'last release', 'releases in 12 months', 'commits in 180 days',
  'open issues', 'opened and closed in 90 days', 'better-maintained alternative',
  'adopt now / trial / reject', 'when to integrate', 'earliest-paying',
  'inspiration, fork, or nothing', 'fork, try and adapt', 'MIT, Apache-2.0, BSD',
  'dependency manifest', 'own session or owner', 'configuration and lessons',
]

describe('existing tools rule delivery', () => {
  it.each([['pilot', 'phase:plan'], ['critic', 'lane:critic'], ['tdd', 'lane:tdd']])('reaches %s at %s', (recipient, trigger) => {
    const rules = loadRules({ shippedRoot: fileURLToPath(plugin) })
    const prompt = composeRules(rules, { recipient, trigger })
    expect(prompt).toContain(heading)
    expect(prompt).toContain(rule().trim())
  })

  it('keeps the rule out of the review prompt', () => {
    const rules = loadRules({ shippedRoot: fileURLToPath(plugin) })
    expect(composeRules(rules, { recipient: 'review', trigger: 'lane:review' })).not.toContain(heading)
  })

  it('leaves a missing section non-blocking and blocks only an unsearched new mechanism or a false statement', () => {
    const line = brief('critic').split('\n').find((text: string) => text.startsWith('- `## Existing tools`'))
    for (const phrase of ['what was searched', 'decision for each tool', 'none found', 'N/A: <reason>', 'A missing section alone is `[non-blocking]`',
      '`[blocking][unverifiable]` only when the plan designs a new mechanism and shows no search, or states something false', '[anchor: none]']) {
      expect(line).toContain(phrase)
    }
    expect(line).not.toContain('[missing]')
  })

  it('lets a reader who cannot address the user report elsewhere and go on', () => {
    const text = rule().replace(/\s+/g, ' ')
    expect(text).toContain('Whoever cannot address the user tells the session that spawned it, or records it at the top of the plan, and goes on without waiting.')
  })

  it.each(['review', 'refutation'])('keeps the plan checklist out of %s briefs', (phase) => {
    expect(brief(phase)).not.toContain('- `## Existing tools`')
  })
})

describe('existing tools directive contract', () => {
  it.each(directives)('preserves directive %s', (phrase) => {
    expect(rule()).toContain(phrase)
  })

  it('documents the section in both plan templates and its adoption pair', () => {
    expect(PLAN_SHAPE_DESCRIPTION).toContain('## Existing tools')
    expect(read('rules/wt-step-back-architectural.md')).toContain('## Existing tools')
    expect(read('rules/wt-step-back-architectural.md')).toContain('wt-existing-tools-first.md')
    expect(read('autonomy/PILOT-RUNNER.md')).toContain('checked by the critic, not by the mechanical shape gate')
    expect(JSON.parse(read('skills/adopt/scripts/rule-pairs.json'))).toContainEqual({
      user: 'existing-tools-before-designing.md', shipped: 'wt-existing-tools-first.md', partial: false,
    })
  })

  it('keeps the rule project-agnostic and machine-free', () => {
    expect(rule()).not.toMatch(/(?:\/home\/|\/Users\/|\/tmp\/|[A-Z]:\\|\d{18,}|\b(?:card|message|chat)[ -]?(?:id|#)\s*\d+)/i)
    expect(rule()).not.toMatch(/\b(?:private project|private tool|tracker|chat room|message reference)\b/i)
    expect(rule()).not.toMatch(/\b[A-Z][a-z]+ [A-Z][a-z]+\b|[\w.+-]+@[\w.-]+\.[a-z]{2,}|https?:\/\//)
  })

  it('accepts a plan without Existing tools mechanically', () => {
    const plan = [
      '## ADR', 'Decision: reuse', 'Rejected: rebuild', '## Tasks', '- T1 contract. DoD: test green',
      '## Quality coverage', 'Changed artefacts: docs', 'Seams: none: prose only',
      '## Gates', '- focused test', '## State and recovery', 'N/A: no state touched',
      '## Card terms: reading chosen', '- none: every term has one reading',
      '## Acceptance', '- Contract holds.', 'Proof: existing-tools-rule.test.ts',
    ].join('\n')
    expect(plan).not.toContain('## Existing tools')
    expect(planShapeProblem(plan, true)).toBeNull()
  })
})
