// Integration: proves CLI-written release records are accepted by the real Git-index release guard.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'

const cli = new URL('../../../../plugin/bin/wt-changelog-entry.mjs', import.meta.url)
const hook = new URL('../../../../plugin/bin/wt-plugin-release-record-guard-hook.mjs', import.meta.url)

it('accepts the CLI changelog and changeset through the real index guard', () => {
  const root = mkdtempSync(join(tmpdir(), 'changelog-contract-'))
  const env = sealedPluginCliEnv(root)
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', ...args], { cwd: root, env, encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
  }
  try {
    git('init', '-q')
    for (const [file, body] of Object.entries(contractFiles)) {
      mkdirSync(join(root, file, '..'), { recursive: true }); writeFileSync(join(root, file), body)
    }
    git('add', '.'); git('commit', '-qm', 'base')
    const result = spawnSync(process.execPath, [fileURLToPath(cli), '--summary', 'Add deterministic release records', '--section', 'Added', '--paths', 'plugin/bin/new.mjs,toolkit/packages/public/src/index.ts'], { cwd: root, env, encoding: 'utf8' })
    expect(result).toMatchObject({ status: 0, stdout: 'wrote plugin/CHANGELOG.md; created 1 changeset(s)\n', stderr: '' })
    expect(readFileSync(join(root, 'toolkit/.changeset/changelog-add-deterministic-release-records-wt-public.md'), 'utf8')).toBe("---\n'@wt/public': patch\n---\n\nAdd deterministic release records\n")
    git('add', '.')
    const guard = spawnSync(process.execPath, [fileURLToPath(hook)], { cwd: root, env, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: root, tool_input: { command: 'git commit -m x' } }) })
    expect(guard.stdout).not.toContain('hookSpecificOutput')
    expect(guard.status).toBe(0)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

const contractFiles = {
  'plugin/.claude-plugin/plugin.json': '{"version":"0.1.0"}\n',
  'plugin/CHANGELOG.md': '# Changelog\n\n## [Unreleased]\n\n### Added\n\n### Changed\n\n### Fixed\n',
  'toolkit/.changeset/config.json': '{"ignore":[]}\n',
  'toolkit/packages/public/package.json': '{"name":"@wt/public","publishConfig":{"access":"public"}}\n',
  'toolkit/packages/public/src/index.ts': 'export const publicValue = 1\n',
}
