import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { ESLint } from 'eslint'
import { expect, it } from 'vitest'

const shimSource = new URL('../../../../plugin/bin/lib/host/adopted-script-shim.mjs', import.meta.url)
const { renderScriptShim } = await import(shimSource.href)
const installer = readFileSync(new URL('../../../../plugin/skills/adopt/scripts/install.mjs', import.meta.url), 'utf8')
const scripts = installer.match(/scripts: \{ kind: 'scripts'.*resolveItems:.*\n/)![0]
const names = [...scripts.matchAll(/file: '([^']+)'/g)].map((match) => match[1]!)
if (!names.length) throw new Error('installer scripts set must expose its launcher names')
const eslint = new ESLint({ cwd: fileURLToPath(new URL('../../../..', import.meta.url)), overrideConfigFile: true, allowInlineConfig: false,
  overrideConfig: { rules: { complexity: ['error', 10],
    'max-lines-per-function': ['error', { max: 40, skipBlankLines: true, skipComments: true }] } } })

it.each(names)('rendered %s meets owner limits', async (name) => {
  const results = await eslint.lintText(renderScriptShim(name), { filePath: 'launcher.mjs' })
  expect(results.flatMap((result) => result.messages)).toEqual([])
})
it('shim source meets owner limits', async () => {
  const source = readFileSync(shimSource, 'utf8')
  expect((await eslint.lintText(source, { filePath: 'source.mjs' })).flatMap((result) => result.messages)).toEqual([])
})
