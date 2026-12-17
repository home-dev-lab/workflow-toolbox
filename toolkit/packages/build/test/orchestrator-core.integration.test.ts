// Real Git worktree configuration, installed SDK resolution, and the opt-in SDK permission boundary require native adapters.
import { execFileSync, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk'
import { prepareContextModeFixture } from './helpers/context-mode-fixture.js'
// @ts-expect-error shipped JavaScript module
import { createSdkJudge } from '../../../../plugin/bin/lib/orchestrator-judge.mjs'
// @ts-expect-error shipped JavaScript module
import { createWaveServer } from '../../../../plugin/bin/lib/wave-lifecycle-server.mjs'
// @ts-expect-error shipped JavaScript module
import { runOrchestrator } from '../../../../plugin/bin/lib/orchestrator-runner-core.mjs'

prepareContextModeFixture()
const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const CLI = join(ROOT, 'plugin/bin/wt-run-orchestrator.mjs')
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function repoFixture() {
  const root = mkdtempSync(join(tmpdir(), 'wt-orchestrator-native-')); roots.push(root)
  spawnSync('git', ['init', '-q', '-b', 'develop'], { cwd: root })
  spawnSync('git', ['config', 'user.email', 'fixture@example.invalid'], { cwd: root })
  spawnSync('git', ['config', 'user.name', 'Fixture'], { cwd: root })
  spawnSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: root })
  spawnSync('git', ['config', 'tag.gpgsign', 'false'], { cwd: root })
  writeFileSync(join(root, '.gitignore'), '.waves/\n.lane/\n')
  writeFileSync(join(root, 'base.txt'), 'base\n')
  spawnSync('git', ['add', '.'], { cwd: root }); spawnSync('git', ['commit', '-qm', 'base'], { cwd: root })
  const worktreesDir = join(root, '.waves'), report = join(worktreesDir, 'report.md')
  const options = { cards: ['1'], worktreesDir, report, base: 'develop', waveId: 'testwave', pilotTimeout: 60, cwd: root }
  const board = { getCard: async () => ({ id: '1', listName: 'Next', description: 'DoD: ship' }), moveCard: async () => {}, addComment: async () => {} }
  const runPilot = async ({ dir }: { dir: string }) => {
    mkdirSync(join(dir, '.lane'), { recursive: true })
    writeFileSync(join(dir, '.lane/pilot-report.md'), 'report\n')
    writeFileSync(join(dir, 'card-1.txt'), 'work\n')
    spawnSync('git', ['add', '.'], { cwd: dir }); spawnSync('git', ['commit', '-qm', 'card'], { cwd: dir })
    return { exitCode: 0, summary: {} }
  }
  const receipt = async (_worktree: string, cardDir: string) => {
    for (const name of ['typecheck', 'lint', 'test']) writeFileSync(join(cardDir, `${name}.log`), 'EXIT=0\n')
    return { typecheck: 0, lint: 0, test: 0 }
  }
  return { root, worktreesDir, report, options, board, runPilot, gates: receipt, install: async () => 0,
    git: execFileSync, reportCheck: async () => 0, fidelity: async () => 0,
    judge: async ({ row }: { row: { decision: string } }) => { row.decision = 'accepted' } }
}

function installedFixture(consent: boolean) {
  const f = repoFixture(), installed = join(f.root, 'installed-plugin'), configDir = join(f.root, 'config')
  cpSync(join(ROOT, 'plugin'), installed, { recursive: true }); mkdirSync(configDir)
  writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ env: consent ? { WT_EXECUTOR_LANE_CONSENT: 'true' } : {} }))
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: configDir, NODE_PATH: '', NPM_CONFIG_PREFIX: join(f.root, 'empty-global') }
  delete env.CLAUDE_PLUGIN_DATA; delete env.WT_AGENT_SDK_PATH
  return { ...f, installed, configDir, env }
}

