// Integration: a small real Git repository exercises the CLI, parser and plugin-folder paths.
import { expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { runQualityFixture } from '../../../test-support/quality-changed-runner.mjs'

const toolkit = resolve(import.meta.dirname, '../../..')
function copyModule(from: string, to: string, seen = new Set<string>()) {
  if (seen.has(from)) return
  seen.add(from)
  mkdirSync(dirname(to), { recursive: true })
  cpSync(from, to)
  for (const [, relative = ''] of readFileSync(from, 'utf8').matchAll(/\bfrom\s+'(\.{1,2}\/[^']+)'/g)) {
    copyModule(resolve(dirname(from), relative), resolve(dirname(to), relative), seen)
  }
}
function git(root: string, ...args: string[]) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: { ...process.env, HOME: root,
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1' } })
}
function setup(root: string) {
  git(root, 'init', '-q', '-b', 'develop')
  copyModule(join(toolkit, 'scripts/quality-changed.mjs'), join(root, 'toolkit/scripts/quality-changed.mjs'))
  symlinkSync(join(toolkit, 'node_modules'), join(root, 'toolkit/node_modules'), 'junction')
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n')
  writeFileSync(join(root, 'toolkit/package.json'), '{}')
  git(root, 'add', '.')
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture')
  mkdirSync(join(root, 'plugin'))
}
it('integration: default off, warn and enforce judge changed plugin code and syntax failures', async () => {
  const root = mkdtempSync(join(tmpdir(), 'quality-scale-'))
  try {
    setup(root)
    writeFileSync(join(root, 'plugin/example.mjs'), `// complexity: Keeps the ordered protocol together\nfunction work(x) { ${'if (x) x++;'.repeat(21)} }`)
    const outputs = []
    for (const mode of ['off', 'warn', 'enforce']) {
      writeFileSync(join(root, 'toolkit/package.json'), JSON.stringify({ qualityRatchets: { codeScale: mode } }))
      outputs.push(await runQualityFixture(root, ['--base', 'HEAD'], process.env))
    }
    expect(outputs[0]!.stdout).not.toContain('code scale')
    expect(outputs[1]!.status).toBe(outputs[0]!.status)
    expect(outputs[1]!.stdout).toContain('quality: WARNING')
    expect(outputs[2]!.status).toBe(1)
    expect(outputs[2]!.stdout).toContain('plugin/example.mjs:2: cognitive complexity 21')
    writeFileSync(join(root, 'plugin/example.mjs'), 'function {')
    const invalid = await runQualityFixture(root, ['--base', 'HEAD'], process.env)
    expect(invalid.status).toBe(1)
    expect(invalid.stdout).toContain('not judged')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
it.each(['warn', 'enforce'])('integration: %s excludes deleted non-code but keeps deleted node scripts', async mode => {
  const root = mkdtempSync(join(tmpdir(), 'quality-scale-'))
  try {
    setup(root)
    writeFileSync(join(root, 'LICENSE'), 'Plain text license, not JavaScript.\n')
    writeFileSync(join(root, 'plugin/runner'), '#!/usr/bin/env node\nconsole.log("hello")\n')
    git(root, 'add', '.')
    git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base files')
    const base = git(root, 'rev-parse', 'HEAD').trim()
    rmSync(join(root, 'LICENSE'))
    rmSync(join(root, 'plugin/runner'))
    writeFileSync(join(root, 'toolkit/package.json'), JSON.stringify({ qualityRatchets: { codeScale: mode } }))
    const working = await runQualityFixture(root, ['--base', base], process.env)
    git(root, 'add', '.')
    git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'delete files')
    const committed = await runQualityFixture(root, ['--base', base, '--subject-ref', 'HEAD'], process.env)
    for (const result of [working, committed]) {
      expect(result.status).toBe(0)
      expect(result.stdout).toContain('quality:changed 1 files checked; 0 regressions; 0 files skipped')
      expect(result.stdout).not.toContain('LICENSE')
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})
it('integration: a project without toolkit/package.json is judged with the scale off', async () => {
  const root = mkdtempSync(join(tmpdir(), 'quality-scale-'))
  try {
    setup(root)
    rmSync(join(root, 'toolkit/package.json'))
    writeFileSync(join(root, 'plugin/example.mjs'), 'export const ready = true\n')
    const result = await runQualityFixture(root, ['--base', 'HEAD'], process.env)
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('quality:changed 1 files checked; 0 regressions')
    expect(result.stdout).not.toContain('code scale')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
