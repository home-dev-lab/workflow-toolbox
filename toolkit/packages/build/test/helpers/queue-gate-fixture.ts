import * as fs from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deepStrictEqual } from 'node:assert'
import { vi as actualVi } from 'vitest'
import { moduleSandbox } from './entry-module-sandbox.js'
import { fixtureFilesystem } from './fixture-filesystem.js'

export const { appendFileSync, mkdirSync, writeFileSync, utimesSync } = fixtureFilesystem

const hook = fileURLToPath(new URL('../../../../../plugin/bin/wt-queue-not-empty-gate-hook.mjs', import.meta.url))
const nodePath = process.execPath
export const fixtureProcess = { execPath: nodePath, pid: 42, platform: 'linux', env: {} as NodeJS.ProcessEnv }
const scan = join(dirname(hook), 'lib/lane-live-scan.mjs')
export class Date extends globalThis.Date {
  constructor(value: number | string = 1_800_000_000_000) { super(value) }
  static override now() { return 1_800_000_000_000 }
}
let scanClock = Date.now()
export const vi: Pick<typeof actualVi, 'fn'> & { useFakeTimers: () => void; useRealTimers: () => void; advanceTimersByTime: (ms: number) => void } = {
  fn: actualVi.fn, useFakeTimers: () => { scanClock = Date.now() }, useRealTimers: () => {}, advanceTimersByTime: (ms: number) => { scanClock += ms },
}
export const laneHostDir = (root: string) => join(dirname(root), 'synthetic-host', root.split(/[\\/]/).at(-1)!)
export const inspectProcess = (pid: number) => ({ argv: ['node', 'fixture'], startTime: pid })
const supervisor = {
  readCurrentSupervisions: (root: string) => {
    try {
      const directory = join(laneHostDir(root), 'supervision')
      const { runId } = JSON.parse(fs.readFileSync(join(directory, 'current.json'), 'utf8'))
      return [{ record: JSON.parse(fs.readFileSync(join(directory, `${runId}.json`), 'utf8')) }]
    } catch { return [] }
  },
  classifyLane: (record: { state: string }) => ({ status: record.state }),
}
function staticFiles() {
  return fixtureFilesystem
}
function scanModule() {
  return moduleSandbox(scan, { process: { platform: 'linux', env: {} }, clock: () => scanClock, modules: {
    'node:fs': staticFiles(), 'node:child_process': { spawnSync: () => { throw new Error('unscripted process') } },
    'node:os': { tmpdir: () => '/synthetic' }, './lane-supervisor-core.mjs': supervisor,
  } })
}
const scanner = scanModule()
export const registeredWorktrees = (...args: unknown[]) => (scanner.registeredWorktrees as (...args: unknown[]) => unknown)(...args)
export const scanLiveLaneProcesses = (...args: unknown[]) => (scanner.scanLiveLaneProcesses as (...args: unknown[]) => { status: string; processes: unknown[] })(...args)
export function spawnSync(program: string, args: string[], options: Record<string, unknown> = {}) {
  if (program === 'git') return fixtureGit(args, options)
  deepStrictEqual(program, nodePath)
  deepStrictEqual(args, [hook])
  let stdout = '', stderr = '', code = 0
  const stopped = new Error('hook exit'), env = options.env as NodeJS.ProcessEnv
  const files = { ...staticFiles(), readFileSync: (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => file === 0 ? options.input : Reflect.apply(fs.readFileSync, fs, [file, ...rest]) }
  try { moduleSandbox(hook, { process: {
    env, platform: 'linux', cwd: () => '/synthetic', pid: 42, ppid: 41,
    exit: (status: number) => { code = status; throw stopped },
    stdout: { write: (text: string) => { stdout += text } }, stderr: { write: (text: string) => { stderr += text } },
  }, modules: {
    'node:fs': files, 'node:child_process': { spawnSync: () => ({ status: 128, stdout: '' }) },
    'node:os': { homedir: () => env.HOME, tmpdir: () => '/synthetic' },
    './lane-supervisor-core.mjs': supervisor,
  } }) } catch (error) { if (error !== stopped) throw error }
  return { status: code, stdout, stderr, signal: null }
}
function fixtureGit(args: string[], options: Record<string, unknown>) {
  deepStrictEqual(args.slice(0, 2), ['init', '--quiet'])
  const root = args[2] ?? String(options.cwd)
  fs.mkdirSync(join(root, '.git'), { recursive: true })
  return { status: 0, stdout: '', stderr: '', signal: null }
}
