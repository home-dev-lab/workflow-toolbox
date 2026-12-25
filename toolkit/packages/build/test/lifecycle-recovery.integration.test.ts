// Native state-root twin: runs the same recovery checks with real files and descriptors.
import fs from 'node:fs'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'
import { hostProcessFields, runnerHost, windowsHost, type HostModel } from './helpers/host-model.mjs'

const selftest = fileURLToPath(new URL('./lifecycle-recovery.selftest.mjs', import.meta.url))
const repository = fileURLToPath(new URL('../../../../', import.meta.url))
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })

// The fake process and its files come from one host model, so platform, getuid and stats agree.
function recoveryRuntime(model: HostModel = runnerHost()) {
  // Production reports canonical paths; macOS spells its temp directory through a link (/var -> /private/var).
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'recovery-unit-')))
  roots.push(root)
  const process = { env: { HOME: root, WT_LANE_HOST_STATE: join(root, 'host'), WT_LANE_SANDBOX: 'off' },
    pid: 42, execPath: '/fixture/node', ...hostProcessFields(model, () => model.fs.statSync(root).uid),
    argv: ['node', 'test'], cwd: () => root, stderr: { on() {}, write() {} }, stdout: { write() {} },
    kill(pid: number) { if (pid !== 42) throw Object.assign(new Error('gone'), { code: 'ESRCH' }) } }
  const io = { ...model.fs, readFileSync: ((file: fs.PathOrFileDescriptor, options?: BufferEncoding) =>
    file === '/proc/self/uid_map' ? '0 0 4294967295' : model.fs.readFileSync(file, options)) as typeof fs.readFileSync }
  let instant = 1_797_120_000_000
  class Clock extends Date {
    constructor(value?: string | number) { super(value ?? instant); if (value === undefined) instant += 1000 }
    static override now() { return instant++ }
  }
  const childProcess = { execFileSync: fakeGit(root), spawn: fakeSpawn }
  const globals = { process, Date: Clock, console, structuredClone,
    setTimeout: (callback: () => void, ms: number) => { instant += ms; queueMicrotask(callback) }, clearTimeout() {} }
  const modules = { 'node:fs': io, 'node:assert/strict': { ...assert, deepEqual: equalAcrossRealms },
    'node:child_process': childProcess, 'node:module': { createRequire, syncBuiltinESMExports() {} },
    './sdk-resolution.mjs': { resolveAgentSdkRequire: () => sdkRequire },
    'node:os': { homedir: () => root, tmpdir: () => root, userInfo: () => ({ homedir: root }) } }
  function fakeSpawn(program: string, args: string[], options?: { env: Record<string, string>; stdio: [string, number, number] }) {
    expect(program).toBe('/fixture/node')
    const child = Object.assign(new EventEmitter(), { pid: 42003 })
    queueMicrotask(() => {
      if (args[0] === '-e') { expect(args).toEqual(['-e', '']); child.emit('exit', 0); return }
      const context = { ...process, argv: [program, ...args], env: options!.env, exitCode: 0,
        stdout: { write: (text: string) => fs.writeSync(options!.stdio[1], text) },
        stderr: { write: (text: string) => fs.writeSync(options!.stdio[2], text) } }
      try {
        moduleSandbox(modules, { ...globals, process: context }, caseSource(root)).load(args[0]!)
        child.emit('close', context.exitCode, null)
      } catch (error) { child.emit('error', error) }
    })
    return child
  }
  const loaded = moduleSandbox(modules, globals, recoverySource).load(selftest)
  return loaded.recoveryChecks as Record<string, () => Promise<void>>
}

// Real reads stay inside the committed checkout and real writes inside the case's own temporary root.
function contained(base: string, file: string) {
  const path = relative(base, file)
  return path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path) ? null : path
}

function inside(base: string, file: string) {
  const path = contained(base, file)
  if (path === null) throw new Error(`outside ${base}: ${file}`)
  return path
}

// A spawned script is either committed source or a script the case wrote into its own root.
function caseSource(root: string) {
  return (file: string) => {
    const path = contained(root, file)
    return path === null ? repositorySource(file) : fs.readFileSync(join(root, path), 'utf8')
  }
}

function repositorySource(file: string) {
  return fs.readFileSync(join(repository, inside(repository, file)), 'utf8')
}

function recoverySource(file: string) {
  const source = repositorySource(file)
  return file === selftest ? source.slice(0, source.indexOf('\nif (process.argv[1]')) : source
}

function equalAcrossRealms(actual: unknown, expected: unknown) {
  if (actual === null || expected === null || typeof actual !== 'object' || typeof expected !== 'object') {
    assert.equal(actual, expected)
    return
  }
  assert.equal(Object.prototype.toString.call(actual), Object.prototype.toString.call(expected))
  assert.deepEqual(Reflect.ownKeys(actual), Reflect.ownKeys(expected))
  for (const key of Reflect.ownKeys(expected)) {
    equalAcrossRealms(Reflect.get(actual, key), Reflect.get(expected, key))
  }
}

import { createRequire as nativeCreateRequire } from 'node:module'
function createRequire(file: string | URL) { return nativeCreateRequire(file) }
const sdkRequire = Object.assign(nativeCreateRequire(import.meta.url), { resolve: nativeCreateRequire(import.meta.url).resolve })

function fakeGit(root: string) {
  return (command: string, args: string[], options: { cwd: string }) => {
    expect(command).toBe('git')
    const cwd = join(root, inside(root, options.cwd))
    expect(fs.statSync(cwd).isDirectory()).toBe(true)
    if (args[0] === 'init') { fs.mkdirSync(join(cwd, '.git')); return '' }
    return gitReply(args, options.cwd)
  }
}

function gitReply(args: string[], cwd: string) {
  if (args[0] === 'status' || args[0] === 'ls-files' || args[0] === 'check-ignore') return ''
  if (args[1] === '--show-toplevel') return cwd
  if (args[1] === '--git-common-dir') return join(cwd, '.git')
  if (args[0] === 'rev-parse') return '0123456789abcdef0123456789abcdef01234567\n'
  if (args[0] === 'show') throw Object.assign(new Error('missing committed fixture'), { status: 128 })
  throw new Error(`unscripted git: ${JSON.stringify(args)} in ${dirname(cwd)}`)
}

const names = Object.keys(recoveryRuntime())
it.each(names)('recovery regression %s', async (name) => {
  await expect(recoveryRuntime()[name]!()).resolves.toBeUndefined()
})
it.each(names)('recovery regression %s on a modelled Windows host', async (name) => {
  await expect(recoveryRuntime(windowsHost())[name]!()).resolves.toBeUndefined()
})
