// Integration: native CLI activation through symlinks and a versioned plugin cache is the behavior under test.
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from '../../test-support/bounded-hook-spawn.mjs'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { isolateOpencodeAdmission } from '../../packages/build/test/helpers/sealed-plugin-cli-env.js'

isolateOpencodeAdmission()
let root: string
let cachedPluginRoot: string
// Every child gets an owned HOME and CLAUDE_CONFIG_DIR, spelled where the spawn can see them (adopt-spawn-isolation).
const isolatedEnv = (dir: string) => ({ HOME: join(dir, 'home'), CLAUDE_CONFIG_DIR: join(dir, 'config'),
  XDG_STATE_HOME: join(dir, 'state'), WT_GUARD_JOURNAL_DIR: join(dir, 'journal'), WT_SUITE_LOCK_DIR: join(dir, 'lock'),
  WT_SUITE_LOCK_BROKER: '' })
const pluginRoot = join(import.meta.dirname, '../../../plugin')
const entrypoints = [
  { file: 'wt-actionable-snapshot-producer-hook.mjs', input: '{"hook_event_name":"Other"}' },
  { file: 'wt-actionable-snapshot-refresh.mjs', args: ['--help'], output: 'Usage:' },
  { file: 'wt-adopt-check-hook.mjs', input: '{"hook_event_name":"Other"}' },
  { file: 'wt-check-commit-signatures-hook.mjs', input: '{}' },
  { file: 'wt-lane-probe.mjs', args: ['--help'], output: 'wt-lane-probe' },
  { file: 'wt-lane.mjs', args: ['--help'], output: 'Usage:' },
  { file: 'wt-observe.mjs', args: ['--help'], output: 'usage: wt-observe' },
  { file: 'wt-opencode-verify.mjs', args: ['--help'], output: 'Usage:' },
  { file: 'wt-report-findings-check.mjs', args: ['--help'], output: 'wt-report-findings-check' },
  { file: 'wt-suite-lock.mjs', args: ['status'], output: 'suite lock' },
  { file: 'wt-verifier-cli-guard-hook.mjs', input: '{}' },
]

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'wt-plugin-cache-'))
  cachedPluginRoot = join(root, 'workflow-toolbox', '0.0.0')
  mkdirSync(cachedPluginRoot, { recursive: true })
  cpSync(pluginRoot, cachedPluginRoot, { recursive: true })
})
afterAll(() => { rmSync(root, { recursive: true, force: true }) })

function expectSignerImportOnly() {
  const signer = join(pluginRoot, 'bin/lib/host/wt-ssh-sign-retry.mjs')
  for (const option of ['-e', '-p']) {
    const result = spawnSync(process.execPath, [option, `import(${JSON.stringify(pathToFileURL(signer).href)})`, signer],
      { encoding: 'utf8', env: isolatedEnv(root) })
    expect(result.status, `${option}: ${result.stderr}`).toBe(0)
    expect(result.stderr).toBe('')
  }
}

it.skipIf(process.platform === 'win32')('distinguishes real Node entry modes in one process table', () => {
  const entry = join(root, 'entry.mjs')
  const link = join(root, 'entry-link.mjs')
  const importer = join(root, 'importer.mjs')
  const helper = pathToFileURL(join(pluginRoot, 'bin/lib/host/entry-guard.mjs')).href
  writeFileSync(entry, `import { isInvokedDirectly } from ${JSON.stringify(helper)};
console.log('ENTRY=' + JSON.stringify([isInvokedDirectly(import.meta.url),
isInvokedDirectly(import.meta.url, ${JSON.stringify(entry)})]));`)
  symlinkSync(entry, link)
  const code = `await import(${JSON.stringify(pathToFileURL(entry).href)})`
  writeFileSync(importer, code)
  const rows = [
    { mode: 'file', args: [entry], direct: true },
    { mode: 'symlink', args: [link], direct: true },
    { mode: 'entry preload', args: ['--import', pathToFileURL(entry).href, entry], direct: true },
    { mode: 'eval without argument', args: ['-e', code], direct: false },
    { mode: 'eval with argument', args: ['-e', code, entry], direct: false },
    { mode: 'print with argument', args: ['-p', `import(${JSON.stringify(pathToFileURL(entry).href)})`, entry], direct: false },
    { mode: 'stdin', args: ['--input-type=module', '-'], input: code, direct: false },
    { mode: 'importer preload', args: ['--import', pathToFileURL(importer).href, entry], direct: true },
  ]
  const actual = rows.map(({ mode, args, input }) => {
    const result = spawnSync(process.execPath, args, { encoding: 'utf8', input, env: isolatedEnv(root) })
    expect(result.status, `${mode}: ${result.stderr}`).toBe(0)
    return { mode, answer: result.stdout.split('\n').find((line) => line.startsWith('ENTRY=')) }
  })
  expect(actual).toEqual(rows.map(({ mode, direct }) => ({ mode, answer: `ENTRY=${JSON.stringify([direct, true])}` })))
  expectSignerImportOnly()
})

it.skipIf(process.platform === 'win32').each([
  ['wt-report-findings-check.mjs', '--help', 'wt-report-findings-check'],
  ['wt-suite-lock.mjs', 'status', 'suite lock'],
])('runs %s invoked through a symlink', (file, arg, output) => {
  const link = join(root, file)
  symlinkSync(join(pluginRoot, 'bin', file), link)
  const result = spawnSync(process.execPath, [link, arg], { encoding: 'utf8', env: isolatedEnv(root) })
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain(output)
})

it('runs the toolkit/bin copy of wt-observe.mjs directly', () => {
  const result = spawnSync(process.execPath, [join(import.meta.dirname, '../../bin/wt-observe.mjs'), '--help'], { encoding: 'utf8', env: isolatedEnv(root) })
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('usage: wt-observe')
})

it.each(entrypoints)('runs $file from a versioned plugin cache layout', ({ file, args = [], input, output }) => {
  const result = spawnSync(process.execPath, [join(cachedPluginRoot, 'bin', file), ...args], { encoding: 'utf8', input, env: isolatedEnv(root) })
  expect(result.status, result.stderr).toBe(0)
  if (output) expect(result.stdout).toContain(output)
})
