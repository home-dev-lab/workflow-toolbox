import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { runQualityFixture } from '../../../test-support/quality-changed-runner.mjs'
// @ts-expect-error Node ESM quality module
import { lintText, ownerRules } from '../../../scripts/quality-changed-lint.mjs'
// @ts-expect-error Node ESM quality module
import { git as stageGit } from '../../../scripts/quality-changed-git.mjs'

const toolkit = fileURLToPath(new URL('../../../..', import.meta.url)) + '/toolkit'
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixtureEnv(root: string) {
  return { ...process.env, NPM_CONFIG_PREFIX: join(root, 'npm-prefix'), pnpm_config_verify_deps_before_run: 'false',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
}
function git(root: string, ...args: string[]) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env: fixtureEnv(root) })
  expect(result.status, result.stderr).toBe(0)
  return result.stdout.trim()
}
function write(root: string, file: string, text: string) {
  mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text)
}
function commit(root: string) {
  git(root, 'add', '.'); git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture')
  return git(root, 'rev-parse', 'HEAD')
}
// Copies a module and the transitive closure of its relative imports, mirroring the layout under `to`.
// A missing import target throws, so a config that grows a new import fails loudly instead of in the tool.
function copyWithImports(from: string, to: string, seen = new Set<string>()) {
  if (seen.has(from)) return
  seen.add(from); mkdirSync(dirname(to), { recursive: true }); cpSync(from, to)
  for (const [, rel = ''] of readFileSync(from, 'utf8').matchAll(/\bfrom\s+'(\.{1,2}\/[^']+)'/g)) {
    copyWithImports(resolve(dirname(from), rel), resolve(dirname(to), rel), seen)
  }
}
function fixture(files: Record<string, string> = {}, prefix = 'wt-changed-quality-') {
  const root = mkdtempSync(join(tmpdir(), prefix)); roots.push(root)
  git(root, 'init', '-q', '-b', 'develop')
  mkdirSync(join(root, 'toolkit/scripts'), { recursive: true })
  const source = process.env.WT_CHANGED_SCRIPTS ?? join(toolkit, 'scripts')
  for (const file of ['quality-changed.mjs', 'quality-changed-git.mjs', 'quality-changed-lint.mjs', 'quality-changed-measure.mjs']) {
    copyWithImports(join(source, file), join(root, 'toolkit/scripts', file))
  }
  copyWithImports(join(toolkit, 'eslint.config.mjs'), join(root, 'toolkit/eslint.config.mjs'))
  symlinkSync(join(toolkit, 'node_modules'), join(root, 'toolkit/node_modules'), 'junction')
  write(root, '.gitignore', 'node_modules/\n')
  write(root, 'toolkit/package.json', JSON.stringify({ scripts: { 'quality:changed': 'node scripts/quality-changed.mjs' } }))
  for (const [file, text] of Object.entries(files)) write(root, file, text)
  commit(root)
  return root
}
function run(root: string, args: string[] = [], env: Record<string, string | undefined> = {}, pnpm = false) {
  const isolated = { ...fixtureEnv(root), WT_QUALITY_BASE: undefined, WT_QUALITY_CHANGED: undefined, ...env }
  if (!pnpm) return runQualityFixture(root, args, isolated)
  // This one case tests package-manager/cwd wiring, so the real pnpm process is its purpose.
  return Promise.resolve(spawnSync('pnpm', ['run', 'quality:changed', ...args], {
    cwd: join(root, 'toolkit'), encoding: 'utf8', shell: process.platform === 'win32', env: isolated,
  }))
}
const violation = (count: number) => `export function legacy(x) {\n${'if (x) x++;\n'.repeat(count)}return x\n}\n`

// Integration purpose: Git's real tree/index/rename rules and ESLint's actual
// parser, scope and diagnostics are the assertions below. These are not timing
// tests; share the loaded toolchain instead of imposing a cold-process deadline.
// The real child is intentional here: pin status, diagnostics and index effects
// of the in-process runner to the CLI boundary it replaces, without a time oracle.
it.each(['clean', 'violation', 'bad revision'])('in-process runner matches the CLI: %s', async (mode) => {
  const root = fixture()
  if (mode === 'violation') write(root, 'plugin/new.mjs', violation(11))
  const args = mode === 'bad revision' ? ['--base', 'missing-revision'] : []
  const before = readFileSync(join(root, '.git/index'))
  const native = spawnSync(process.execPath, [join(root, 'toolkit/scripts/quality-changed.mjs'), ...args], {
    encoding: 'utf8', cwd: join(root, 'toolkit'),
    env: { ...fixtureEnv(root), WT_QUALITY_BASE: undefined, WT_QUALITY_CHANGED: undefined },
  })
  const result = await run(root, args)
  expect(result).toEqual({ status: native.status, stdout: native.stdout.trimEnd(), stderr: native.stderr.trimEnd() })
  expect(readFileSync(join(root, '.git/index'))).toEqual(before)
})

