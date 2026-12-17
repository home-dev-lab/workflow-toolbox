import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { expect, it } from 'vitest'

const CHILD_BUDGET_MS = 60_000
const CLEANUP_HEADROOM_MS = 5_000

function remainingBudget(deadline: number) {
  const remaining = Math.ceil(deadline - performance.now())
  if (remaining <= 0) throw new Error('Installed launcher child deadline exhausted')
  return remaining
}

it('loads the canonical helper dependencies through an installed scripts-set launcher', () => {
  const deadline = performance.now() + CHILD_BUDGET_MS
  const root = mkdtempSync(join(tmpdir(), 'lane-adopted-'))
  const plugin = resolve(import.meta.dirname, '../../../../plugin')
  const config = join(root, 'config')
  const scripts = join(root, 'scripts')
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: config }
  try {
    mkdirSync(join(config, 'plugins'), { recursive: true })
    writeFileSync(join(config, 'plugins/installed_plugins.json'), JSON.stringify({ version: 2,
      plugins: { 'workflow-toolbox@fixture': [{ scope: 'user', installPath: plugin, version: '0.0.0' }] } }))
    const installed = spawnSync(process.execPath, [join(plugin, 'skills/adopt/scripts/install.mjs'), '--set', 'scripts', '--install', '--dir', scripts],
      { env, encoding: 'utf8', timeout: remainingBudget(deadline), killSignal: 'SIGKILL' })
    expect(installed.error).toBeUndefined()
    expect(installed.status, installed.stderr).toBe(0)
    const help = spawnSync(process.execPath, [join(scripts, 'wt-lane.mjs'), '--help'],
      { env, encoding: 'utf8', timeout: remainingBudget(deadline), killSignal: 'SIGKILL' })
    expect(help.error).toBeUndefined()
    expect(help.stderr).not.toContain('ERR_MODULE_NOT_FOUND')
    expect(help.status, help.stderr).toBe(0)
    expect(help.stdout).toContain('Usage: node wt-lane.mjs --dir')
    expect(`${help.stdout}${help.stderr}`).not.toContain('plugin not found')
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}, CHILD_BUDGET_MS + CLEANUP_HEADROOM_MS)
