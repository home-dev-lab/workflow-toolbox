// integration: Git's staged-object format and the real hook entry must agree with the unit index fixtures.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { it, expect } from 'vitest'
import { sealedPluginCliEnv } from './sealed-plugin-cli-env.js'

const plugin = fileURLToPath(new URL('../../../../../plugin', import.meta.url))

function repository() {
  const root = mkdtempSync(join(tmpdir(), 'git-guard-contract-'))
  const env = sealedPluginCliEnv(root, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' })
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: root, env, encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    return result.stdout
  }
  git('init', '-q', '-b', 'main')
  mkdirSync(join(root, '.claude-plugin'))
  writeFileSync(join(root, '.claude-plugin/plugin.json'), '{"version":"2.0.0"}\n')
  writeFileSync(join(root, 'package.json'), '{"version":"1.0.0"}\n')
  git('add', '.')
  return { root, env, git }
}

it('the real version hook reads staged JSON, denies divergence, and aligns carriers', () => {
  const f = repository()
  try {
    const run = (mode?: string) => spawnSync(process.execPath, [join(plugin, 'bin/wt-version-guard-hook.mjs')], {
      cwd: f.root, env: { ...f.env, WT_VERSION_GUARD_MODE: mode }, encoding: 'utf8',
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: f.root, tool_input: { command: 'git commit -m fixture' } }),
    })
    const denied = run()
    expect(denied.status).toBe(0)
    expect(JSON.parse(denied.stdout).hookSpecificOutput).toEqual({ hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: 'Versions diverged for .: .claude-plugin/plugin.json is "2.0.0"; package.json is "1.0.0".\nSet every carrier to "2.0.0", stage them, then rerun git commit.' })
    expect(run('align').stdout).toBe('')
    expect(f.git('show', ':package.json')).toBe('{\n  "version": "2.0.0"\n}\n')
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

it('the real release hook warns for a staged plugin path and silences with its changelog', () => {
  const f = repository()
  try {
    f.git('reset', '-q')
    mkdirSync(join(f.root, 'plugin/.claude-plugin'), { recursive: true })
    mkdirSync(join(f.root, 'plugin/bin'))
    writeFileSync(join(f.root, 'plugin/.claude-plugin/plugin.json'), '{"version":"0.1.0"}')
    writeFileSync(join(f.root, 'plugin/bin/thing.mjs'), '// fixture\n')
    f.git('add', 'plugin/bin/thing.mjs')
    const run = () => spawnSync(process.execPath, [join(plugin, 'bin/wt-plugin-release-record-guard-hook.mjs')], {
      cwd: f.root, env: f.env, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: f.root, tool_input: { command: 'git commit -m fixture' } }),
    })
    const warned = run()
    expect(warned.status).toBe(0)
    expect(JSON.parse(warned.stdout).hookSpecificOutput.additionalContext).toContain('neither the version nor the changelog')
    writeFileSync(join(f.root, 'plugin/CHANGELOG.md'), '# Changelog\n')
    f.git('add', 'plugin/CHANGELOG.md')
    expect(run().stdout).toBe('')
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})
