// Integration: Git tree/index/rename semantics, ESLint diagnostics, and the package-manager CLI are the asserted behavior.
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { runQualityFixture } from '../../../test-support/quality-changed-runner.mjs'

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
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn('pnpm', ['run', 'quality:changed', ...args], {
      cwd: join(root, 'toolkit'), shell: process.platform === 'win32', env: isolated,
    })
    let stdout = '', stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.once('error', reject)
    child.once('close', (status) => resolve({ status, stdout, stderr }))
  })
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
  // Real Git index membership and ESLint complexity diagnostics are the integration contract.
  const index = readFileSync(join(root, '.git/index')), result = await run(root)
  expect(result.status, result.stderr).toBe(1)
  expect(result.stdout).toContain('complexity')
  expect(result.stdout).toContain(file)
  expect(readFileSync(join(root, '.git/index'))).toEqual(index)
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
it.each([false, true])('a file moved without a change adds no code (staged=%s)', async (staged) => {
  const root = fixture({ 'plugin/old.mjs': violation(11) })
  renameSync(join(root, 'plugin/old.mjs'), join(root, 'plugin/new.mjs'))
  if (staged) git(root, 'add', '-A')
  const result = await run(root)
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('1 files checked')
})
it('rename from excluded source is added code', async () => {
  const root = fixture({ 'plugin/fixtures/old.mjs': violation(11) })
  renameSync(join(root, 'plugin/fixtures/old.mjs'), join(root, 'plugin/new.mjs'))
  expect((await run(root)).status).toBe(1)
})
it.each([false, true])('extensionless rename inherits debt only with a Node shebang (%s)', async (node) => {
  const text = (node ? '#!/usr/bin/env node\n' : '') + violation(11)
  const root = fixture({ 'plugin/bin/snippet': text })
  renameSync(join(root, 'plugin/bin/snippet'), join(root, 'plugin/snippet.mjs'))
  expect((await run(root)).status).toBe(node ? 0 : 1)
})
it.each([[11, 0], [12, 1]])('a moved and edited file answers only for what it changed: %i branches', async (branches, status) => {
  const root = fixture({ 'plugin/old.mjs': violation(11) })
  renameSync(join(root, 'plugin/old.mjs'), join(root, 'plugin/new.mjs'))
  write(root, 'plugin/new.mjs', violation(branches) + 'export const addition = 1\n')
  expect((await run(root)).status).toBe(status)
})
it('rename to ignored fixtures is visibly skipped', async () => {
  const root = fixture({ 'plugin/old.mjs': violation(11) })
  mkdirSync(join(root, 'plugin/fixtures')); renameSync(join(root, 'plugin/old.mjs'), join(root, 'plugin/fixtures/new.mjs'))
  const result = await run(root)
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('skipped plugin/fixtures/new.mjs')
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
  // The real package manager must resolve the script from the toolkit directory.
  const result = await run(root, [], {}, true)
  expect(result.status, result.stderr).toBe(1)
  expect(result.stdout).toContain('quality:changed')
  expect(result.stdout).toContain('plugin/new.js: complexity')
  // The child is ended after 60 s by its own bound; the test must outlive it, or a slow machine
  // leaves the child running and hides its answer.
}, 90_000)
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

it.each(['--assume-unchanged', '--skip-worktree'])('checks working code hidden by %s without changing the real index', async (flag) => {
  const root = fixture({ 'plugin/old.mjs': 'export const value = 1\n' })
  git(root, 'update-index', flag, 'plugin/old.mjs')
  const before = readFileSync(join(root, '.git/index'))
  write(root, 'plugin/old.mjs', violation(11))
  const result = await run(root)
  expect(result.status, result.stderr).toBe(1)
  expect(readFileSync(join(root, '.git/index'))).toEqual(before)
})
it('feature branch at a merge contained in develop checks zero files', async () => {
  const root = fixture(); git(root, 'checkout', '-qb', 'feature')
  write(root, 'plugin/new.mjs', violation(11)); commit(root); git(root, 'checkout', '-q', 'develop')
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'merge', '--no-ff', '-qm', 'merge', 'feature')
  git(root, 'checkout', '-qb', 'review')
  const result = await run(root)
  expect(result.status, result.stdout).toBe(0); expect(result.stdout).toContain('0 files checked')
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
it.each(['plugin/fixtures/helper.mjs', 'toolkit/dist/output.mjs', 'plugin/new.cjs', 'toolkit/scripts/generated.js'])('honours ESLint global ignores for %s', async (file) => {
  const root = fixture(); write(root, file, oversized())
  const result = await run(root)
  expect(result.status, result.stdout + result.stderr).toBe(0)
  expect(result.stdout).toContain(`quality:changed skipped ${file} — Ignored by repository ESLint configuration.`)
  expect(result.stdout).toContain('0 files checked; 0 regressions; 1 files skipped')
})
it('rejects explicit any introduced into a previously compliant function', async () => {
  const root = fixture({ 'plugin/old.ts': 'function legacy(value: string) { return value }\n' })
  write(root, 'plugin/old.ts', 'function legacy(value: any) { return value }\n')
  expect((await run(root)).status).toBe(1)
})
it('rejects an added 41-line immediately-invoked function', async () => {
  const root = fixture()
  write(root, 'plugin/new.mjs', `(function () {\n${'console.log(1)\n'.repeat(39)}})()\n`)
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
it.each(['added', 'renamed', 'committed'])('checks extensionless Node shebang code: %s', async (mode) => {
  const text = '#!/usr/bin/env node\n' + oversized()
  const root = fixture(mode === 'renamed' ? { 'plugin/bin/old.mjs': text } : {})
  const base = git(root, 'rev-parse', 'HEAD')
  if (mode === 'renamed') {
    renameSync(join(root, 'plugin/bin/old.mjs'), join(root, 'plugin/bin/run-task'))
    write(root, 'plugin/bin/run-task', '#!/usr/bin/env node\n' + oversized('long', 45))
  } else write(root, 'plugin/bin/run-task', text)
  const args = mode === 'committed' ? ['--base', base, '--subject-ref', commit(root)] : []
  expect((await run(root, args)).status).toBe(1)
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
