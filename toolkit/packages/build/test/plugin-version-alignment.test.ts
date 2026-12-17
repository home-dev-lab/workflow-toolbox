import { existsSync } from 'node:fs'
// Unit: private temporary files plus the existing exact-argument Git index double.
import { git, mkdirSync, resetPrivateVersionFixture, cleanupPrivateVersionFixture, rmSync, runVersionHook, writeFileSync } from './helpers/version-guard-fixture.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as realFs from 'node:fs'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const CHECKER = join(REPO_ROOT, 'plugin/bin/lib/plugin-version-alignment.mjs')
const made: string[] = []
beforeEach(resetPrivateVersionFixture)

it('aligns actual private working bytes as well as the independent staged index', () => {
  const root = rootPluginRepo()
  write(root, '.claude-plugin/plugin.json', '{"version":"2.0.0"}\n')
  git(root, 'add', '.claude-plugin/plugin.json')
  expect(runHook(root, 'git commit -m x', 'align').stdout).toBe('')
  expect(JSON.parse(realFs.readFileSync(join(root, 'package.json'), 'utf8'))).toEqual({ version: '2.0.0' })
  expect(git(root, 'show', ':package.json')).toBe('{\n  "version": "2.0.0"\n}\n')
})

function write(root: string, file: string, body: string) {
  const target = join(root, file)
  mkdirSync(join(target, '..'), { recursive: true })
  writeFileSync(target, body)
}

function rootPluginRepo(options: { marketplace?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wt-version-'))
  made.push(root)
  git(root, 'init', '-q')
  write(root, '.claude-plugin/plugin.json', '{"version":"1.0.0"}\n')
  write(root, 'package.json', '{"version":"1.0.0"}\n')
  if (options.marketplace) {
    write(root, '.claude-plugin/marketplace.json', '{"plugins":[{"source":".","version":"1.0.0"}]}\n')
  }
  write(root, 'bin/thing.mjs', '// one\n')
  git(root, 'add', '.')
  git(root, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'base')
  return root
}

function singleCarrierRepo() {
  const root = mkdtempSync(join(tmpdir(), 'wt-version-'))
  made.push(root)
  git(root, 'init', '-q')
  write(root, 'plugin/.claude-plugin/plugin.json', '{"version":"1.0.0"}\n')
  write(root, 'plugin/bin/thing.mjs', '// one\n')
  git(root, 'add', '.')
  git(root, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'base')
  return root
}

function runHook(cwd: string, command = 'git commit -m x', mode?: string, payload: Record<string, unknown> | string = {}, extraEnv: NodeJS.ProcessEnv = {}) {
  const input = typeof payload === 'string' ? payload : JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd, tool_input: { command }, ...payload })
  const result = runVersionHook(cwd, input, { WT_VERSION_GUARD_MODE: mode, ...extraEnv })
  if (result.stdout) expect(JSON.parse(result.stdout).hookSpecificOutput.hookEventName).toBe('PreToolUse')
  return result
}

describe('plugin version alignment guard', () => {
  it('ships one shared checker for both hook adapters', () => {
    expect(existsSync(CHECKER), 'plugin version alignment checker must be shipped').toBe(true)
  })

  it('is silent for a non-plugin commit and an aligned root-layout pair', () => {
    const root = rootPluginRepo()
    write(root, 'README.md', 'change\n')
    git(root, 'add', 'README.md')
    expect(runHook(root).stdout).toBe('')
    git(root, 'reset', '-q')
    write(root, 'bin/thing.mjs', '// two\n')
    git(root, 'add', 'bin/thing.mjs')
    expect(runHook(root).stdout).toBe('')
  })

  it('refuses a divergent root-layout pair with both files and versions in the remedy', () => {
    const root = rootPluginRepo()
    write(root, '.claude-plugin/plugin.json', '{"version":"2.0.0"}\n')
    git(root, 'add', '.claude-plugin/plugin.json')
    const result = runHook(root)
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason).toContain('stage them, then rerun git commit')
    expect(result.stdout).toContain('permissionDecision')
    expect(result.stdout).toContain('.claude-plugin/plugin.json')
    expect(result.stdout).toContain('package.json')
    expect(result.stdout).toContain('2.0.0')
    expect(result.stdout).toContain('1.0.0')
  })

})

describe('plugin version alignment modes', () => {
  it('align mode writes and stages the highest root-layout version, then allows the commit', () => {
    const root = rootPluginRepo()
    write(root, '.claude-plugin/plugin.json', '{"version":"2.0.0"}\n')
    git(root, 'add', '.claude-plugin/plugin.json')
    const result = runHook(root, 'git commit -m x', 'align')
    expect(result.stdout).toBe('')
    expect(git(root, 'show', ':package.json')).toContain('2.0.0')
  })

  it('is silent for this repository layout with one carrier', () => {
    const root = singleCarrierRepo()
    write(root, 'plugin/bin/thing.mjs', '// two\n')
    git(root, 'add', 'plugin/bin/thing.mjs')
    expect(runHook(root).stdout).toBe('')
  })

  it('refuses a divergent marketplace entry with its exact entry in the remedy', () => {
    const root = rootPluginRepo({ marketplace: true })
    write(root, '.claude-plugin/marketplace.json', '{"plugins":[{"source":".","version":"2.0.0"}]}\n')
    git(root, 'add', '.claude-plugin/marketplace.json')
    const result = runHook(root)
    expect(result.stdout).toContain('permissionDecision')
    expect(result.stdout).toContain('.claude-plugin/marketplace.json#plugins[0]')
    expect(result.stdout).toContain('2.0.0')
    expect(result.stdout).toContain('1.0.0')
  })

  it('is silent when a heredoc only mentions git commit', () => {
    const root = rootPluginRepo()
    write(root, '.claude-plugin/plugin.json', '{"version":"2.0.0"}\n')
    git(root, 'add', '.claude-plugin/plugin.json')
    expect(runHook(root, "cat <<'EOF'\ngit commit -m x\nEOF").stdout).toBe('')
  })

})

describe('plugin version alignment eligibility', () => {
  it('preserves eligibility, observe mode, and fail-open behavior', () => {
    const root = rootPluginRepo()
    write(root, '.claude-plugin/plugin.json', '{"version":"2.0.0"}\n')
    git(root, 'add', '.claude-plugin/plugin.json')
    for (const payload of [{ tool_name: 'Read' }, { hook_event_name: 'PostToolUse' }, { agent_id: 'child' }, { tool_input: {} }]) {
      expect(runHook(root, 'git commit -m x', undefined, payload).stdout).toBe('')
    }
    expect(runHook(root, 'git status').stdout).toBe('')
    expect(runHook(root, 'git commit -m x', undefined, {}, { WT_GUARD_MODE: 'observe' }).stdout).toBe('')
    const invalid = runHook(root, undefined, undefined, '{')
    expect(invalid.status).toBe(0)
    expect(invalid.stdout).toBe('')
    expect(invalid.stderr).toContain('FAILED OPEN')
    const outside = mkdtempSync(join(tmpdir(), 'wt-version-nonrepo-'))
    made.push(outside)
    const nonrepo = runHook(outside)
    expect(nonrepo.status).toBe(0)
    expect(nonrepo.stdout).toBe('')
    expect(nonrepo.stderr).toContain('FAILED OPEN')
  })
})

afterEach(() => {
  for (const root of made.splice(0)) rmSync(root, { recursive: true, force: true })
})
afterEach(cleanupPrivateVersionFixture)
