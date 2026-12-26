import nativeFs from 'node:fs'
import { isAbsolute, join, resolve, dirname } from 'node:path'
import { EventEmitter } from 'node:events'
import * as crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { moduleSandbox } from './module-sandbox.js'
import { lotMemoryFiles } from './lot-memory-files.js'
import { PilotSuiteGit } from './pilot-suite-git.js'
import { pilotSuiteClock } from './pilot-suite-clock.js'
import { pilotSuiteRequire } from './pilot-suite-sdk.js'
import { fixtureKey } from './fixture-path.js'
import { hostDirectory, hostSpelling, isUnder } from '../../../../test-support/host-volume.mjs'

export function pilotMemoryHost() {
  const memory = lotMemoryFiles(), clock = pilotSuiteClock(), root = hostDirectory('/fixture/pilot-unit')
  memory.fs.mkdirSync(join(root, 'home'), { recursive: true })
  const process = { env: { HOME: join(root, 'home'), USERPROFILE: join(root, 'home') } as Record<string, string>,
    pid: 42, platform: 'linux', execPath: '/fixture/node', getuid: () => 1000, cwd: () => root,
    kill() { throw Object.assign(new Error('gone'), { code: 'ESRCH' }) }, stdout: { write() {} }, stderr: { on() {}, write() {} } }
  const git = memoryGit(memory, process.env)
  const execFileSync = (program: string, args: string[], options = {}) => git.run(program, args, options)
  const spawnSync = (program: string, args: string[], options = {}) => {
    try { return { status: 0, signal: null, stdout: execFileSync(program, args, options), stderr: '' } }
    catch (error) { return { status: 128, signal: null, stdout: '', stderr: (error as Error).message } }
  }
  const files = pilotFiles(memory)
  const modules = { 'node:fs': files, 'node:child_process': { execFileSync, spawnSync, spawn: launch },
    'node:crypto': deterministicCrypto(), './sdk-resolution.mjs': { resolveAgentSdkRequire: pilotSuiteRequire },
    'node:module': { createRequire: pilotSuiteRequire, syncBuiltinESMExports() {} },
    'node:os': { homedir: () => process.env.HOME, tmpdir: () => root, userInfo: () => ({ homedir: process.env.HOME }) } }
  const globals = { process, console, ...clock, structuredClone, queueMicrotask, AbortController, performance: clock.performance }
  const sandbox = moduleSandbox(modules, globals)
  function launch(_program: string, args: string[], options: { env: Record<string, string>; stdio: [string, number, number] }) {
    const child = new EventEmitter()
    queueMicrotask(() => executeLauncher(child, args, options, modules, globals, files))
    return child
  }
  return { ...clock, fs: files, process, execFileSync, spawnSync, root, git,
    load: (file: string) => sandbox.load(resolve(import.meta.dirname, '../../../../../plugin/bin/lib', file)) }
}

function memoryGit(memory: ReturnType<typeof lotMemoryFiles>, env: Record<string, string>) {
  const git = new PilotSuiteGit(memory, env)
  git.worktree = (root, repo, args) => {
    const target = fixtureKey(args.at(-1)!)
    memory.fs.mkdirSync(target, { recursive: true })
    for (const [name, file] of repo.tree) {
      memory.fs.mkdirSync(dirname(join(target, name)), { recursive: true })
      memory.fs.writeFileSync(join(target, name), file.text)
    }
    git.repositories.set(target, { ...repo, tree: new Map(repo.tree), index: new Map(repo.tree) })
    git.common.set(target, root)
    return ''
  }
  return git
}

function pilotFiles(memory: ReturnType<typeof lotMemoryFiles>) {
  const root = resolve(import.meta.dirname, '../../../../..')
  const fs = memory.fs
  const source = (file: string) => isAbsolute(file) && isUnder(root, file)
  const memoryRealpath = (file: string) => hostSpelling(file, fs.realpathSync(file))
  const readFileSync = (file: string | number | URL, encoding?: unknown) => {
    if (file instanceof URL) file = fileURLToPath(file)
    if (file === '/proc/self/uid_map') return '         0          0 4294967295\n'
    if (typeof file === 'string' && source(file)) return nativeFs.readFileSync(file, encoding as BufferEncoding)
    return fs.readFileSync(file, encoding)
  }
  const cpSync = (from: string, to: string) => {
    const stat = source(from) ? nativeFs.statSync(from) : fs.statSync(from)
    if (stat.isDirectory()) {
      fs.mkdirSync(to, { recursive: true })
      const names = source(from) ? nativeFs.readdirSync(from) : fs.readdirSync(from)
      for (const name of names) cpSync(join(from, String(name)), join(to, String(name)))
    } else fs.writeFileSync(to, readFileSync(from) as Buffer)
  }
  return { ...fs, readFileSync,
    cpSync,
    realpathSync: Object.assign((file: string) => source(file) ? nativeFs.realpathSync(file) : memoryRealpath(file), { native: (file: string) => source(file) ? nativeFs.realpathSync.native(file) : memoryRealpath(file) }),
    lstatSync: (file: string) => source(file) ? nativeFs.lstatSync(file) : fs.lstatSync(file),
    existsSync: (file: string) => source(file) ? nativeFs.existsSync(file) : fs.existsSync(file),
    statSync: (file: string) => source(file) ? nativeFs.statSync(file) : fs.statSync(file),
    readdirSync: (file: string, options?: unknown) => source(file) ? nativeFs.readdirSync(file, options as { withFileTypes: true }) : fs.readdirSync(file, options as { withFileTypes: true }),
  }
}

function deterministicCrypto() {
  let serial = 0
  return { ...crypto, randomUUID: () => `11111111-2222-4333-8444-${String(++serial).padStart(12, '0')}`,
    randomBytes: (size: number) => { const bytes = Buffer.alloc(size); bytes.writeUInt32BE(++serial, size - 4); return bytes } }
}

function executeLauncher(child: EventEmitter, args: string[], options: { env: Record<string, string>; stdio: [string, number, number] }, modules: Record<string, unknown>, globals: Record<string, unknown>, fs: ReturnType<typeof pilotFiles>) {
  const exited = new Error('fixture exit')
  const process = { ...(globals.process as object), argv: ['/fixture/node', ...args], env: options.env, exitCode: 0,
    exit(code: number) { process.exitCode = code; throw exited },
    stdout: { write: (text: string) => fs.writeFileSync(options.stdio[1], text) },
    stderr: { write: (text: string) => fs.writeFileSync(options.stdio[2], text) } }
  try {
    moduleSandbox(modules, { ...globals, process }, file => String(fs.readFileSync(file, 'utf8'))).load(args[0]!)
    child.emit('close', process.exitCode, null)
  } catch (error) {
    if (error === exited) child.emit('close', process.exitCode, null)
    else child.emit('error', error)
  }
}
