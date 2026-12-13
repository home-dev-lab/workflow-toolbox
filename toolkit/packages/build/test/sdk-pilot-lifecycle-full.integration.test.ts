// integration: the real Git and SDK registration adapters must create durable lifecycle receipts.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'
// @ts-expect-error runtime lifecycle server
import { createLifecycleServer } from '../../../../plugin/bin/lib/sdk-pilot-lifecycle-server.mjs'

it('registers the real route-finding handler and persists its complete routed-card receipt', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lifecycle-contract-'))
  try {
    const worktree = join(root, 'worktree'); mkdirSync(worktree)
    const env = sealedPluginCliEnv(root, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' })
    expect(spawnSync('git', ['init', '-q'], { cwd: root, env }).status).toBe(0)
    writeFileSync(join(root, '.gitignore'), '.claude/reports/\n')
    const server = createLifecycleServer({ worktree, archiveRoot: root, route: 'FULL', models: {}, cardId: 'fixture', sessionTag: 'fixture', rules: [],
      boardContract: { boardId: 'fixture-board' }, routeFinding: async () => ({ id: 'fixture-routed', title: 'Fixture follow-up', dependencyVerified: true }) })
    const result = await server.instance._registeredTools.route_finding.handler({ title: 'Fixture follow-up', l4Reason: 'different subsystem: fixture reporting', risk: 'P1', effort: 'S' })
    expect(result.content[0].text).toBe('routed card fixture-routed — Fixture follow-up')
    expect(server.state()).toMatchObject({ phase: 'discovery', partial: null })
    expect(JSON.parse(readFileSync(join(worktree, '.lane/lifecycle.json'), 'utf8')).routed_cards).toEqual([
      { id: 'fixture-routed', title: 'Fixture follow-up', l4Reason: 'different subsystem: fixture reporting', dependencyVerified: true },
    ])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('reports fixture commit stderr immediately when the initial commit fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'lifecycle-invalid-date-'))
  try {
    const env = sealedPluginCliEnv(root, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_DATE: 'not-a-git-date' })
    expect(spawnSync('git', ['init', '-q'], { cwd: root, env }).status).toBe(0)
    const result = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '--allow-empty', '-qm', 'base'], { cwd: root, env, encoding: 'utf8' })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('fatal: invalid date format: not-a-git-date')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