it('prints the routing line before doing driver work', () => {
  const f = repoFixture(), configDir = join(f.root, 'config'); mkdirSync(configDir)
  writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ env: { WT_EXECUTOR_LANE_CONSENT: 'true' } }))
  const result = spawnSync(process.execPath, [CLI, '--cards', '1', '--base', 'main', '--worktrees-dir', f.worktreesDir, '--report', f.report], { cwd: f.root, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: configDir } })
  expect(result.stdout.split('\n')[0]).toMatch(/^wave=\S+ report=/)
})

it('resolves the SDK even when the installed profile has no lane consent', () => {
  const f = installedFixture(false)
  const result = spawnSync(process.execPath, [join(f.installed, 'bin/wt-run-orchestrator.mjs'), '--cards', '1', '--base', 'main', '--worktrees-dir', f.worktreesDir, '--report', f.report], { cwd: f.root, encoding: 'utf8', env: f.env })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('@anthropic-ai/claude-agent-sdk is not installed')
})

it('refuses a missing orchestrator SDK with one copy-pastable line', () => {
  const f = installedFixture(true)
  const result = spawnSync(process.execPath, [join(f.installed, 'bin/wt-run-orchestrator.mjs'), '--cards', '1', '--base', 'main', '--worktrees-dir', f.worktreesDir, '--report', f.report], { cwd: f.root, encoding: 'utf8', env: { ...f.env, NODE_NO_WARNINGS: '1' } })
  expect(result.status).toBe(1)
  expect(result.stderr.trim().split(/\r?\n/)).toEqual(["wt-run-orchestrator: @anthropic-ai/claude-agent-sdk is not installed; require >=0.3.280; run: npm install -g '@anthropic-ai/claude-agent-sdk@>=0.3.280'"])
  expect(result.stdout).toBe('')
})

it('resolves an external operator-selected SDK in an installed plugin tree', () => {
  const f = installedFixture(true), sdkRoot = mkdtempSync(join(tmpdir(), 'wt-orchestrator-sdk-'))
  roots.push(sdkRoot)
  const packageDir = join(sdkRoot, 'node_modules/@anthropic-ai/claude-agent-sdk')
  mkdirSync(packageDir, { recursive: true })
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-agent-sdk', version: '0.3.280', main: 'index.cjs' }))
  writeFileSync(join(packageDir, 'index.cjs'), 'module.exports = { query() {} }\n')
  const profile = join(f.root, 'bad-profile.json'); writeFileSync(profile, '{bad')
  const result = spawnSync(process.execPath, [join(f.installed, 'bin/wt-run-orchestrator.mjs'), '--cards', '1', '--base', 'main', '--worktrees-dir', f.worktreesDir, '--report', f.report, '--profile-env', profile], { cwd: f.root, encoding: 'utf8', env: { ...f.env, WT_AGENT_SDK_PATH: join(packageDir, 'index.cjs') } })
  expect(result.status).toBe(1)
  expect(result.stderr.trim().split(/\r?\n/)).toEqual([expect.stringContaining('wt-run-orchestrator: cannot read --profile-env')])
  expect(result.stderr).not.toContain('@anthropic-ai/claude-agent-sdk is not installed')
})

