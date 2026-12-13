// integration: real Git object validation and the CLI argv entry must agree with receipt verification.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'

it('freezes and verifies a real repository through both CLI routes', () => {
  const root = mkdtempSync(join(tmpdir(), 'fidelity-entry-'))
  try {
    const repo = join(root, 'repo'), bundle = join(root, 'bundle')
    mkdirSync(join(repo, '.lane'), { recursive: true })
    writeFileSync(join(repo, '.lane/pilot-report.md'), '## Implemented\n- receipt\n')
    const env = sealedPluginCliEnv(root, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' })
    const git = (...args: string[]) => spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8', env })
    for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base']]) {
      const result = git(...args); expect(result.status, result.stderr).toBe(0)
    }
    const head = git('rev-parse', 'HEAD').stdout.trim()
    const cli = resolve(import.meta.dirname, '../../../../plugin/bin/wt-pilot-fidelity.mjs')
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env })
    const frozen = run('freeze', '--root', repo, '--out-dir', bundle, '--card', 'fixture', '--session', 'fixture-session', '--base', head, '--head', head, '--file', '.lane/pilot-report.md')
    expect(frozen.status, frozen.stderr).toBe(0)
    expect(frozen.stdout).toContain('FROZEN card=fixture session=fixture-session files=1')
    const verified = run('verify', '--root', repo, '--dir', bundle, '--require-same-tree', '--require-head')
    expect(verified.status, verified.stderr).toBe(0)
    expect(verified.stdout).toContain('VERIFIED card=fixture session=fixture-session files=1')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
