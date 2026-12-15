// integration: proves the real process adapter records numeric failures and signal termination through the unchanged CLI entry.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'

const script = fileURLToPath(new URL('../../../../plugin/bin/wt-run-gate.mjs', import.meta.url))
it('records a child exit 3 and a killed child distinctly, preserving the CLI status', () => {
  const root = mkdtempSync(join(tmpdir(), 'gate-cli-contract-'))
  try {
    const run = (name: string, source: string) => spawnSync(process.execPath, [script, '--name', name, '--out-dir', root, '--', process.execPath, '-e', source], {
      cwd: root, encoding: 'utf8', env: sealedPluginCliEnv(root),
    })
    const failed = run('failure', 'console.log("owned output"); process.exit(3)')
    expect(failed.status).toBe(3)
    expect(readFileSync(join(root, 'failure.exit'), 'utf8')).toBe('3\n')
    expect(readFileSync(join(root, 'failure.log'), 'utf8')).toBe('owned output\n')
    if (process.platform === 'win32') return
    const signalled = run('signal', 'process.kill(process.pid, "SIGTERM")')
    expect(signalled.status).toBe(1)
    expect(readFileSync(join(root, 'signal.exit'), 'utf8')).toBe('SIGNAL SIGTERM\n')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('the default Git and filesystem adapters record and check an unchanged committed tree', () => {
  const root = mkdtempSync(join(tmpdir(), 'gate-git-contract-'))
  const state = mkdtempSync(join(tmpdir(), 'gate-state-contract-'))
  try {
    const env = sealedPluginCliEnv(state, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', WT_GUARD_JOURNAL_DIR: state })
    const git = (...args: string[]) => spawnSync('git', args, { cwd: root, env, encoding: 'utf8' })
    expect(git('init', '-q', '-b', 'main').status).toBe(0)
    writeFileSync(join(root, 'fixture.txt'), 'literal committed bytes\n')
    expect(git('add', '.').status).toBe(0)
    expect(git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture').status).toBe(0)
    const recorded = spawnSync(process.execPath, [script, '--record', 'test', '--', process.execPath, '-e', 'process.exit(0)'], { cwd: root, env, encoding: 'utf8' })
    expect(recorded.status, recorded.stderr).toBe(0)
    expect(recorded.stdout).toMatch(/tree=main@[0-9a-f]{7,}/)
    const checked = spawnSync(process.execPath, [script, '--check', root, '--gate', 'test'], { cwd: root, env, encoding: 'utf8' })
    expect(checked.status, checked.stderr).toBe(0)
    expect(checked.stdout).toMatch(/^test: green [0-9a-f]{64} /)
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(state, { recursive: true, force: true }) }
})
