import assert from 'node:assert/strict'
import { lotFiles as fs } from './lot11-memory-files.js'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
import { moduleSandbox } from './module-sandbox.js'

export type LaunchFixture = {
  root: string; repo: string; out: string; env: Record<string, string>
  config?: string; plugin?: string; request?: string
  started?: number; launchEnv?: Record<string, string>; launch?: Record<string, unknown>
  shellChild?: EventEmitter & { pid: number; exitCode: number | null; signalCode: string | null }
}
type CleanupOptions = { graceMs?: number; killWaitMs?: number; alive?: (pid: number) => boolean; terminate?: (pid: number) => void }
type Probe = (program: string, argv: string[], options: Record<string, unknown>) => unknown
type Lifecycle = {
  completed: (out: string) => string | null
  waitForLaunch: (f: LaunchFixture, timeout: number) => Promise<string>
  cleanupLaunch: (f: LaunchFixture, options?: CleanupOptions) => Promise<{ killed: number }>
  launchFailureDiagnostics: (f: LaunchFixture, options?: { platform?: string; run?: Probe }) => string
  runShell: (f: LaunchFixture, shell: string, args: string[], options: Record<string, unknown>) => Promise<Record<string, unknown>>
  terminatePid: (pid: number, options: { tree: boolean; run: Probe }) => void
  isAlive: (pid: number, options?: Record<string, unknown>) => boolean
}

export function lifecycleUnit() {
  const children = new Map<number, LaunchFixture['shellChild']>()
  const calls: unknown[][] = []
  const spawn = (program: string, argv: string[], options: { stdio: [string, number, number] }) => {
    calls.push([program, argv, options])
    const child = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null, signalCode: null })
    children.set(child.pid, child)
    return child
  }
  const kill = (pid: number, signal: string | number) => {
    const child = children.get(pid)
    if (!child || child.exitCode !== null || child.signalCode !== null) throw Object.assign(new Error('gone'), { code: 'ESRCH' })
    if (signal === 'SIGKILL') { child.signalCode = 'SIGKILL'; child.emit('exit', null, 'SIGKILL') }
    return true
  }
  const unavailable = () => { throw new Error('unexpected external process') }
  const file = fileURLToPath(new URL('../../../../scripts/second-opinion-launch-lifecycle.mjs', import.meta.url))
  const files = { ...fs, readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
    const pid = String(args[0]).match(/^\/proc\/(\d+)\/stat$/)?.[1]
    if (pid) return `${pid} (fixture) ${children.get(Number(pid))?.signalCode ? 'X' : 'S'} 1 1`
    return fs.readFileSync(...args)
  } }
  const exports = moduleSandbox({ 'node:assert/strict': assert, 'node:fs': files,
    'node:child_process': { spawn, spawnSync: unavailable },
    'node:timers/promises': { setTimeout: (ms: number) => new Promise(resolve => setTimeout(resolve, ms)) } },
  { process: { platform: 'linux', pid: 41, execPath: '/fixture/node', version: 'v22.0.0', kill },
    performance, setTimeout, clearTimeout }).load(file) as unknown as Lifecycle
  return { ...exports, children, calls }
}

export function launchEvidenceUnit(root: string) {
  const lifecycle = lifecycleUnit()
  const unavailable = () => { throw new Error('unexpected external process') }
  const entry = fileURLToPath(new URL('../../../../scripts/second-opinion-launch-e2e.mjs', import.meta.url))
  return moduleSandbox({ 'node:assert/strict': assert, 'node:fs': fs,
    'node:os': { tmpdir: () => root }, 'node:child_process': { spawnSync: unavailable },
    '../../plugin/bin/lib/host/entry-guard.mjs': { isInvokedDirectly: () => false },
    './second-opinion-launch-lifecycle.mjs': lifecycle },
  { process: { platform: 'linux', env: { PATH: '/fixture/bin', PATHEXT: '.COM;.EXE' } } }).load(entry) as unknown as {
    launchFixture: () => LaunchFixture
    outEvidence: (f: LaunchFixture, result: { out: string | null; diagnostics: string }, expected: string) => string
  }
}
