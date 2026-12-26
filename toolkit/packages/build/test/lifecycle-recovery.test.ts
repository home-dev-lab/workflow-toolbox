import fs from 'node:fs'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { dirname, isAbsolute, join, relative, sep, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'
import { hostProcessFields, type HostModel } from './helpers/host-model.mjs'
import { recoveryFiles, recoveryHost } from './helpers/recovery-files.js'
import { hostDirectory } from '../../../test-support/host-volume.mjs'

const selftest = fileURLToPath(new URL('./lifecycle-recovery.selftest.mjs', import.meta.url))
const repository = fileURLToPath(new URL('../../../../', import.meta.url))

// The fake process and its files come from one host model, so platform, getuid and stats agree.
function recoveryRuntime(model: HostModel = recoveryHost()) {
  const files = model.fs
  const root = files.realpathSync(files.mkdtempSync(join(hostDirectory('/fixture/tmp'), 'recovery-unit-')))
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
  const childProcess = { execFileSync: fakeGit(root, files), spawn: fakeSpawn }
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
        stdout: { write: (text: string) => files.writeSync(options!.stdio[1], text) },
        stderr: { write: (text: string) => files.writeSync(options!.stdio[2], text) } }
      try {
        moduleSandbox(modules, { ...globals, process: context }, caseSource(root, files)).load(args[0]!)
        child.emit('close', context.exitCode, null)
      } catch (error) { child.emit('error', error) }
    })
    return child
  }
  const loaded = moduleSandbox(modules, globals, recoverySource).load(selftest)
  return loaded.recoveryChecks as Record<string, () => Promise<void>>
}

// Native IO is limited to committed source; all state and launcher output lives in the case's memory volume.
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
function caseSource(root: string, files: typeof fs) {
  return (file: string) => {
    const path = contained(root, file)
    return path === null ? repositorySource(file) : files.readFileSync(join(root, path), 'utf8')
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

function fakeGit(root: string, files: typeof fs) {
  return (command: string, args: string[], options: { cwd: string }) => {
    expect(command).toBe('git')
    const cwd = join(root, inside(root, options.cwd))
    expect(files.statSync(cwd).isDirectory()).toBe(true)
    if (args[0] === 'init') { files.mkdirSync(join(cwd, '.git')); return '' }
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
  await expect(recoveryRuntime(recoveryHost(true))[name]!()).resolves.toBeUndefined()
})

it.each([false, true])('keeps recovery state and descriptor IO off the native filesystem (Windows=%s)', async (windows) => {
  const mutations = ['mkdtempSync', 'mkdirSync', 'writeFileSync', 'appendFileSync', 'writeSync',
    'rmSync', 'unlinkSync', 'renameSync', 'copyFileSync', 'cpSync',
    'linkSync', 'symlinkSync', 'chmodSync', 'utimesSync'] as const
  const spies = mutations.map(method => vi.spyOn(fs, method).mockImplementation(() => {
    throw new Error(`native state IO: ${method}`)
  }))
  const forbidden: string[] = []
  const nativeOpen = fs.openSync
  // Node's source loader may open checked-in modules while the memory runtime is first constructed.
  const open = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
    const name = file instanceof URL ? fileURLToPath(file) : String(file)
    if (contained(repository, name) !== null && (flags === 'r' || flags === fs.constants.O_RDONLY)) {
      return nativeOpen(file, flags, mode)
    }
    forbidden.push(`open: ${name}`)
    throw new Error(`native state open: ${name}`)
  })
  const nativeRead = fs.readFileSync
  const read = vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    const name = file instanceof URL ? fileURLToPath(file) : String(file)
    if (typeof file !== 'number' && contained(repository, name) !== null) {
      return Reflect.apply(nativeRead, fs, [file, ...args])
    }
    forbidden.push(`read: ${name}`)
    throw new Error(`native state read: ${name}`)
  }) as typeof fs.readFileSync)
  try {
    const checks = recoveryRuntime(recoveryHost(windows))
    for (const name of names) await checks[name]!()
    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
    expect(forbidden).toEqual([])
  } finally {
    read.mockRestore()
    open.mockRestore()
    for (const spy of spies) spy.mockRestore()
  }
})

it.each(['D:\\fixture\\recovery', '\\\\server\\share\\fixture\\recovery'])(
  'stores Windows-style state paths and file descriptors on the memory disk: %s', (root) => {
    const files = recoveryFiles()
    files.mkdirSync(root, { recursive: true })
    const directory = files.mkdtempSync(win32.join(root, 'case-'))
    expect(win32.dirname(directory)).toBe(root)
    expect(files.realpathSync.native(directory)).toBe(directory)
    const file = win32.join(directory, 'output.log')
    const descriptor = files.openSync(file, 'w', 0o600)
    files.writeSync(descriptor, 'pid=42001\n')
    expect(files.fstatSync(descriptor).isFile()).toBe(true)
    files.closeSync(descriptor)
    const renamed = win32.join(directory, 'renamed.log')
    files.renameSync(file, renamed)
    expect(files.readFileSync(renamed, 'utf8')).toBe('pid=42001\n')
    expect(files.readdirSync(directory)).toEqual(['renamed.log'])
    expect(files.existsSync(file)).toBe(false)
    files.rmSync(directory, { recursive: true })
    expect(files.existsSync(directory)).toBe(false)
    expect(files.existsSync(renamed)).toBe(false)
  })

it('creates a populated read-only brief and preserves exclusive-create semantics in memory', () => {
  const files = recoveryFiles()
  const root = hostDirectory('/fixture/readonly')
  files.mkdirSync(root, { recursive: true })
  const brief = join(root, 'brief.md')
  files.writeFileSync(brief, 'recovery brief\n', { flag: 'wx', mode: 0o400 })
  expect(files.readFileSync(brief, 'utf8')).toBe('recovery brief\n')
  expect(files.statSync(brief).mode & 0o777).toBe(0o400)
  expect(() => files.writeFileSync(brief, 'replacement', { flag: 'wx', mode: 0o400 })).toThrow()
  expect(files.readFileSync(brief, 'utf8')).toBe('recovery brief\n')
  expect(files.statSync(brief).mode & 0o777).toBe(0o400)
})

it('isolates recovery state and descriptors between memory volumes', () => {
  const first = recoveryFiles(), second = recoveryFiles()
  const root = hostDirectory('/fixture/isolated'), file = join(root, 'output.log')
  first.mkdirSync(root, { recursive: true })
  const descriptor = first.openSync(file, 'w')
  try {
    first.writeSync(descriptor, 'first volume')
    expect(second.existsSync(root)).toBe(false)
    expect(() => second.fstatSync(descriptor)).toThrow()
    expect(first.readFileSync(file, 'utf8')).toBe('first volume')
  } finally { first.closeSync(descriptor) }
})
