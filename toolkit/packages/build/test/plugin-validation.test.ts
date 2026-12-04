import { expect, it } from 'vitest'
import { validationProblems } from '../../../test-support/plugin-validation.mjs'

const bin = 'bin: claude.ai refuses a plugin with files in its bin/ folder, though Claude Code loads it. To publish there, move the files to another folder and run them by path.'
const icon = '.claude-plugin/plugin.json icon: No icon (ICON_MISSING). Add an icon.'
const failed = '✘ Validation failed (--strict treats warnings as errors)'
const warnings = (items: string[], directory = '') => `⚠ Found ${items.length} ${directory}warning${items.length === 1 ? '' : 's'}:\n${items.map((item) => `  ❯ ${item}`).join('\n')}`
const captured = `${warnings([bin])}\n${warnings([icon], 'plugin directory ')}\nThese plugin directory checks do not change the result below.\n${failed}`

it('accepts only the pinned strict warning and the separate icon advisory', () => {
  expect(validationProblems(1, captured)).toEqual([])
  expect(validationProblems(0, `${warnings([icon], 'plugin directory ')}\n✔ Validation passed`)).toEqual([])
  expect(validationProblems(0, '✔ Validation passed')).toEqual([])
  expect(validationProblems(1, `\u001b[33m${captured}\u001b[0m`)).toEqual([])
})
it.each(['unknown compatibility warning', `${bin} Additional warning.`])('rejects an injected unknown warning: %s', (unknown) => {
  expect(validationProblems(1, captured.replace(warnings([bin]), warnings([bin, unknown])))).toContain(unknown)
})
it('rejects errors even beside the known warning', () => {
  expect(validationProblems(1, `${captured}\n✘ Found 1 error:\n  ❯ hooks: invalid module`)).toContain('hooks: invalid module')
  expect(validationProblems(1, captured.replace('plugin directory warning:', 'plugin directory error:'))).toContain(icon)
})
it('does not allow the advisory icon warning to explain a strict failure', () => {
  expect(validationProblems(1, `${warnings([icon], 'plugin directory ')}\n${failed}`)).not.toEqual([])
  expect(validationProblems(1, `${warnings([icon])}\n${failed}`)).toContain(icon)
})
it('rejects unknown directory diagnostics and unparsed warning counts', () => {
  expect(validationProblems(0, `${warnings(['hooks: new advisory'], 'plugin directory ')}\nValidation passed`)).toContain('hooks: new advisory')
  expect(validationProblems(1, captured.replace('Found 1 warning:', 'Found 2 warnings:'))).toContain('incomplete diagnostic section')
})
it.each([null, 2, 0])('rejects unexpected status %s for a strict failure', (status) => {
  expect(validationProblems(status, captured)).not.toEqual([])
})
it('rejects missing verdicts and diagnostics without a classified section', () => {
  expect(validationProblems(0, '')).not.toEqual([])
  expect(validationProblems(0, '❯ unknown\nValidation passed')).toContain('unclassified diagnostic: unknown')
})
