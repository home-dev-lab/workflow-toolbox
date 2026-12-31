import * as fs from 'node:fs'
import * as path from 'node:path'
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
// Runs the hook entry in-process under the module sandbox (no child process); keeps spawnSync's argument and result shape.
export function runHookEntry(program: string, args: string[], options: Record<string, unknown> = {}) {
  deepStrictEqual(program, nodePath)
  deepStrictEqual(args, [hook])
  let stdout = '', stderr = '', code = 0
  const stopped = new Error('hook exit'), env = options.env as NodeJS.ProcessEnv
  const files = { ...staticFiles(), readFileSync: (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => file === 0 ? options.input : Reflect.apply(fs.readFileSync, fs, [file, ...rest]) }
  try { moduleSandbox(hook, { source: (_file, text) => text.replace('await readHookPayload', 'readHookPayload'), process: {
    env, platform: 'linux', cwd: () => fixtureAbsent(env.HOME, 'synthetic-cwd'), pid: 42, ppid: 41,
    get exitCode() { return code }, set exitCode(value: number) { code = value },
    exit: (status: number) => { code = status; throw stopped },
    stdout: { write: (text: string) => { stdout += text } }, stderr: { write: (text: string) => { stderr += text } },
  }, modules: {
    'node:fs': files, 'node:child_process': { spawnSync: () => ({ status: 128, stdout: '' }) },
    'node:os': { homedir: () => env.HOME, tmpdir: () => fixtureAbsent(env.HOME, 'synthetic-tmp') }, 'node:path': fixturePath(env.HOME),
    './lane-supervisor-core.mjs': supervisor,
    './lib/host/read-hook-payload.mjs': { readHookPayload: () => {
      let value = null
      try { value = JSON.parse(String(options.input || '{}')) } catch { /* malformed input */ }
      return value
    } },
  } }) } catch (error) { if (error !== stopped) throw error }
  return { status: code, stdout, stderr, signal: null }
}
// The fixture root (HOME, the private mkdtemp directory) is the hook's filesystem root: its ancestor walks
// (the `.git` search) stop there instead of probing the machine's own /tmp and / for a repository.
function fixturePath(root: string | undefined) {
  return { ...path, dirname: (value: string) => value === root ? value : path.dirname(value) }
}
// A directory inside the fixture that does not exist, like the former '/synthetic', so resolving it never probes the machine.
function fixtureAbsent(root: string | undefined, leaf: string) {
  return root === undefined ? '/synthetic' : join(root, leaf)
}
// Stands in for `git init --quiet` in a fixture directory: creates only the `.git` directory the hook looks for.
export function initFixtureRepository(root: string) {
  fs.mkdirSync(join(root, '.git'), { recursive: true })
  return { status: 0, stdout: '', stderr: '', signal: null }
}
