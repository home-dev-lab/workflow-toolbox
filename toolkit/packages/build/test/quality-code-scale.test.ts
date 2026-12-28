import { expect, it } from 'vitest'
// @ts-expect-error Node ESM quality module
import { judgeScale, reasonsAbove } from '../../../scripts/quality-code-scale.mjs'
// @ts-expect-error Node ESM quality module
import { createLinter, lintText } from '../../../scripts/quality-changed-lint.mjs'
// @ts-expect-error Node ESM quality module
import { scaleConfig } from '../../../scripts/quality-code-scale-lint.mjs'
import { resolve } from 'node:path'

const fn = (value: number, extra = {}) => ({ id: 'work', group: 'work', hash: 'body', scaleHash: 'body',
  start: { line: 2, column: 0 }, end: { line: 4, column: 1 }, value, reasons: {}, ...extra })
const shape = (functions: unknown[], findings: unknown[] = []) => ({ functions, findings })
const judge = (value: number, extra = {}, base: unknown[] = []) =>
  judgeScale('plugin/example.mjs', shape([fn(value, extra)]), shape(base))

it.each([0, 9])('silently passes cognitive complexity %s', value => {
  expect(judge(value)).toEqual({ refused: [], notices: [], accepted: 0 })
})
it.each([10, 15])('requests simplification at %s', value => {
  expect(judge(value).notices).toHaveLength(1)
  expect(judge(value).refused).toEqual([])
})
it.each([16, 20])('requires a meaningful adjacent reason at %s', value => {
  expect(judge(value).refused).toHaveLength(1)
  expect(judge(value, { reasons: { 'sonarjs/cognitive-complexity': '123 ! too short' } }).refused).toHaveLength(1)
  expect(judge(value, { reasons: { 'sonarjs/cognitive-complexity': 'Keeps the ordered protocol together' } }).accepted).toBe(1)
})
it('refuses 21 even with a reason', () => {
  expect(judge(21, { reasons: { 'sonarjs/cognitive-complexity': 'Keeps the ordered protocol together' } }).refused[0]).toContain('refused even with a written reason')
})
it('inherits non-increasing old complexity and matches moved or renamed bodies', () => {
  expect(judge(21, { hash: 'edited' }, [fn(22)]).refused).toEqual([])
  expect(judge(21, { id: 'renamed', group: 'renamed' }, [fn(21)]).refused).toEqual([])
  expect(judge(22, { hash: 'edited' }, [fn(21)]).refused).toHaveLength(1)
})
it('reads only contiguous reasons and reserves complexity syntax', () => {
  expect(reasonsAbove(['// complexity: Keeps the ordered protocol together', 'function work() {}'], 2))
    .toEqual({ 'sonarjs/cognitive-complexity': 'Keeps the ordered protocol together' })
  expect(reasonsAbove(['// complexity: Keeps the ordered protocol together', '', 'function work() {}'], 3)).toEqual({})
  expect(reasonsAbove(['// quality-accepted sonarjs/cognitive-complexity: Not the accepted syntax here', 'function work() {}'], 2)).toEqual({})
})
it('does not let untouched neighbours pay for new findings', () => {
  const finding = { rule: 'no-await-in-loop', line: 3, owner: 'new', message: 'await', reasons: {} }
  const result = judgeScale('code.mjs', shape([fn(0)], [finding]), shape([fn(0)], [{ ...finding, owner: 'old' }]))
  expect(result.refused).toHaveLength(1)
})
it('keeps unchanged neighbours silent while judging an edited sibling', () => {
  const old = fn(30)
  const changed = fn(17, { id: 'other', group: 'other', scaleHash: 'other' })
  const result = judgeScale('code.mjs', shape([old, changed]), shape([old]))
  expect(result.refused).toHaveLength(1)
  expect(result.refused[0]).toContain('other')
})
it('consumes move allowances once instead of exempting copies', () => {
  const result = judgeScale('code.mjs', shape([fn(21), fn(21, { id: 'copy', group: 'copy' })]), shape([fn(21)]))
  expect(result.refused).toHaveLength(1)
})
it('refuses line growth above 40 even with an adjacent explanation', () => {
  const finding = { rule: 'max-lines-per-function', value: 42, owner: 'work', line: 2, message: '42 lines', reasons: {} }
  expect(judgeScale('code.mjs', shape([fn(0)], [finding]), shape([fn(0)], [{ ...finding, value: 41 }])).refused).toHaveLength(1)
  const explained = { ...finding, value: 41, reasons: { 'max-lines-per-function': 'Keeps the ordered protocol together' } }
  const result = judgeScale('code.mjs', shape([fn(0)], [explained]), shape([]))
  expect(result.accepted).toBe(0)
  expect(result.refused).toHaveLength(1)
  expect(result.refused[0]).not.toContain('quality-accepted')
  expect(result.refused[0]).not.toContain('or write')
  for (const value of [41, 42]) {
    expect(judgeScale('code.mjs', shape([fn(0)], [explained]), shape([fn(0)], [{ ...finding, value }])).refused).toEqual([])
  }
})
it('measures the real parser, recommended rules, loop-await and line ceiling in memory', async () => {
  const root = resolve(import.meta.dirname, '../../../..')
  const eslint = createLinter(root, await scaleConfig('enforce'))
  const text = `async function work(xs) {\nfor (const x of xs) { await use(x) }\n${'use(xs)\n'.repeat(39)}}`
  const result = await lintText(eslint, root, 'plugin/new-folder/example.mjs', text, 'enforce')
  const rules = result.scale.findings.map((finding: { rule: string }) => finding.rule)
  expect(rules).toContain('no-await-in-loop')
  expect(rules).toContain('max-lines-per-function')
  expect(rules).not.toContain('sonarjs/no-os-command-from-path')
  expect(rules).not.toContain('sonarjs/no-incomplete-assertions')
})
