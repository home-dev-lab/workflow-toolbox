import './helpers/lot-memory-host.js'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { privateAdoptCli, privateAdoptEnv } from './helpers/private-adopt-cli.js'
import { privateShim } from './helpers/private-shim-run.js'
import { CHILD_TIMEOUT_MS, receiptWatcher, waitForReceipt, waitForWorkerExit } from './helpers/adopted-lane-waits.js'
// @ts-expect-error ESM runtime module
import { laneHostDir } from '../../../../plugin/bin/lib/host/lane-host-dir.mjs'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const INSTALLER = join(REPO_ROOT, 'plugin/skills/adopt/scripts/install.mjs')
const roots: string[] = []

beforeEach(() => {
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => new AbortController().signal)
})
afterEach(() => vi.restoreAllMocks())

afterEach(() => {
  for (const root of roots.splice(0)) { rmSync(laneHostDir(join(root, 'project')), { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }) }
})

function projectWithLaneLog(log: string) {
  const root = mkdtempSync(join(tmpdir(), 'wt-adopted-worker-exit-')); roots.push(root)
  const project = join(root, 'project'); mkdirSync(project)
  mkdirSync(laneHostDir(project), { recursive: true }); writeFileSync(join(laneHostDir(project), 'run.log'), log)
  return project
}

// A pid that stays alive for good stands for a reused one; the clock advances a second per poll, so
// the 30 s patience runs out in thirty polls and no real time passes.
async function waitBehindReusedPid(project: string) {
  let now = 1_800_000_000_000
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  try { await waitForWorkerExit({ pid: 424242, project }, { alive: () => true, tick: async () => { now += 1000 } }) } finally { clock.mockRestore() }
}

// An adopted launcher installed in-process against a fixture plugin whose targets are never reached.
function adoptedLauncher() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wt-adopted-lane-unit-'))); roots.push(root)
  const config = join(root, 'config'), project = join(root, 'project'), plugin = join(root, 'plugin'), scripts = join(root, 'scripts')
  mkdirSync(join(config, 'plugins'), { recursive: true }); mkdirSync(project)
  mkdirSync(join(plugin, '.claude-plugin'), { recursive: true }); mkdirSync(join(plugin, 'bin'))
  writeFileSync(join(plugin, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'workflow-toolbox', version: '0.0.0' }))
  cpSync(join(REPO_ROOT, 'plugin/bin/lib'), join(plugin, 'bin/lib'), { recursive: true })
  for (const file of ['wt-lane.mjs', 'wt-lane-wait.mjs', 'wt-arc-watch.mjs', 'wt-quota-watch.mjs']) writeFileSync(join(plugin, 'bin', file), '// unused fixture target\n')
  writeFileSync(join(config, 'plugins/installed_plugins.json'), JSON.stringify({ plugins: { 'workflow-toolbox@fixture': [{ scope: 'user', installPath: plugin }] } }))
  const env = privateAdoptEnv(root, { CLAUDE_CONFIG_DIR: config })
  const installed = privateAdoptCli(process.execPath, [INSTALLER, '--set', 'scripts', '--install', '--dir', scripts], { env, cwd: project })
  expect(installed.status, installed.stdout + installed.stderr).toBe(0)
  const launch = (args: string[]) => privateShim(join(scripts, 'wt-lane.mjs'), args, { env, cwd: project })
  return { config, project, plugin, launch }
}

it('reads a receipt even when its watcher never announces publication', async () => {
  const project = projectWithLaneLog('silent receipt fixture\n')
  const receipt = join(project, 'receipt')
  vi.useFakeTimers()
  try {
    const ready = waitForReceipt(receipt, project, receiptWatcher().watchImpl)
    writeFileSync(receipt, 'ready')
    await vi.advanceTimersByTimeAsync(20)
    await ready
    expect(readFileSync(receipt, 'utf8')).toBe('ready')
  } finally { vi.useRealTimers() }
})