it.each(['plugin/new.mjs', 'toolkit/scripts/new.mjs', 'probes/new.mts'])('rejects new tracked violating code in %s', async (file) => {
  const root = fixture(); write(root, file, violation(11)); git(root, 'add', file)
  expect((await run(root)).status).toBe(1)
})
it('rejects untracked violating code', async () => {
  const root = fixture(); write(root, 'plugin/new.mjs', violation(11))
  expect((await run(root)).status).toBe(1)
})
it('rejects intent-to-add code even after rebuilding the temporary index', async () => {
  const root = fixture(); write(root, 'plugin/new.mjs', oversized())
  git(root, 'add', '--intent-to-add', 'plugin/new.mjs')
  expect((await run(root)).status).toBe(1)
})
it.each([['unchanged', 11, 0], ['shrinking', 10, 1], ['growing', 12, 1]] as const)('legacy %s violation', async (_name, count, status) => {
  const root = fixture({ 'plugin/old.mjs': violation(11) })
  write(root, 'plugin/old.mjs', violation(count) + '\nexport const addition = 1\n')
  expect((await run(root)).status).toBe(status)
})
it.each(['// eslint-disable', '/* eslint-disable */'])('rejects a new violation hidden by %s', async (directive) => {
  const root = fixture(); write(root, 'plugin/new.mjs', directive + '\n' + violation(11))
  expect((await run(root)).status).toBe(1)
})
it('rejects new explicit any in TypeScript', async () => {
  const root = fixture(); write(root, 'toolkit/packages/build/test/new.ts', 'export const value: any = 1\n')
  expect((await run(root)).status).toBe(1)
})
it('rejects new oversized functions', async () => {
  const root = fixture(); write(root, 'plugin/new.mjs', 'export function long() {\n' + 'console.log(1)\n'.repeat(41) + '}\n')
  expect((await run(root)).status).toBe(1)
})
it('fails closed without a base', async () => {
  const root = fixture(); git(root, 'branch', '-m', 'other')
  const result = await run(root); expect(result.status).toBe(2); expect(result.stderr).toContain('--base <ref>')
})
it('fails closed outside Git with one actionable line', async () => {
  const root = fixture(); rmSync(join(root, '.git'), { recursive: true, force: true })
  const result = await run(root)
  expect(result.status).toBe(2); expect(result.stderr).toContain('--base <ref>')
  expect(result.stderr.trim().split('\n')).toHaveLength(1)
})
it('supports explicit and environment bases', async () => {
  const root = fixture(); git(root, 'branch', '-m', 'other')
  expect((await run(root, ['--base', 'HEAD'])).status).toBe(0)
  expect((await run(root, [], { WT_QUALITY_BASE: 'HEAD' })).status).toBe(0)
})
it('an environment skip cannot approve added oversized code', async () => {
  const root = fixture(); write(root, 'plugin/new.mjs', oversized())
  const result = await run(root, [], { WT_QUALITY_CHANGED: 'skip' })
  expect(result.status, result.stdout).toBe(1)
})
it.each([false, true])('a moved violating file is added code (staged=%s)', async (staged) => {
  const root = fixture({ 'plugin/old.mjs': violation(11) })
  renameSync(join(root, 'plugin/old.mjs'), join(root, 'plugin/new.mjs'))
  if (staged) git(root, 'add', '-A')
  expect((await run(root)).status).toBe(1)
})
it('rename from excluded source is added code', async () => {
  const root = fixture({ 'plugin/fixtures/old.mjs': violation(11) })
  renameSync(join(root, 'plugin/fixtures/old.mjs'), join(root, 'plugin/new.mjs'))
  expect((await run(root)).status).toBe(1)
})
it('a moved and edited violating file is added code', async () => {
  const root = fixture({ 'plugin/old.mjs': violation(11) })
  renameSync(join(root, 'plugin/old.mjs'), join(root, 'plugin/new.mjs'))
  write(root, 'plugin/new.mjs', violation(11) + 'export const addition = 1\n')
  expect((await run(root)).status).toBe(1)
})
it('rename to ignored fixtures is visibly skipped', async () => {
  const root = fixture({ 'plugin/old.mjs': violation(11) })
  mkdirSync(join(root, 'plugin/fixtures')); renameSync(join(root, 'plugin/old.mjs'), join(root, 'plugin/fixtures/new.mjs'))
  const result = await run(root)
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('skipped plugin/fixtures/new.mjs')
})
it.each(['plugin/bin/lib/vendor/helper.mjs'])('reserved directory names do not exempt %s', async (file) => {
  const root = fixture(); write(root, file, oversized())
  expect((await run(root)).status).toBe(1)
})
it('only the exact vendored artifact is exempt', async () => {
  const root = fixture(); write(root, 'plugin/bin/lib/vendor/yaml.mjs', oversized())
  const result = await run(root)
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('0 files checked')
})
it('extensionless non-Node data is not parsed as code', async () => {
  const root = fixture()
  write(root, '.gitignore', 'node_modules/\nthis is not javascript\n')
  const result = await run(root)
  expect(result.stdout).toContain('0 files checked')
  expect(result.status, result.stderr).toBe(0)
})
it('same-condition blocks retain distinct positional ancestry', async () => {
  const body = oversized().replace('function long', 'function work')
  const root = fixture({ 'plugin/blocks.mjs': `if (ready) {\n${body}}\nif (ready) {\nfunction work() {}\n}\n` })
  write(root, 'plugin/blocks.mjs', `if (ready) {}\nif (ready) {\n${body}}\n`)
  expect((await run(root)).status).toBe(1)
})
it('try and finally blocks cannot exchange unchanged function debt', async () => {
  const body = oversized().replace('export function long', 'function work')
  const root = fixture({ 'plugin/blocks.mjs': `try {\n${body}} finally {\nfunction work() {}\n}\n` })
  write(root, 'plugin/blocks.mjs', `try {} finally {\n${body}}\n`)
  expect((await run(root)).status).toBe(1)
})
it.each(['catch', 'else-if', 'static'])('nested structural block paths separate %s scopes', async (kind) => {
  const body = oversized().replace('function long', 'function work')
  const compliant = 'function work() {}\n'
  const wrap = (first: string, second: string) => kind === 'catch'
    ? `try {} catch (error) {\n${first}}\ntry {} catch (error) {\n${second}}\n`
    : kind === 'static' ? `class Example { static {\n${first}} static {\n${second}} }\n`
      : `if (ready) {} else if (ready) {\n${first}} else if (ready) {\n${second}}\n`
  const root = fixture({ 'plugin/blocks.mjs': wrap(body, compliant) })
  write(root, 'plugin/blocks.mjs', wrap('', body))
  expect((await run(root)).status).toBe(1)
})
it.each(['async ', '*', 'class async ', 'class *'])('method modifier %s changes an oversized function', async (modifier) => {
  const body = `run() {\n${'console.log(1)\n'.repeat(39)}}`
  const prefix = modifier.startsWith('class ') ? 'export class Example' : 'export const object ='
  const root = fixture({ 'plugin/method.mjs': `${prefix} { ${body} }\n` })
  write(root, 'plugin/method.mjs', `${prefix} { ${modifier.replace('class ', '')}${body} }\n`)
  expect((await run(root)).status).toBe(1)
})
it('non-merge develop HEAD checks zero files', async () => {
  const result = await run(fixture({ 'plugin/old.mjs': violation(11) }))
  expect(result.status).toBe(0); expect(result.stdout).toContain('0 files checked')
})
it('merge develop HEAD checks its first parent', async () => {
  const root = fixture(); git(root, 'checkout', '-qb', 'feature')
  write(root, 'plugin/new.mjs', violation(11)); commit(root); git(root, 'checkout', '-q', 'develop')
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'merge', '--no-ff', '-qm', 'merge', 'feature')
  expect((await run(root)).status).toBe(1)
})
it('subject-ref reads the selected tree rather than working files', async () => {
  const root = fixture(), base = git(root, 'rev-parse', 'HEAD')
  write(root, 'plugin/new.mjs', violation(11)); const subject = commit(root)
  write(root, 'plugin/new.mjs', 'export const repaired = true\n')
  expect((await run(root, ['--base', base, '--subject-ref', subject])).status).toBe(1)
  expect((await run(root, ['--base', base])).status).toBe(0)
})
it('runs through pnpm from toolkit cwd', async () => {
  const root = fixture(); write(root, 'plugin/new.js', violation(11))
  expect((await run(root, [], {}, true)).status).toBe(1)
})
it('symlink invocation still judges code in the script repository', () => {
  // Integration purpose: exercise Node's real symlink entry-point resolution.
  const root = fixture(); write(root, 'plugin/new.mjs', violation(11))
  symlinkSync(join(root, 'toolkit/scripts'), join(root, 'alias'), 'junction')
  const result = spawnSync(process.execPath, [join(root, 'alias/quality-changed.mjs')], { encoding: 'utf8', env: { ...fixtureEnv(root), WT_QUALITY_BASE: undefined, WT_QUALITY_CHANGED: undefined } })
  expect(result.status).toBe(1)
})
it('subject parse errors are regressions', async () => {
  const root = fixture(); write(root, 'plugin/new.mjs', 'export function (')
  expect((await run(root)).status).toBe(1)
})
it('owner limits remain strict with permissive repository rules', async () => {
  const root = fixture(); write(root, 'plugin/new.mjs', violation(11))
  write(root, 'toolkit/eslint.config.mjs', "export const LINT_SCOPE_EXCLUSIONS = []\nexport default [{ rules: { complexity: 'off' } }]\n")
  expect((await run(root)).status).toBe(1)
})
it.each(['absent result', 'ignored result', 'wrong path', 'wrong config'])('coverage invariant rejects %s', async (mode) => {
  const rules = Object.fromEntries(Object.entries(ownerRules).map(([rule, setting]) => {
    const value = setting as string | [string, ...unknown[]]
    return [rule, Array.isArray(value) ? [2, ...value.slice(1)] : [2]]
  }))
  const eslint = {
    calculateConfigForFile: async () => ({ rules: mode === 'wrong config' ? {} : rules }),
    lintText: async () => mode === 'absent result' ? [] : [{ filePath: mode === 'wrong path' ? '/fixture/other.mjs' : '/fixture/code.mjs',
      messages: mode === 'ignored result' ? [{ message: 'File ignored because of a matching ignore pattern.' }] : [] }],
  }
  await expect(lintText(eslint, '/fixture', 'code.mjs', '')).rejects.toThrow()
})

