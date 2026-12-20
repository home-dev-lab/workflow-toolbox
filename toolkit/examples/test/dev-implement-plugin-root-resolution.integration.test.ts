// Real Bash parameter expansion and its Node command substitution are the contract the cleanup prompt hands to an agent shell.
//
// The unit twin (dev-implement-plugin-root-resolution.test.ts) proves the workflow emits exactly
// EMITTED_CLEANUP_EXPRESSION; this file proves that text RESOLVES in a real shell with CLAUDE_PLUGIN_ROOT,
// WT_PLUGIN_ROOT and HOME all unset (the Workflow-tool case), against a registry in a private temp directory.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { EMITTED_CLEANUP_EXPRESSION } from './dev-implement-cleanup-fixture.js'

const fixtureRoot = mkdtempSync(join(tmpdir(), 'wt-dev-implement-plugin-root-'))
const configDir = join(fixtureRoot, 'home', '.claude')
const pluginContentRoot = join(fixtureRoot, 'cache', 'workflow-toolbox', 'workflow-toolbox', '9.9.9')

beforeAll(() => {
  mkdirSync(join(configDir, 'plugins'), { recursive: true })
  mkdirSync(join(pluginContentRoot, 'bin'), { recursive: true })
  writeFileSync(join(pluginContentRoot, 'bin', 'wt-worktree-remove.mjs'), '// fixture\n')
  const plugins = { 'workflow-toolbox@workflow-toolbox': [{ scope: 'user', installPath: pluginContentRoot, version: '9.9.9' }] }
  writeFileSync(join(configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins }))
})
afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }))

it.skipIf(process.platform === 'win32')('the emitted fallback expression resolves to the fixture installPath with CLAUDE_PLUGIN_ROOT, WT_PLUGIN_ROOT and HOME all unset (the Workflow-tool case)', () => {
  // Only the node directory and the registry location: no plugin variable, no HOME, nothing else from the host.
  const env = { PATH: dirname(process.execPath), CLAUDE_CONFIG_DIR: configDir }
  // `set -e` makes the exit status load-bearing: bash does not abort on a failed substitution by default.
  const script = `set -e\nRESOLVED="${EMITTED_CLEANUP_EXPRESSION}"\nprintf '%s' "$RESOLVED"`
  const res = spawnSync('/bin/bash', ['-c', script], { env, encoding: 'utf8' })
  expect(res.status).toBe(0)
  expect(res.stdout.trim()).toBe(pluginContentRoot)
})