function registerReceiptTests() {
  it.each(['absent', 'empty', 'ready'])('awaits a receipt whose initial state is %s', async (state) => {
    const project = projectWithLaneLog('receipt fixture\n')
    const receipt = join(project, 'receipt')
    if (state !== 'absent') writeFileSync(receipt, state === 'ready' ? 'ready' : '')
    const events = receiptWatcher()
    const ready = waitForReceipt(receipt, project, events.watchImpl)
    if (state !== 'ready') { writeFileSync(receipt, 'ready'); events.changed() }
    await ready
    expect(readFileSync(receipt, 'utf8')).toBe('ready')
  })

  it('observes a child receipt arriving after the former three-second window', async () => {
    const project = projectWithLaneLog('slow receipt fixture\n')
    const receipt = join(project, 'receipt')
    vi.useFakeTimers()
    try {
      const events = receiptWatcher()
      const ready = waitForReceipt(receipt, project, events.watchImpl)
      await vi.advanceTimersByTimeAsync(4000)
      writeFileSync(receipt, 'ready'); events.changed()
      await ready
      expect(readFileSync(receipt, 'utf8')).toBe('ready')
    } finally { vi.useRealTimers() }
  }, CHILD_TIMEOUT_MS + 15_000)

  it('fails a missing receipt at the hang backstop with the lane log tail', async () => {
    const project = projectWithLaneLog('receipt never arrived\n')
    const controller = new AbortController()
    const backstop = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
    try {
      const ready = expect(waitForReceipt(join(project, 'missing'), project, receiptWatcher().watchImpl)).rejects.toThrow(/the lane child never wrote .*; lane log tail: receipt never arrived/)
      controller.abort()
      await ready
    } finally { backstop.mockRestore() }
  })

}

function registerWorkerTests() {
  it('treats a worker whose lane log ends with EXIT= as exited while its reused pid still reads alive', async () => {
    const project = projectWithLaneLog('2026-09-17T00:00:00.000Z stage=worker-identity-capture-done\nEXIT=0\n')
    await expect(waitBehindReusedPid(project)).resolves.toBeUndefined()
  })

  it('names the pid and the lane log tail when a live worker never writes EXIT=', async () => {
    const project = projectWithLaneLog('first\n2026-09-17T00:00:00.000Z stage=worker-identity-capture-done\n')
    await expect(waitBehindReusedPid(project)).rejects.toThrow(/pid=424242 to exit before teardown; lane log tail: first \| 2026-09-17T00:00:00.000Z stage=worker-identity-capture-done/)
  })
}

function registerLauncherRefusalTests() {
  it('refuses a missing canonical launcher before execution', () => {
    const f = adoptedLauncher()
    rmSync(join(f.plugin, 'bin', 'wt-lane.mjs'))
    const actual = f.launch(['--dir', f.project])
    expect(actual.status).toBe(2)
    expect(actual.stdout).toBe(actual.stderr)
    expect(actual.stdout).toContain('bin/wt-lane.mjs')
  })

  it('refuses when no installed plugin root can provide the real resolver', () => {
    const f = adoptedLauncher()
    rmSync(join(f.config, 'plugins', 'installed_plugins.json'))
    const actual = f.launch(['--dir', f.project])
    expect(actual.status).toBe(2)
    expect(actual.stdout).toBe(actual.stderr)
    expect(actual.stdout).toContain('installed_plugins.json')
  })

  it('prints help without an installed plugin', () => {
    const f = adoptedLauncher()
    rmSync(join(f.config, 'plugins', 'installed_plugins.json'))
    const actual = f.launch(['--help'])
    expect(actual.status, actual.stderr).toBe(0)
    expect(actual.stdout).toContain('launcher for the installed workflow-toolbox plugin; plugin not found')
  })
}

describe('adopted wt-lane consent resolver', () => {
  registerReceiptTests()
  registerWorkerTests()
  registerLauncherRefusalTests()
})