it.each(['--assume-unchanged', '--skip-worktree'])('checks working code hidden by %s without changing the real index', async (flag) => {
  const root = fixture({ 'plugin/old.mjs': 'export const value = 1\n' })
  git(root, 'update-index', flag, 'plugin/old.mjs')
  const before = readFileSync(join(root, '.git/index'))
  write(root, 'plugin/old.mjs', violation(11))
  const result = await run(root)
  expect(result.status, result.stderr).toBe(1)
  expect(readFileSync(join(root, '.git/index'))).toEqual(before)
})
it.skipIf(process.platform === 'win32')('every Git invocation disables lazy fetch (offline fake git)', async () => {
  const root = fixture({ 'plugin/new.mjs': 'export const value = 1\n' }), bin = join(root, 'fake-bin'), log = join(root, 'git-calls.jsonl')
  mkdirSync(bin)
  write(root, 'fake-bin/git', `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, noFetch: process.env.GIT_NO_LAZY_FETCH }) + '\\n');
const cmd = args[2];
if (cmd === 'rev-parse') console.log(args.includes('--show-toplevel') ? ${JSON.stringify(root)} : 'a'.repeat(40));
if (cmd === 'diff') process.stdout.write('M\\0plugin/new.mjs\\0');
if (cmd === 'ls-tree') process.stdout.write('100644 blob ' + 'b'.repeat(40) + '\\tplugin/new.mjs\\0');
if (cmd === 'show') console.log('export const value = 1');
`)
  chmodSync(join(bin, 'git'), 0o755)
  const result = await run(root, ['--base', 'HEAD', '--subject-ref', 'HEAD'], { PATH: bin + delimiter + process.env.PATH })
  expect(result.status, result.stderr).toBe(0)
  const working = await run(root, ['--base', 'HEAD'], { PATH: bin + delimiter + process.env.PATH })
  expect(working.status, working.stderr).toBe(0)
  // eslint.config.mjs lists git-ignored paths through `git ls-files --others --ignored` (reads no objects, so it cannot
  // lazy-fetch); that call belongs to the config, not to the tool whose Git wrapper this test pins.
  const calls = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    .filter((call) => !call.args.includes('--ignored'))
  expect(calls.length).toBeGreaterThan(3)
  expect(calls.every((call) => call.noFetch === '1')).toBe(true)
})
it('Git wrapper bounds every subprocess and forces no lazy fetch over caller environment', () => {
  const calls: { timeout?: number; env: Record<string, string> }[] = []
  stageGit('/fixture', ['show', 'HEAD:file'], { GIT_NO_LAZY_FETCH: '0' },
    (_command: string, _args: string[], options: { timeout?: number; env: Record<string, string> }) => {
      calls.push(options); return ''
    })
  expect(calls).toHaveLength(1)
  expect(calls[0]!.env.GIT_NO_LAZY_FETCH).toBe('1')
  expect(calls[0]!.timeout).toBe(120000)
})
it('feature branch at a merge contained in develop checks zero files', async () => {
  const root = fixture(); git(root, 'checkout', '-qb', 'feature')
  write(root, 'plugin/new.mjs', violation(11)); commit(root); git(root, 'checkout', '-q', 'develop')
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'merge', '--no-ff', '-qm', 'merge', 'feature')
  git(root, 'checkout', '-qb', 'review')
  const result = await run(root)
  expect(result.status, result.stdout).toBe(0); expect(result.stdout).toContain('0 files checked')
})
it('rejects an option-like subject revision', async () => {
  const result = await run(fixture(), ['--base', 'HEAD', '--subject-ref', '-s'])
  expect(result.status, result.stdout).toBe(2)
})
it.skipIf(process.platform === 'win32')('skips a code symlink pointing to an unwritten FIFO without hanging', () => {
  const root = fixture()
  expect(spawnSync('mkfifo', [join(root, 'pipe')]).status).toBe(0)
  mkdirSync(join(root, 'plugin')); symlinkSync('../pipe', join(root, 'plugin/new.mjs'))
  // A synchronous FIFO read would block this worker's timers; contain it in a killable child.
  const result = spawnSync(process.execPath, [join(root, 'toolkit/scripts/quality-changed.mjs')], {
    cwd: join(root, 'toolkit'), encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL',
    env: { ...fixtureEnv(root), WT_QUALITY_BASE: undefined, WT_QUALITY_CHANGED: undefined },
  })
  expect(result.error, 'FIFO watchdog killed a blocked quality CLI').toBe(undefined)
  expect(result.signal, 'quality CLI was killed').toBe(null)
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('0 files checked')
}, 90_000)
it.skipIf(process.platform === 'win32')('skips code symlinks in subject trees (POSIX symlink fixture)', async () => {
  const root = fixture(), base = git(root, 'rev-parse', 'HEAD')
  mkdirSync(join(root, 'plugin')); symlinkSync('missing', join(root, 'plugin/new.mjs'))
  const subject = commit(root), result = await run(root, ['--base', base, '--subject-ref', subject])
  expect(result.status, result.stderr).toBe(0); expect(result.stdout).toContain('0 files checked')
})
it.skipIf(process.platform === 'win32')('alternate object path containing colon works (POSIX only; skipped on Windows)', async () => {
  const result = await run(fixture({}, 'wt:changed-quality-'))
  expect(result.status, result.stderr).toBe(0)
})
it('ignores unrelated untracked unborn nested repositories', async () => {
  const root = fixture(); mkdirSync(join(root, 'scratch'))
  git(join(root, 'scratch'), 'init', '-q')
  const result = await run(root)
  expect(result.status, result.stderr).toBe(0); expect(result.stdout).toContain('0 files checked')
})

