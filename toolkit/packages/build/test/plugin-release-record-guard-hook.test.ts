// The plugin's half of an invariant the published PACKAGES already enforce: a change under
// `plugin/` must carry its version bump and changelog entry, or adopters receive nothing.
//
// Measured 2026-08-27: a plugin hook fix was merged to main and pushed with neither. The version
// gates what adopters get, so the fix reached `main` and reached no one — found hours later, by
// accident. The same omission on a package would have gone red at commit time via changeset-gate.
//
// Unit: filesystem operations use case-owned private temporary roots. The existing Git
// index double checks exact production argv, cwd and options without launching a process.

import { mkdirSync, writeFileSync, rmSync, git, resetPrivateVersionFixture, cleanupPrivateVersionFixture, runVersionHook } from './helpers/version-guard-fixture.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { deepStrictEqual } from 'node:assert'
import * as realFs from 'node:fs'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const HOOK = join(REPO_ROOT, 'plugin/bin/wt-plugin-release-record-guard-hook.mjs')

beforeEach(resetPrivateVersionFixture)

it('uses real private files and persists the release warning through the original entry', () => {
  const root = pluginRepo()
  write(root, 'plugin/bin/thing.mjs', '// native warning\n')
  git(root, 'add', 'plugin/bin/thing.mjs')
  expect(realFs.readFileSync(join(root, 'plugin/bin/thing.mjs'), 'utf8')).toBe('// native warning\n')
  const journal = join(root, 'journal')
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: root, tool_input: { command: 'git commit -m x' } })
  expect(runVersionHook(root, input, { WT_GUARD_JOURNAL_DIR: journal }, 'wt-plugin-release-record-guard-hook.mjs').stdout).toContain('hookSpecificOutput')
  const names = realFs.readdirSync(journal)
  expect(names).toEqual(['2027-W02.ndjson'])
  const event = JSON.parse(realFs.readFileSync(join(journal, names[0]!), 'utf8'))
  expect(event.guard).toBe('wt-plugin-release-record-guard-hook.mjs')
  expect(event.decision).toBe('warned')
})

// The old call sites retain the whole entry contract, but no child is started.
function spawnSync(program: string, args: string[], options: { cwd: string; input: string; encoding: string }) {
  deepStrictEqual(program, process.execPath)
  deepStrictEqual(args, [HOOK])
  deepStrictEqual(options.encoding, 'utf8')
  return runVersionHook(options.cwd, options.input, {}, 'wt-plugin-release-record-guard-hook.mjs')
}

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
afterEach(cleanupPrivateVersionFixture)

function write(root: string, rel: string, body: string) {
  const abs = join(root, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, body)
}

/** A repo that OWNS a plugin manifest, i.e. one the guard is scoped to. */
function pluginRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'wt-relrec-'))
  made.push(root)
  git(root, 'init', '-q')
  write(root, 'plugin/.claude-plugin/plugin.json', JSON.stringify({ version: '0.1.0' }))
  write(root, 'plugin/CHANGELOG.md', '# Changelog\n')
  write(root, 'plugin/bin/thing.mjs', '// v1\n')
  write(root, 'toolkit/quality-baseline.json', JSON.stringify({ releaseTag: 'workflow-toolbox--v0.1.0', metrics: { fileLines: { value: 10 } } }))
  git(root, 'add', '.')
  git(root, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'base')
  git(root, 'tag', 'workflow-toolbox--v0.1.0')
  return root
}

function run(cwd: string, command = 'git commit -m x') {
  const res = runVersionHook(cwd, JSON.stringify({
    hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd, tool_input: { command },
  }), {}, 'wt-plugin-release-record-guard-hook.mjs')
  return {
    // WARN-ONLY by design: this guard must never emit a deny decision.
    warned: res.stdout.includes('hookSpecificOutput'),
    denied: res.stdout.includes('"deny"'),
    stdout: res.stdout,
    status: res.status,
  }
}

describe('wt-plugin-release-record-guard-hook', () => {
  it('refuses a release commit without a newly staged Quality section', () => {
    const root = pluginRepo()
    write(root, 'plugin/CHANGELOG.md', '# Changelog\n\n## [0.2.0]\n\n### Fixed\n- fix\n')
    git(root, 'add', 'plugin/CHANGELOG.md')
    const result = run(root, 'git commit -m "release: 0.2.0"')
    expect(result.denied).toBe(true)
    expect(result.stdout).toContain('pnpm quality:delta')
    // The delta reads the coverage artifact, so the refusal must order a fresh coverage run first.
    expect(result.stdout).toMatch(/pnpm quality:coverage[^\n]*before[^\n]*pnpm quality:delta/)
  })

  it('refuses a release commit when no ratchet improved', () => {
    const root = pluginRepo()
    write(root, 'plugin/CHANGELOG.md', '# Changelog\n\n## [0.2.0]\n\n### Quality\n| judge | before | after |\n')
    git(root, 'add', 'plugin/CHANGELOG.md', 'toolkit/quality-baseline.json')
    const result = run(root, 'git commit -m "release: 0.2.0"')
    expect(result.denied).toBe(true)
    expect(result.stdout).toContain('no quality ratchet decreased')
    expect(result.stdout).toContain('pnpm quality:baseline')
  })

  it('accepts a release when one ratchet improved or the documented escape is present', () => {
    const root = pluginRepo()
    write(root, 'plugin/CHANGELOG.md', '# Changelog\n\n## [0.2.0]\n\n### Quality\n| judge | before | after |\n')
    write(root, 'toolkit/quality-baseline.json', JSON.stringify({ releaseTag: 'workflow-toolbox--v0.2.0', metrics: { fileLines: { value: 9 } } }))
    git(root, 'add', 'plugin/CHANGELOG.md', 'toolkit/quality-baseline.json')
    expect(run(root, 'git commit -m "release: 0.2.0"').denied).toBe(false)

    write(root, 'toolkit/quality-baseline.json', JSON.stringify({ releaseTag: 'workflow-toolbox--v0.1.0', metrics: { fileLines: { value: 10 } } }))
    git(root, 'add', 'toolkit/quality-baseline.json')
    expect(run(root, 'git commit -m "release: 0.2.0\n\ngates: quality-skipped — urgent"').denied).toBe(false)
  })
})

