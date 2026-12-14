import path, { resolve, join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'
import { memoryFiles } from './helpers/memory-files.js'

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime('2026-09-12T12:30:00Z') })
afterEach(() => vi.useRealTimers())

function runCollector(platform: string) {
  const { fs } = memoryFiles(), root = '/fixture/collector'
  const config = { suiteRoot: join(root, 'suite'), configDir: join(root, 'config'), livenessDir: join(root, 'liveness'),
    procRoot: join(root, 'proc'), platform, executablePlatform: 'linux', processEnv: { PATH: '/missing' }, clockTicks: 100,
    now: '2026-09-12T12:30:00Z' }
  for (const dir of [join(config.suiteRoot, 'worktrees'), join(config.configDir, 'plugins/store'),
    join(config.configDir, 'plugins/data'), config.livenessDir, join(config.procRoot, '42')]) fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(join(config.procRoot, 'uptime'), '123.00 1.00\n')
  fs.writeFileSync(join(config.procRoot, '42/cmdline'), 'node\0worker\0')
  fs.writeFileSync(join(config.procRoot, '42/status'), 'Name:\tworker\nPPid:\t1\n')
  let stdout = ''
  const process = { argv: ['node', 'collector', ''], env: {}, platform: 'linux', pid: 99,
    stdout: { write: (text: string) => { stdout += text } }, kill: () => true }
  const modules = { 'node:fs': fs, 'node:os': { homedir: () => root },
    'node:child_process': { spawnSync: () => { throw new Error('unexpected process') } } }
  const sandbox = moduleSandbox(modules, { process, Date })
  const base = resolve(import.meta.dirname, '../../../../plugin')
  const { SNAPSHOT_PROGRAM } = sandbox.load(join(base, 'hooks/snapshot-program.js'))
  const { WORKFLOW_TOOLBOX_LAYOUT } = sandbox.load(join(base, 'hooks/hooks.js'))
  process.argv[2] = JSON.stringify({ ...config, layout: WORKFLOW_TOOLBOX_LAYOUT })
  const { createProcfs } = sandbox.load(join(base, 'bin/lib/host/procfs.mjs'))
  const require = (name: string) => {
    if (name in modules) return modules[name as keyof typeof modules]
    if (name === 'node:path') return path
    throw new Error(`unexpected collector import: ${name}`)
  }
  runInNewContext(`(function(require,process,laneHostDir,ensureLaneHostDir,createProcfs){${String(SNAPSHOT_PROGRAM)}\n})`, { Buffer, URL, Date })(
    require, process, () => '/fixture/host', () => {}, createProcfs)
  return JSON.parse(stdout)
}

describe('procfs collector with isolated host capabilities', () => {
  it('collects the synthetic Linux process tree without starting a process', () => {
    const snapshot = runCollector('linux')
    expect(snapshot.collectors.processes.availability.status).toBe('available')
    expect(snapshot.discovery).not.toBe('unknown')
  })
  it('reports process discovery as unavailable, never partial, on Windows', () => {
    expect(runCollector('win32').collectors.processes.availability).toEqual({ status: 'unknown', reason: 'unavailable on this platform' })
  })
})
