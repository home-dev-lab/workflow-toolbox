import { expect, it } from 'vitest'
import { join } from 'node:path'
// @ts-expect-error Node ESM quality module
import { lintText } from '../../../scripts/quality-changed-lint.mjs'
// @ts-expect-error Node ESM quality module
import { git as stageGit } from '../../../scripts/quality-changed-git.mjs'
import { resolve } from 'node:path'
import { Linter } from 'eslint'
import tseslint from 'typescript-eslint'
import { moduleSandbox } from './helpers/module-sandbox.js'
import { pathModels } from './helpers/windows-path-model.js'
import { readFileSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
// @ts-expect-error Node ESM quality module
import { functionEvidence } from '../../../scripts/quality-changed-functions.mjs'
// @ts-expect-error Node ESM quality module
import { measure, regressions } from '../../../scripts/quality-changed-measure.mjs'

const oversized = (name = 'long', statements = 39) => `function ${name}() {\n${'console.log(1)\n'.repeat(statements)}}\n`
const violation = (count: number) => `export function legacy(x) {\n${'if (x) x++;\n'.repeat(count)}return x\n}\n`
const callback = (statements: number) => `items.forEach(() => {\n${'console.log(1)\n'.repeat(statements)}})\n`
const linter = new Linter()
// The sandbox invokes the exported CLI explicitly; its native entry activation is covered in integration.
// Sandboxed modules are committed sources of this checkout, resolved from this file; any other path is refused unread.
const checkoutRoot = new URL('../../../../', import.meta.url)
function committedSource(file: string) {
  const inside = relative(fileURLToPath(checkoutRoot), file)
  const url = new URL(inside.split(sep).join('/'), checkoutRoot)
  if (!inside || inside.startsWith('..') || isAbsolute(inside) || fileURLToPath(url) !== file) throw new Error(`not a committed source of this checkout: ${file}`)
  return readFileSync(url, 'utf8')
}
const policySource = (file: string) => committedSource(file).replace(/^if \(process\.argv\[1\].*$/m, '')
function evidence(text: string) {
  const messages = linter.verify(text, [{ languageOptions: { parser: tseslint.parser, parserOptions: { tsconfigRootDir: resolve(import.meta.dirname, '../../../..') } },
    plugins: { owner: { rules: { function: functionEvidence } }, '@typescript-eslint': tseslint.plugin },
    rules: { 'owner/function': 'warn', complexity: ['error', 10],
      'max-lines-per-function': ['error', { max: 40, skipBlankLines: true, skipComments: true, IIFEs: true }],
      '@typescript-eslint/no-explicit-any': 'error' } }])
  return measure([{ messages }], 'plugin/old.mjs', text)
}
function compare(before: string, after: string) {
  const old = evidence(before), current = evidence(after)
  expect([...old.fatal, ...current.fatal]).toEqual([])
  return regressions('plugin/old.mjs', current.rules, old.rules, current.functions, old.functions) as string[]
}

it.each([['unchanged', 11, 0], ['shrinking', 10, 1], ['growing', 12, 1]] as const)('legacy %s violation', (_name, count, status) => {
  expect(Number(compare(violation(11), violation(count) + '\nexport const addition = 1\n').length > 0)).toBe(status)
})

it('same-condition blocks retain distinct positional ancestry', () => {
  const body = oversized().replace('function long', 'function work')
  expect(compare(`if (ready) {\n${body}}\nif (ready) {\nfunction work() {}\n}\n`, `if (ready) {}\nif (ready) {\n${body}}\n`).length).toBeGreaterThan(0)
})
it('try and finally blocks cannot exchange unchanged function debt', () => {
  const body = oversized().replace('export function long', 'function work')
  expect(compare(`try {\n${body}} finally {\nfunction work() {}\n}\n`, `try {} finally {\n${body}}\n`).length).toBeGreaterThan(0)
})
it.each(['catch', 'else-if', 'static'])('nested structural block paths separate %s scopes', kind => {
  const body = oversized().replace('function long', 'function work')
  const wrap = (first: string, second: string) => kind === 'catch'
    ? `try {} catch (error) {\n${first}}\ntry {} catch (error) {\n${second}}\n`
    : kind === 'static' ? `class Example { static {\n${first}} static {\n${second}} }\n`
      : `if (ready) {} else if (ready) {\n${first}} else if (ready) {\n${second}}\n`
  expect(compare(wrap(body, 'function work() {}\n'), wrap('', body)).length).toBeGreaterThan(0)
})
it.each(['async ', '*', 'class async ', 'class *'])('method modifier %s changes an oversized function', modifier => {
  const body = `run() {\n${'console.log(1)\n'.repeat(39)}}`
  const prefix = modifier.startsWith('class ') ? 'export class Example' : 'export const object ='
  expect(compare(`${prefix} { ${body} }\n`, `${prefix} { ${modifier.replace('class ', '')}${body} }\n`).length).toBeGreaterThan(0)
})
it.each([39, 43])('explains the forfeited allowance of an edited 41-line function (base statements=%s)', statements => {
  expect(compare(oversized('long', statements), oversized().replace('console.log(1)', 'console.log(2)'))[0])
    .toContain(`values=[41] base=[] (edited over-limit function: allowance forfeited; base values [${statements + 2}]; bring it to the limit)`)
})

const policyPairs: [string, string, string, boolean][] = [
  ['body growth past 40', oversized('long', 38), oversized(), false],
  ['unchanged legacy plus compliant addition', oversized(), oversized() + 'export const added = 1\n', true],
  ['shrinking edited legacy', oversized('long', 41), oversized().replace('long()', 'long(value = 1)'), false],
  ['async kind', oversized(), oversized().replace('function long()', 'async function long()'), false],
  ['generator kind', oversized(), oversized().replace('function long()', 'function* long()'), false],
  ['edited signature any', 'function legacy(value: any) { return value }\n', 'function legacy(value: any) { return String(value) }\n', false],
  ['formatted binding', oversized('inner').replace('function inner()', 'exports.legacy = function inner()'), oversized('inner').replace('function inner()', 'exports . legacy = function inner()'), true],
  ['formatted typed arrow', `const legacy: (value: any) => any = (value) => {\n${'console.log(1)\n'.repeat(39)}}\n`, `const legacy: (value: any) => any = ( value ) => {\n${'console.log(1)\n'.repeat(39)}}\n`, true],
  ['shrinking IIFE', `(function () {\n${'console.log(1)\n'.repeat(41)}})()\n`, `(function () {\n${'console.log(1)\n'.repeat(39)}})()\n`, false],
  ['renamed function', oversized(), oversized('renamed'), false],
  ['moved function', oversized() + 'function sibling() {}\n', 'function sibling() {}\n' + oversized(), false],
  ['insertion before unchanged function', oversized(), 'function sibling() {}\n' + oversized(), true],
  ['exchanged callback debt', callback(39) + callback(1), callback(2) + callback(39), false],
  ['inserted compliant callback', callback(39), callback(1) + callback(39), true],
  ['inserted violating callback', callback(39), callback(40) + callback(39), false],
  ['renamed named-function binding', oversized('inner').replace('function inner()', 'const before = function inner()'), oversized('inner').replace('function inner()', 'const after = function inner()'), false],
  ['renamed namespace', `namespace Before {\n${oversized()}}\n`, `namespace After {\n${oversized()}}\n`, false],
  ['moved enclosing scope', `function before() {\n${oversized()}}\n${oversized('after', 41)}`, `function before() {}\nfunction after() {\n${oversized()}}\n`, false],
  ['sibling signature any', 'if (first) { function work(value: any) { return value } }\nif (second) { function work(value: string) { return value } }\n', 'if (second) { function work(value: any) { return value } }\n', false],
]
it.each(policyPairs)('in-memory allowance policy: %s', (_name, before, after, allowed) => {
  expect(compare(before, after).length === 0).toBe(allowed)
})
it.each(['assignment', 'property', 'object'])('rejects a renamed %s binding of a named function expression', mode => {
  const expression = (name: string) => mode === 'assignment'
    ? oversized('inner').replace('function inner()', `exports.${name} = function inner()`)
    : mode === 'property' ? oversized('inner').replace('function inner()', `const object = { ${name}: function inner()`) + '}\n'
      : oversized('inner').replace('function inner()', `const ${name} = { method: function inner()`) + '}\n'
  expect(compare(expression('before'), expression('after')).length).toBeGreaterThan(0)
})
it.each(['class', 'object'])('a renamed %s scope cannot lend debt to an unchanged method header', mode => {
  const method = `method() {\n${'console.log(1)\n'.repeat(39)}}\n`
  const text = (name: string) => mode === 'class' ? `class ${name} {\n${method}}\n` : `const ${name} = {\n${method}}\n`
  expect(compare(text('Before'), text('After')).length).toBeGreaterThan(0)
})
// The linted root is a git top level: absolute on its host, so on Windows it carries a drive (`resolve('/fixture')`).
async function caseVariantSuffix(lint: typeof lintText, root: string, join: (...parts: string[]) => string) {
  const text = oversized(), measured = evidence(text), paths: string[] = []
  const eslint = { calculateConfigForFile: async (file: string) => { paths.push(file); return { rules: {
    complexity: [2, 10], 'max-lines-per-function': [2, { max: 40, skipBlankLines: true, skipComments: true, IIFEs: true }], '@typescript-eslint/no-explicit-any': [2] } } },
  lintText: async (_text: string, { filePath }: { filePath: string }) => [{ filePath, messages: [] }] }
  await lint(eslint, root, 'old.MJS', text)
  expect(paths).toEqual([join(root, 'old.mjs')])
  expect(regressions('old.MJS', measured.rules, measured.rules, measured.functions, measured.functions)).toEqual([])
}
it('keeps unchanged allowance after normalizing a case-variant suffix', async () => {
  await caseVariantSuffix(lintText, resolve('/fixture'), join)
})
it.each(pathModels)('keeps unchanged allowance after normalizing a case-variant suffix on $name', async (model) => {
  const lintModule = resolve(import.meta.dirname, '../../../scripts/quality-changed-lint.mjs')
  const hosted = moduleSandbox({ 'node:path': model.path, eslint: {}, 'typescript-eslint': {} }, {}).load(lintModule)
  await caseVariantSuffix(hosted.lintText as typeof lintText, model.path.resolve('/fixture'), model.path.join)
})

function virtualCli(argv: string[] = [], env: Record<string, string> = {}, failGit = false) {
  const output: string[] = [], errors: string[] = [], calls: string[][] = []
  const execute = (_command: string, args: string[]) => {
    calls.push(args)
    if (failGit) throw Error('not a repository\nfixture detail')
    if (args.includes('--show-toplevel')) return '/fixture'
    if (args.includes('--show-current')) return 'other'
    if (args.includes('develop^{commit}')) throw Error('missing develop')
    return 'a'.repeat(40)
  }
  const quality = resolve(import.meta.dirname, '../../../scripts/quality-changed.mjs')
  const gitApi = moduleSandbox({ 'node:child_process': { execFileSync: execute } }, { process: { env } })
    .load(resolve(import.meta.dirname, '../../../scripts/quality-changed-git.mjs'))
  const sandbox = moduleSandbox({ 'node:child_process': { execFileSync: execute },
    './quality-changed-git.mjs': { ...gitApi, changedFiles: () => [], isCodeSubject: () => true },
    './quality-changed-scope.mjs': { selectChangedScope: async () => ({ selected: [], skipped: [] }) },
    './quality-changed-lint.mjs': { createLinter: () => ({}) } },
  { process: { env, argv: [] }, console: { log: (text: string) => output.push(text), error: (text: string) => errors.push(text) } }, policySource)
  const run = sandbox.load(quality).runCli as (argv: string[]) => Promise<number>
  return { result: run(argv), output, errors, calls }
}
it('fails closed without a base', async () => {
  const f = virtualCli()
  expect(await f.result).toBe(2); expect(f.errors.join('\n')).toContain('--base <ref>')
})

it('an environment skip cannot approve a violating lint result', async () => {
  const output: string[] = []
  const sandbox = moduleSandbox({
    './quality-changed-git.mjs': { git: () => '/fixture', resolveBase: () => 'base',
      changedFiles: () => [{ path: 'plugin/new.mjs', added: true }], isCodeSubject: () => true, readSubject: () => oversized() },
    './quality-changed-scope.mjs': { selectChangedScope: async (_root: string, files: unknown[]) => ({ selected: files, skipped: [] }) },
    './quality-changed-lint.mjs': { createLinter: () => ({}), lintText: async (_lint: unknown, _root: string, _file: string, text: string) => evidence(text) },
  }, { process: { env: { WT_QUALITY_CHANGED: 'skip' }, argv: [] }, console: { log: (line: string) => output.push(line), error: (line: string) => output.push(line) } }, policySource)
  const run = sandbox.load(resolve(import.meta.dirname, '../../../scripts/quality-changed.mjs')).runCli as (args: string[]) => Promise<number>
  expect(await run([])).toBe(1)
  expect(output.join('\n')).toContain('max-lines-per-function')
})

const exclusions = moduleSandbox({ './scripts/git-ignored-inputs.mjs': { eslintGitIgnores: () => [] } }, { process: { env: {} } })
  .load(resolve(import.meta.dirname, '../../../eslint.config.mjs')).LINT_SCOPE_EXCLUSIONS as { glob: string; reason: string }[]
async function selected(file: string) {
  const sandbox = moduleSandbox({ '../eslint.config.mjs': { LINT_SCOPE_EXCLUSIONS: exclusions },
    eslint: { ESLint: class { async isPathIgnored() { return false } } } }, { process: { env: {} } },
  file => committedSource(file).replace('const require =', 'const scopeRequire =').replace("require.resolve('eslint')", "scopeRequire.resolve('eslint')"))
  const select = sandbox.load(resolve(import.meta.dirname, '../../../scripts/quality-changed-scope.mjs')).selectChangedScope as
    (root: string, files: { path: string }[]) => Promise<{ selected: { path: string }[]; skipped: { path: string; reason: string }[] }>
  return select('/fixture', [{ path: file }])
}
it('reserved directory names do not exempt helpers', async () => {
  expect(await selected('plugin/bin/lib/vendor/helper.mjs')).toEqual({ selected: [{ path: 'plugin/bin/lib/vendor/helper.mjs' }], skipped: [] })
})
it('only the exact vendored artifact is exempt', async () => {
  expect((await selected('plugin/bin/lib/vendor/yaml.mjs')).skipped).toEqual([{ path: 'plugin/bin/lib/vendor/yaml.mjs', reason: exclusions.find(entry => entry.glob === 'plugin/bin/lib/vendor/yaml.mjs')!.reason }])
})
it.each(['pr-review', 'coverage-audit'])('visibly skips changed generated workflow %s', async name => {
  const file = `toolkit/workflows/${name}.js`
  expect(await selected(file)).toEqual({ selected: [], skipped: [{ path: file, reason: exclusions[0]!.reason }] })
})
it.each(['toolkit/packages/smoke/wt-smoke.js', 'toolkit/packages/smoke/wt-calib.js', 'toolkit/packages/build/test/golden/wt-fixture-hello.js', 'plugin/packs/example/probe/nested/fixture.mjs', 'plugin/bin/lib/vendor/yaml.mjs'])('reports the declared exclusion reason for %s', async file => {
  const result = await selected(file)
  expect(result.selected).toEqual([])
  expect(result.skipped).toEqual([{ path: file, reason: expect.any(String) }])
  expect(result.skipped[0]!.reason).not.toBe('Ignored by repository ESLint configuration.')
})
it('extensionless non-Node data is not parsed as code', () => {
  const sandbox = moduleSandbox({ 'node:fs': { lstatSync: () => ({ isSymbolicLink: () => false, isFile: () => true }),
    readFileSync: () => 'node_modules/\nthis is not javascript\n' } }, { process: { env: {} } })
  const isCode = sandbox.load(resolve(import.meta.dirname, '../../../scripts/quality-changed-git.mjs')).isCodeSubject as
    (root: string, ref: undefined, file: string) => boolean
  expect(isCode('/fixture', undefined, '.gitignore')).toBe(false)
})
it('fails closed outside Git with one actionable line', async () => {
  const f = virtualCli([], {}, true)
  expect(await f.result).toBe(2); expect(f.errors).toHaveLength(1)
  expect(f.errors[0]).toContain('--base <ref>'); expect(f.errors[0]).not.toContain('\n')
})
it('supports explicit and environment bases', async () => {
  for (const [argv, env] of [[['--base', 'HEAD'], {}], [[], { WT_QUALITY_BASE: 'HEAD' }]] as const) {
    const f = virtualCli([...argv], env)
    // Resolution reaches changed-file enumeration only after accepting the supplied base.
    expect(await f.result).toBe(0)
    expect(f.calls.some(args => args.includes('HEAD^{commit}'))).toBe(true)
    expect(f.calls.some(args => args.includes('--show-current'))).toBe(false)
  }
})
it('rejects an option-like subject revision before invoking Git', async () => {
  const f = virtualCli(['--base', 'HEAD', '--subject-ref', '-s'])
  expect(await f.result).toBe(2); expect(f.calls).toEqual([])
})

it.each(['absent result', 'ignored result', 'wrong path', 'wrong config'])('coverage invariant rejects %s', async (mode) => {
  const eslint = {
    calculateConfigForFile: async () => ({ rules: mode === 'wrong config' ? {} : {
      complexity: [2, 10], 'max-lines-per-function': [2, { max: 40, skipBlankLines: true, skipComments: true, IIFEs: true }],
      '@typescript-eslint/no-explicit-any': [2],
    } }),
    lintText: async (text: string, options: { filePath: string }) => {
      expect(text).toBe('')
      expect(options.filePath).toBe(join('/fixture', 'code.mjs'))
      return mode === 'absent result' ? [] : [{ filePath: join('/fixture', mode === 'wrong path' ? 'other.mjs' : 'code.mjs'),
        messages: mode === 'ignored result' ? [{ message: 'File ignored because of a matching ignore pattern.' }] : [] }]
    },
  }
  await expect(lintText(eslint, '/fixture', 'code.mjs', '')).rejects.toThrow(mode === 'wrong config' ? 'owner config missing' : 'eslint did not lint')
})

it('Git wrapper bounds every subprocess and forces no lazy fetch over caller environment', () => {
  const calls: unknown[] = []
  const result = stageGit('/fixture', ['show', 'HEAD:file'], { GIT_NO_LAZY_FETCH: '0' },
    (command: string, args: string[], options: unknown) => { calls.push([command, args, options]); return 'fixture bytes' })
  expect(result).toBe('fixture bytes')
  expect(calls).toEqual([['git', ['-C', '/fixture', 'show', 'HEAD:file'], {
    env: { GIT_NO_LAZY_FETCH: '1' }, timeout: 120000, encoding: 'utf8', maxBuffer: 268435456, stdio: ['ignore', 'pipe', 'pipe'],
  }]])
})