describe('wt-plugin-release-record-guard-hook staged changes', () => {
  // THE case. A broken guard most plausibly fails by staying silent here, so this is the row that
  // has to be red under mutation for any of the others to mean anything.
  it('warns when a plugin change is staged with neither the version nor the changelog', () => {
    const root = pluginRepo()
    write(root, 'plugin/bin/thing.mjs', '// v2\n')
    git(root, 'add', 'plugin/bin/thing.mjs')
    const r = run(root)
    expect(r.warned, 'a plugin change with no release record must warn').toBe(true)
    expect(r.denied, 'this guard is warn-only and must never deny').toBe(false)
  })

  it('is silent when the version bump is staged alongside', () => {
    const root = pluginRepo()
    write(root, 'plugin/bin/thing.mjs', '// v2\n')
    write(root, 'plugin/.claude-plugin/plugin.json', JSON.stringify({ version: '0.2.0' }))
    git(root, 'add', 'plugin/bin/thing.mjs', 'plugin/.claude-plugin/plugin.json')
    expect(run(root).warned).toBe(false)
  })

  it('is silent when the changelog entry is staged alongside', () => {
    const root = pluginRepo()
    write(root, 'plugin/bin/thing.mjs', '// v2\n')
    write(root, 'plugin/CHANGELOG.md', '# Changelog\n\n## [0.2.0]\n')
    git(root, 'add', 'plugin/bin/thing.mjs', 'plugin/CHANGELOG.md')
    expect(run(root).warned).toBe(false)
  })

  it('is silent when nothing under plugin/ is staged', () => {
    const root = pluginRepo()
    write(root, 'README.md', 'hello\n')
    git(root, 'add', 'README.md')
    expect(run(root).warned).toBe(false)
  })
})

describe('wt-plugin-release-record-guard-hook scope', () => {
  // Scope. Without this the guard would fire in every unrelated project on the machine that
  // happens to have a `plugin/` directory.
  it('is silent in a repository that owns no plugin manifest', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-relrec-bare-'))
    made.push(root)
    git(root, 'init', '-q')
    write(root, 'plugin/bin/thing.mjs', '// v1\n')
    git(root, 'add', '.')
    expect(run(root).warned).toBe(false)
  })

  it('is silent for a command that is not a git commit', () => {
    const root = pluginRepo()
    write(root, 'plugin/bin/thing.mjs', '// v2\n')
    git(root, 'add', 'plugin/bin/thing.mjs')
    expect(run(root, 'ls -la plugin/').warned).toBe(false)
  })
})

describe('wt-plugin-release-record-guard-hook branches', () => {
  // Branch wording. `no-publish-from-branches.md`: a branch never bumps the version — the bump
  // happens on `main` at push time, and a branch's changelog entry carries no version heading.
  // The remedy text must match that, or it tells the committer to do the forbidden thing.
  it('on a branch, the remedy asks only for a changelog entry — never a version bump', () => {
    const root = pluginRepo()
    git(root, 'checkout', '-q', '-b', 'card/some-work')
    write(root, 'plugin/bin/thing.mjs', '// v2\n')
    git(root, 'add', 'plugin/bin/thing.mjs')
    const r = run(root)
    expect(r.warned, 'a plugin change with no release record must still warn on a branch').toBe(true)
    expect(r.denied).toBe(false)
    expect(r.stdout).not.toContain('plugin.json   (version)')
    expect(r.stdout).toContain('## [Unreleased]')
    expect(r.stdout).toContain('main')
  })

  it('is silent on a branch when only the changelog entry is staged (no version bump)', () => {
    const root = pluginRepo()
    git(root, 'checkout', '-q', '-b', 'card/some-work')
    write(root, 'plugin/bin/thing.mjs', '// v2\n')
    write(root, 'plugin/CHANGELOG.md', '# Changelog\n\n## [Unreleased]\n\n- fixed thing\n')
    git(root, 'add', 'plugin/bin/thing.mjs', 'plugin/CHANGELOG.md')
    expect(run(root).warned).toBe(false)
  })
})

describe('wt-plugin-release-record-guard-hook fail-open', () => {
  // Fail-open is the contract for every guard here: a hook that throws must not block the tool.
  it('exits zero even when handed input it cannot use', () => {
    const root = pluginRepo()
    const res = spawnSync(process.execPath, [HOOK], { cwd: root, input: 'not json', encoding: 'utf8' })
    expect(res.status).toBe(0)
  })
})
