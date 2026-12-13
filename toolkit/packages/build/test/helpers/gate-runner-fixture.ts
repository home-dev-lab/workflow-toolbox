import * as fs from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deepStrictEqual } from 'node:assert'
import { moduleSandbox } from './entry-module-sandbox.js'
import { executeProcess, gitResult, type Result } from './gate-process-fixture.js'
import { fixtureGit } from './gate-repository-fixture.js'

const script = fileURLToPath(new URL('../../../../../plugin/bin/wt-run-gate.mjs', import.meta.url))
const env = Object.freeze({ HOME: '/fixtures/home', WT_GUARD_JOURNAL_DIR: '/fixtures/journal' })
type Options = { cwd?: string; env?: NodeJS.ProcessEnv; encoding?: string; stdio?: unknown[] }
export class Date extends globalThis.Date {
  constructor(value: string | number = 1_800_000_000_000) { super(value) }
  static override now() { return 1_800_000_000_000 }
}
export function spawnSync(program: string, args: string[], options: Options = {}): Result {
  const cwd = options.cwd ?? '/fixtures/outside'
  if (program === 'git') return gitResult(args, cwd, options.env)
  deepStrictEqual(program, process.execPath)
  deepStrictEqual(args[0], script)
  const capture = entryCapture(options)
  const processDouble = { argv: ['/node', ...args], env: { ...env, ...options.env }, pid: 100,
    cwd: () => cwd, exit: capture.exit,
    stdout: { write: (text: string) => capture.write(1, text) }, stderr: { write: (text: string) => capture.write(2, text) },
  }
  try { moduleSandbox(script, { process: processDouble, modules: {
    'node:fs': fs,
    'node:child_process': { spawnSync: productionSpawn(cwd, processDouble.env), execFileSync: gitText },
    './lib/launcher-routing.mjs': { publishLauncherCompletion: () => ({ status: 'skipped' }) },
    'node:os': { homedir: () => '/fixtures/home' },
  } }) } catch (error) { if (error !== capture.stopped) throw error }
  return capture.result()
}
function entryCapture(options: Options) {
  let stdout = '', stderr = '', status: number | null = null
  const stopped = new Error('entry exited')
  const exit = (code: number) => { status ??= code; throw stopped }
  const write = (fd: number, text: string) => {
    if (status !== null) return
    if (fd === 1 && typeof options.stdio?.[1] === 'number') fs.writeSync(options.stdio[1], text)
    else if (fd === 1) stdout += text
    else stderr += text
  }
  return { stopped, exit, write, result: () => ({ stdout, stderr, status, signal: null }) }
}
function gitText(cmd: string, argv: string[], opts: Options) {
  deepStrictEqual(cmd, 'git')
  return fixtureGit(opts.cwd!, argv)
}
function productionSpawn(cwd: string, env: NodeJS.ProcessEnv) {
  return (program: string, args: string[], options: { shell: boolean; encoding: string; env?: NodeJS.ProcessEnv }) => {
    deepStrictEqual(options.shell, false)
    deepStrictEqual(options.encoding, 'utf8')
    return program === 'git' ? gitResult(args, cwd, env) : executeProcess(program, args, cwd)
  }
}
export function treeSignature(root: string, files?: unknown): string {
  const module = moduleSandbox(join(script, '../lib/gate-evidence.mjs'), { process: { env }, modules: {
    'node:fs': fs, 'node:os': { homedir: () => '/fixtures/home' },
    'node:child_process': { execFileSync: gitText },
  } })
  return (module.treeSignature as (root: string, files?: unknown) => string)(root, files)
}
