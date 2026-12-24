import fs from 'node:fs'
import * as crypto from 'node:crypto'
import { join, resolve } from 'node:path'
import { EventEmitter } from 'node:events'
import { afterAll, afterEach } from 'vitest'
import { moduleSandbox } from './module-sandbox.js'
import { privateFiles } from './private-files.js'
import { PilotSuiteGit } from './pilot-suite-git.js'
import { pilotSuiteClock } from './pilot-suite-clock.js'
import { pilotSuiteRequire } from './pilot-suite-sdk.js'
import { pathToFileURL } from 'node:url'

export function pilotSuiteHost() {
  const memory = privateFiles('pilot-unit'), clock = pilotSuiteClock()
  const process = fixtureProcess(memory.root)
  const git = new PilotSuiteGit(memory, process.env)
  const files = fixtureFiles()
  const execFileSync = (program: string, args: string[], options: { cwd?: string } = {}) => git.run(program, args, options)
  const spawnSync = (program: string, args: string[], options: { cwd?: string } = {}) => {
    try { return { status: 0, signal: null, stdout: execFileSync(program, args, options), stderr: '' } }
    catch (error) { return { status: 128, signal: null, stdout: '', stderr: (error as Error).message } }
  }
  const modules = { 'node:fs': files, 'node:child_process': { execFileSync, spawnSync, spawn: launch },
    'node:crypto': fixtureCrypto(),
    './sdk-resolution.mjs': { resolveAgentSdkRequire: pilotSuiteRequire },
    'node:module': { createRequire: pilotSuiteRequire, syncBuiltinESMExports() {} },
    'node:os': { homedir: () => process.env.HOME, tmpdir: () => memory.root, userInfo: () => ({ homedir: process.env.HOME }) } }
  const globals = { process, console, ...clock, structuredClone, queueMicrotask, AbortController,
    fetch: () => { throw new Error('unit network forbidden') }, performance: clock.performance }
  const sandbox = moduleSandbox(modules, globals)
  function launch(program: string, args: string[], options: { env: Record<string, string>; stdio: [string, number, number] }) {
    if (program !== process.execPath) throw new Error(`unexpected process: ${program}`)
    const child = new EventEmitter()
    queueMicrotask(() => executeLauncher(child, args, options, modules, globals))
    return child
  }
  afterEach(() => clock.reset())
  afterAll(() => memory.dispose())
  const load = (file: string) => sandbox.load(resolve(import.meta.dirname, '../../../../../plugin/bin/lib', file))
  const hostDirUrl = pathToFileURL(resolve(import.meta.dirname, '../../../../../plugin/bin/lib/host/lane-host-dir.mjs')).href
  Object.assign(modules, { [hostDirUrl]: load('host/lane-host-dir.mjs') })
  return { ...clock, fs: files, process, execFileSync, spawnSync, load, root: memory.root, git }
}

function fixtureProcess(root: string) {
  const home = join(root, 'home'); fs.mkdirSync(home)
  // The files are real ones, so the declared system is this machine's: win32 paths, modes and open flags on Windows,
  // POSIX ones elsewhere. Declaring Linux over Windows files made protected reads and private directories refuse.
  const platform = globalThis.process.platform === 'win32' ? 'win32' : 'linux'
  return { env: { HOME: home, USERPROFILE: home } as Record<string, string>, pid: 42, platform,
    execPath: '/fixture/node', getuid: () => fs.statSync(root).uid, cwd: () => root,
    kill() { throw Object.assign(new Error('fixture process is gone'), { code: 'ESRCH' }) },
    stdout: { write() {} }, stderr: { on() {}, write() {} } }
}

function fixtureFiles(): typeof fs {
  const files = { ...fs, readFileSync: ((file: unknown, ...args: unknown[]) => file === '/proc/self/uid_map'
    ? '         0          0 4294967295\n' : (fs.readFileSync as (...args: unknown[]) => unknown)(file, ...args)) as typeof fs.readFileSync,
  appendFileSync: ((file: fs.PathOrFileDescriptor, data: string | Uint8Array, options?: fs.WriteFileOptions) => {
    const gate = typeof file === 'string' && /[\\/](?:typecheck|lint|quality|test)\.log$/.test(file) ? file : null
    const stamp = gate && fs.existsSync(gate) ? fs.statSync(gate).mtime : null
    fs.appendFileSync(file, data, options)
    if (gate && stamp && !Object.hasOwn(fs.appendFileSync, 'mock')) fs.utimesSync(gate, stamp, stamp)
  }) as typeof fs.appendFileSync }
  return files
}

function fixtureCrypto() {
  let serial = 0
  return { ...crypto, randomUUID: () => `11111111-2222-4333-8444-${String(++serial).padStart(12, '0')}`,
    randomBytes: (size: number) => { const bytes = Buffer.alloc(size); bytes.writeUInt32BE(++serial, size - 4); return bytes } }
}

function executeLauncher(child: EventEmitter, args: string[], options: { env: Record<string, string>; stdio: [string, number, number] }, modules: Record<string, unknown>, globals: Record<string, unknown>) {
  const exited = new Error('fixture exit')
  const process = { ...(globals.process as object), argv: ['/fixture/node', ...args], env: options.env, exitCode: 0,
    exit(code: number) { process.exitCode = code; throw exited },
    stdout: { write: (text: string) => fs.writeFileSync(options.stdio[1], text) },
    stderr: { write: (text: string) => fs.writeFileSync(options.stdio[2], text) } }
  try {
    moduleSandbox(modules, { ...globals, process }).load(args[0]!)
    child.emit('close', process.exitCode, null)
  } catch (error) {
    if (error === exited) child.emit('close', process.exitCode, null)
    else child.emit('error', error)
  }
}