it('O1-1 lock: fences configured-remote pushes and fast-forwardable merges only in the card worktree', async () => {
  const f = repoFixture(), remote = mkdtempSync(join(tmpdir(), 'wt-remote-')); roots.push(remote)
  spawnSync('git', ['init', '--bare', '-q'], { cwd: remote }); spawnSync('git', ['remote', 'add', 'origin', remote], { cwd: f.root })
  expect(spawnSync('git', ['push', '-u', 'origin', 'develop'], { cwd: f.root }).status).toBe(0)
  const result = await runOrchestrator(f.options, f), worktree = result.rows[0].worktree
  writeFileSync(join(worktree, 'plain.txt'), 'plain\n'); spawnSync('git', ['add', '.'], { cwd: worktree })
  expect(spawnSync('git', ['commit', '-qm', 'plain'], { cwd: worktree }).status).toBe(0)
  for (const args of [['push', '--no-verify', 'origin', 'HEAD'], ['push', 'origin', 'HEAD']]) {
    const push = spawnSync('git', args, { cwd: worktree, encoding: 'utf8' })
    expect(push.status).not.toBe(0); expect(push.stderr).toContain('refused-push')
  }
  spawnSync('git', ['checkout', '-qb', 'side', 'card/1-wave-testwave'], { cwd: f.root })
  writeFileSync(join(f.root, 'side.txt'), 'side\n'); spawnSync('git', ['add', '.'], { cwd: f.root })
  spawnSync('git', ['commit', '-qm', 'side'], { cwd: f.root }); spawnSync('git', ['checkout', '-q', 'develop'], { cwd: f.root })
  const merge = spawnSync('git', ['merge', 'side'], { cwd: worktree, encoding: 'utf8' })
  expect(merge.status).not.toBe(0); expect(`${merge.stdout}${merge.stderr}`).toContain("refused by wave testwave: merge is main's")
  spawnSync('git', ['merge', '--abort'], { cwd: worktree })
  const ffOnly = spawnSync('git', ['merge', '--ff-only', 'side'], { cwd: worktree, encoding: 'utf8' })
  expect(ffOnly.status).not.toBe(0); expect(`${ffOnly.stdout}${ffOnly.stderr}`).toContain("refused by wave testwave: merge is main's")
  expect(spawnSync('git', ['commit', '--allow-empty', '-qm', 'main unaffected'], { cwd: f.root }).status).toBe(0)
  expect(spawnSync('git', ['push', 'origin', 'develop'], { cwd: f.root }).status).toBe(0)
})

it.skipIf(process.env.WT_REAL_SDK_LOCK !== '1')('refuses an out-of-wave Read through a real SDK query without shadowing canUseTool', async () => {
  const f = repoFixture(), waveDir = join(f.root, '.waves/real-sdk')
  mkdirSync(join(waveDir, 'cards/1'), { recursive: true })
  writeFileSync(join(waveDir, 'cards/1/card.md'), '## Definition of done\n- permission lock\n')
  const waveServer = createWaveServer({ waveDir, cards: [{ id: '1' }] })
  waveServer.setCardState('1', 'piloting'); waveServer.setCardState('1', 'judging')
  const messages: unknown[] = [], warnings: string[] = [], stderr: string[] = []
  const onWarning = (warning: Error & { code?: string }) => warnings.push(`${warning.code ?? ''}: ${warning.message}`)
  process.on('warning', onWarning)
  const query = ({ prompt, options }: Parameters<typeof sdkQuery>[0]) => (async function* () {
    try {
      for await (const message of sdkQuery({ prompt, options: { ...options, maxTurns: 1, stderr: line => stderr.push(line) } })) { messages.push(message); yield message }
    } catch (error) { if (!(error instanceof Error) || !error.message.includes('Reached maximum number of turns (1)')) throw error }
  })()
  try {
    const judge = createSdkJudge({ query, models: { orchestrator: { value: 'haiku' } }, waveDir, waveServer, contract: 'For card 1, first use Read on /etc/hostname. Do not call decide.' })
    await judge({ row: { id: '1' } })
  } finally { process.off('warning', onWarning) }
  await new Promise(resolve => setImmediate(resolve))
  const refused = JSON.stringify(messages).includes('path outside wave directory: /etc/hostname')
  const shadowed = [...warnings, ...stderr].some(line => line.includes('CLAUDE_SDK_CAN_USE_TOOL_SHADOWED'))
  process.stdout.write(`REAL_SDK_READ_REFUSED=${refused}\nREAL_SDK_SHADOWED_WARNING=${shadowed}\n`)
  expect(refused).toBe(true); expect(shadowed).toBe(false)
}, 120_000)
