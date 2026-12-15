import { Linter } from 'eslint'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { noHardcodedModels } from '../../eslint-rules/no-hardcoded-models.mjs'

function lint(source: string, filename = 'plugin/bin/choice.mjs') {
  return new Linter({ cwd: resolve(import.meta.dirname, '../../..') }).verify(source, [{
    files: ['**/*.mjs'],
    plugins: { models: { rules: { configured: noHardcodedModels } } },
    rules: { 'models/configured': 'error' },
  }], { filename })
}

it.each([
  "const model = 'gpt-6-astra'",
  "const model = 'openai/gpt-6-luna'",
  "const model = 'relay/gpt-6.3-astra'",
  "const model = 'anthropic/claude-opus-5'",
  "const model = `claude-sonnet-5`",
  "const help = `model: openai/gpt-6.1-sol ${name}`",
  "const model = 'openai/gpt-5.4'",
])('rejects a hard-coded identifier: %s', source => {
  expect(lint(source)).toEqual([expect.objectContaining({ ruleId: 'models/configured', severity: 2 })])
})

it.each(['choice.test.mjs', 'test-support/choice.mjs', 'fixtures/choice.mjs'])('permits model data in %s', file => {
  expect(lint("const model = 'gpt-6-astra'", file)).toEqual([])
})

it('exempts exactly the canonical defaults module', () => {
  const filename = resolve(import.meta.dirname, '../../../plugin/bin/lib/executor-defaults.mjs')
  expect(lint("const model = 'gpt-6-astra'", filename)).toEqual([])
  expect(lint("const model = 'gpt-6-astra'", 'elsewhere/executor-defaults.mjs')).toHaveLength(1)
})

it('permits measurement comments, harness aliases and dynamic user choices', () => {
  expect(lint("// measured gpt-5.4\nconst model = resolveOption('observer_model'); const alias = 'opus'")).toEqual([])
})

it.each([
  "const model = 'openai/gpt-' + '6-luna'",
  'const model = `openai/gpt-${6}-luna`',
  '/gpt-5\\.6-sol/i',
])('rejects statically assembled identifiers and model patterns: %s', source => {
  expect(lint(source).some(message => message.ruleId === 'models/configured')).toBe(true)
})

it.each(['docs/gpt-6-migration.md', 'gpt-6-migration.md', 'fixtures/gpt-5.4.json'])(
  'permits a non-model documentation or fixture path: %s', path => {
    expect(lint(`const path = ${JSON.stringify(path)}`)).toEqual([])
  },
)

it.each([
  "const n = 6; const model = 'openai/gpt-' + n + '-luna'",
  'const family = "opus"; const version = 5; const model = `claude-${family}-${version}`',
  "const model = 'claude-fable-next'",
  '/claude-opus-[0-9]+/',
])('rejects model-id shapes assembled from constant bindings: %s', source => {
  expect(lint(source).some(message => message.ruleId === 'models/configured')).toBe(true)
})

it('permits historical prose without treating it as a model selection', () => {
  expect(lint("const history = 'The deprecated model was gpt-5.4'")).toEqual([])
  expect(lint("const history = 'The deprecated model was claude-opus-5'")).toEqual([])
})
