// Integration: native CLI activation through symlinks and a versioned plugin cache is the behavior under test.
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