const oversized = (name = 'long', statements = 39) => `function ${name}() {\n${'console.log(1)\n'.repeat(statements)}}\n`
it.each([39, 43])('explains the forfeited allowance of an edited 41-line function (base statements=%s)', async (statements) => {
  const root = fixture({ 'plugin/old.mjs': oversized('long', statements) })
  write(root, 'plugin/old.mjs', oversized().replace('console.log(1)', 'console.log(2)'))
  const result = await run(root)
  expect(result.status).toBe(1)
  expect(result.stdout).toContain(`values=[41] base=[] (edited over-limit function: allowance forfeited; base values [${statements + 2}]; bring it to the limit)`)
})
it('keeps the exact diagnostic for a new 41-line function', async () => {
  const root = fixture(); write(root, 'plugin/new.mjs', oversized())
  const result = await run(root)
  expect(result.status).toBe(1)
  expect(result.stdout.split('\n')).toContain('plugin/new.mjs: max-lines-per-function [["FunctionDeclaration:long"],"","",0] values=[41] base=[]')
})
it.each(['plugin/new.jsx', 'toolkit/new.tsx', 'plugin/new.MJS', 'plugin/new.CJS', 'toolkit/new.TSX'])('rejects an added 41-line function in %s', async (file) => {
  const root = fixture(); write(root, file, oversized())
  const result = await run(root)
  expect(result.status, result.stdout + result.stderr).toBe(1)
  expect(result.stdout).toContain('max-lines-per-function')
})
it('rejects body growth past 40 with an unchanged first line', async () => {
  const root = fixture({ 'plugin/old.mjs': oversized('long', 38) })
  write(root, 'plugin/old.mjs', oversized())
  expect((await run(root)).status).toBe(1)
})
it('allows an unchanged pre-existing 41-line function alongside new compliant code', async () => {
  const root = fixture({ 'plugin/old.mjs': oversized() })
  write(root, 'plugin/old.mjs', oversized() + 'export const added = 1\n')
  expect((await run(root)).status).toBe(0)
})
it.each(['pr-review', 'coverage-audit'])('visibly skips changed generated workflow %s with an oversized function', async (name) => {
  const file = `toolkit/workflows/${name}.js`
  const root = fixture({ [file]: oversized('long', 41) })
  write(root, file, oversized('long', 45))
  const result = await run(root)
  expect(result.status, result.stdout + result.stderr).toBe(0)
  expect(result.stdout).toContain(`quality:changed skipped ${file} — Generated byte-identity-checked workflow artifacts; the workflow TypeScript sources are linted.`)
  expect(result.stdout).toContain('0 files checked; 0 regressions; 1 files skipped')
})
it.each(['plugin/fixtures/helper.mjs', 'toolkit/dist/output.mjs', 'plugin/new.cjs', 'toolkit/scripts/generated.js'])('honours ESLint global ignores for %s', async (file) => {
  const root = fixture(); write(root, file, oversized())
  const result = await run(root)
  expect(result.status, result.stdout + result.stderr).toBe(0)
  expect(result.stdout).toContain(`quality:changed skipped ${file} — Ignored by repository ESLint configuration.`)
  expect(result.stdout).toContain('0 files checked; 0 regressions; 1 files skipped')
})
it.each(['toolkit/packages/smoke/wt-smoke.js', 'toolkit/packages/smoke/wt-calib.js', 'toolkit/packages/build/test/golden/wt-fixture-hello.js', 'plugin/packs/example/probe/nested/fixture.mjs', 'plugin/bin/lib/vendor/yaml.mjs'])('reports the declared exclusion reason for %s', async (file) => {
  const root = fixture(); write(root, file, oversized())
  const result = await run(root)
  expect(result.status, result.stdout + result.stderr).toBe(0)
  expect(result.stdout).toContain(`quality:changed skipped ${file} — `)
  expect(result.stdout).not.toContain('Ignored by repository ESLint configuration.')
})
it('rejects a changed legacy function even when it shrinks to 41 lines', async () => {
  const root = fixture({ 'plugin/old.mjs': oversized('long', 41) })
  write(root, 'plugin/old.mjs', oversized('long', 39).replace('long()', 'long(value = 1)'))
  expect((await run(root)).status).toBe(1)
})
it.each(['async', 'generator'])('rejects a violating function when its %s kind changes', async (kind) => {
  const text = oversized()
  const root = fixture({ 'plugin/old.mjs': text })
  write(root, 'plugin/old.mjs', text.replace('function long()', kind === 'async' ? 'async function long()' : 'function* long()'))
  expect((await run(root)).status).toBe(1)
})
it('rejects a legacy explicit-any when the same function body changes', async () => {
  const root = fixture({ 'plugin/old.ts': 'function legacy(value: any) { return value }\n' })
  write(root, 'plugin/old.ts', 'function legacy(value: any) { return String(value) }\n')
  expect((await run(root)).status).toBe(1)
})
it('rejects explicit any introduced into a previously compliant function', async () => {
  const root = fixture({ 'plugin/old.ts': 'function legacy(value: string) { return value }\n' })
  write(root, 'plugin/old.ts', 'function legacy(value: any) { return value }\n')
  expect((await run(root)).status).toBe(1)
})
it('formatting the binding of an unchanged legacy function does not rename it', async () => {
  const text = oversized('inner').replace('function inner()', 'exports.legacy = function inner()')
  const root = fixture({ 'plugin/old.mjs': text })
  write(root, 'plugin/old.mjs', text.replace('exports.legacy', 'exports . legacy'))
  expect((await run(root)).status).toBe(0)
})
it('keeps an unchanged typed arrow and its signature any budget when formatting changes', async () => {
  const text = `const legacy: (value: any) => any = (value) => {\n${'console.log(1)\n'.repeat(39)}}\n`
  const root = fixture({ 'plugin/old.ts': text })
  write(root, 'plugin/old.ts', text.replace('= (value) =>', '= ( value ) =>'))
  expect((await run(root)).status).toBe(0)
})
it('rejects an existing immediately-invoked function that shrinks but still violates', async () => {
  const iife = (count: number) => `(function () {\n${'console.log(1)\n'.repeat(count)}})()\n`
  const root = fixture({ 'plugin/old.mjs': iife(41) })
  write(root, 'plugin/old.mjs', iife(39))
  expect((await run(root)).status).toBe(1)
})
it('rejects an added 41-line immediately-invoked function', async () => {
  const root = fixture()
  write(root, 'plugin/new.mjs', `(function () {\n${'console.log(1)\n'.repeat(39)}})()\n`)
  expect((await run(root)).status).toBe(1)
})
it('rejects a renamed 41-line function', async () => {
  const root = fixture({ 'plugin/old.mjs': oversized() })
  write(root, 'plugin/old.mjs', oversized('renamed'))
  expect((await run(root)).status).toBe(1)
})
it('rejects a moved 41-line function within the same file', async () => {
  const root = fixture({ 'plugin/old.mjs': oversized() + 'function sibling() {}\n' })
  write(root, 'plugin/old.mjs', 'function sibling() {}\n' + oversized())
  expect((await run(root)).status).toBe(1)
})
it('an insertion before an unchanged legacy function does not count as a move', async () => {
  const root = fixture({ 'plugin/old.mjs': oversized() })
  write(root, 'plugin/old.mjs', 'function sibling() {}\n' + oversized())
  expect((await run(root)).status).toBe(0)
})
const callback = (statements: number) => `items.forEach(() => {\n${'console.log(1)\n'.repeat(statements)}})\n`
it('same-header anonymous callbacks cannot exchange their debt allowance', async () => {
  const root = fixture({ 'plugin/old.mjs': callback(39) + callback(1) })
  write(root, 'plugin/old.mjs', callback(2) + callback(39))
  expect((await run(root)).status).toBe(1)
})
it('an inserted same-header callback preserves an unchanged legacy callback', async () => {
  const root = fixture({ 'plugin/old.mjs': callback(39) })
  write(root, 'plugin/old.mjs', callback(1) + callback(39))
  expect((await run(root)).status).toBe(0)
})
it('an added same-header violating callback cannot borrow an unchanged callback allowance', async () => {
  const root = fixture({ 'plugin/old.mjs': callback(39) })
  write(root, 'plugin/old.mjs', callback(40) + callback(39))
  expect((await run(root)).status).toBe(1)
})
it('rejects a renamed binding of a named function expression', async () => {
  const expression = (name: string) => oversized('inner').replace('function inner()', `const ${name} = function inner()`)
  const root = fixture({ 'plugin/old.mjs': expression('before') })
  write(root, 'plugin/old.mjs', expression('after'))
  expect((await run(root)).status).toBe(1)
})
it.each(['assignment', 'property', 'object'])('rejects a renamed %s binding of a named function expression', async (mode) => {
  const expression = (name: string) => mode === 'assignment'
    ? oversized('inner').replace('function inner()', `exports.${name} = function inner()`)
    : mode === 'property'
      ? oversized('inner').replace('function inner()', `const object = { ${name}: function inner()`) + '}\n'
      : oversized('inner').replace('function inner()', `const ${name} = { method: function inner()`) + '}\n'
  const root = fixture({ 'plugin/old.mjs': expression('before') })
  write(root, 'plugin/old.mjs', expression('after'))
  expect((await run(root)).status).toBe(1)
})
it.each(['class', 'object'])('a renamed %s scope cannot lend debt to an unchanged method header', async (mode) => {
  const method = `method() {\n${'console.log(1)\n'.repeat(39)}}\n`
  const text = (name: string) => mode === 'class' ? `class ${name} {\n${method}}\n` : `const ${name} = {\n${method}}\n`
  const root = fixture({ 'plugin/old.mjs': text('Before') })
  write(root, 'plugin/old.mjs', text('After'))
  expect((await run(root)).status).toBe(1)
})
it('a renamed TypeScript namespace cannot lend debt to an unchanged function header', async () => {
  const text = (name: string) => `namespace ${name} {\n${oversized()}}\n`
  const root = fixture({ 'plugin/old.ts': text('Before') })
  write(root, 'plugin/old.ts', text('After'))
  expect((await run(root)).status).toBe(1)
})
it('a same-header function moved to another enclosing scope cannot borrow debt', async () => {
  const root = fixture({ 'plugin/old.mjs': `function before() {\n${oversized()}}\n${oversized('after', 41)}` })
  write(root, 'plugin/old.mjs', `function before() {}\nfunction after() {\n${oversized()}}\n`)
  expect((await run(root)).status).toBe(1)
})
it('checks same-size working bytes even when the index stat cache matches', async () => {
  const root = fixture({ 'plugin/old.mjs': oversized() })
  git(root, 'config', 'core.trustctime', 'false'); git(root, 'config', 'core.checkStat', 'minimal')
  const path = join(root, 'plugin/old.mjs'), time = new Date('2000-01-01T00:00:00Z')
  utimesSync(path, time, time); git(root, 'update-index', '--refresh')
  const before = statSync(path), index = readFileSync(join(root, '.git/index'))
  write(root, 'plugin/old.mjs', oversized('wide')); utimesSync(path, before.atime, before.mtime)
  expect((await run(root)).status).toBe(1)
  expect(readFileSync(join(root, '.git/index'))).toEqual(index)
})
it('a direct develop commit is compared to its first parent', async () => {
  const root = fixture(); write(root, 'plugin/new.mjs', oversized()); commit(root)
  expect((await run(root)).status).toBe(1)
})
it('main judges its first parent rather than the already-integrated develop tree', async () => {
  const root = fixture(); git(root, 'checkout', '-qb', 'main')
  git(root, 'checkout', '-q', 'develop'); write(root, 'plugin/new.mjs', oversized()); commit(root)
  git(root, 'checkout', '-q', 'main')
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'merge', '--no-ff', '-qm', 'release', 'develop')
  expect((await run(root)).status).toBe(1)
})
it.each(['empty', 'partial'])('refuses %s owner rule exports independently of their coverage loop', async (mode) => {
  const root = fixture(), file = join(root, 'toolkit/scripts/quality-changed-lint.mjs')
  const source = readFileSync(file, 'utf8')
  writeFileSync(file, source.replace(/export const ownerRules = \{[\s\S]*?\n\}/,
    `export const ownerRules = ${mode === 'empty' ? '{}' : "{ complexity: ['error', 10] }"}`))
  write(root, 'plugin/new.mjs', oversized())
  const result = await run(root)
  expect(result.status, result.stdout + result.stderr).not.toBe(0)
  expect(result.stderr).toContain('owner config missing')
})
it('sibling if blocks cannot transfer signature-any debt after deleting the first work function', async () => {
  const root = fixture({ 'plugin/old.ts': 'if (first) { function work(value: any) { return value } }\nif (second) { function work(value: string) { return value } }\n' })
  write(root, 'plugin/old.ts', 'if (second) { function work(value: any) { return value } }\n')
  expect((await run(root)).status).toBe(1)
})
it.each(['added', 'renamed', 'committed'])('checks extensionless Node shebang code: %s', async (mode) => {
  const text = '#!/usr/bin/env node\n' + oversized()
  const root = fixture(mode === 'renamed' ? { 'plugin/bin/old.mjs': text } : {})
  const base = git(root, 'rev-parse', 'HEAD')
  if (mode === 'renamed') renameSync(join(root, 'plugin/bin/old.mjs'), join(root, 'plugin/bin/run-task'))
  else write(root, 'plugin/bin/run-task', text)
  const args = mode === 'committed' ? ['--base', base, '--subject-ref', commit(root)] : []
  expect((await run(root, args)).status).toBe(1)
})
it('keeps an unchanged legacy body in a case-variant code extension', async () => {
  const root = fixture({ 'plugin/old.MJS': oversized() })
  write(root, 'plugin/old.MJS', oversized() + 'export const addition = 1\n')
  expect((await run(root)).status).toBe(0)
})

it('lints two fixture roots in one process without ambiguous parser roots', async () => {
  const repositories = [fixture(), fixture()]
  for (const root of repositories) {
    write(root, 'plugin/new.mjs', 'export const value = 1\n')
    expect(await run(root)).toEqual({
      status: 0, stdout: 'quality:changed 1 files checked; 0 regressions; 0 files skipped', stderr: '',
    })
    write(root, 'plugin/new.mjs', violation(11))
    expect(await run(root)).toEqual({ status: 1, stderr: '', stdout:
      'plugin/new.mjs: complexity [["FunctionDeclaration:legacy"],"","",0] values=[12] base=[]\n'
      + 'quality:changed 1 files checked; 1 regressions; 0 files skipped' })
  }
})
