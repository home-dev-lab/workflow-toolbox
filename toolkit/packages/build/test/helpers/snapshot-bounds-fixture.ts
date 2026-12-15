import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { resolve, relative, basename, dirname, join } from 'node:path'
import { fixtureKey, fixtureRoot } from './fixture-path.js'
import { readFileSync } from 'node:fs'
import { moduleSandbox } from './module-sandbox.js'
import { snapshotMemoryFiles } from './snapshot-memory-files.js'
import { expect } from 'vitest'

export function snapshotBoundsFixture() {
  const memory = snapshotMemoryFiles(), { fs } = memory
  fs.mkdirSync(fixtureRoot)
  const tracked = new Map<string, string[]>()
  const timers = new Map<number, () => void>()
  let serial = 0
  const spawn = (binary: string, args: string[], options: Record<string, unknown>) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true })
    expect(args[0]).toBe('-C'); assertSpawnOptions(options)
    queueMicrotask(() => emitGit(child, binary, args, tracked))
    return child
  }
  const execFileSync = fifoCreator(memory)
  const files = { ...fs, lstatSync: (file: string) => {
    const stat = fs.lstatSync(file)
    return memory.entries.get(fixtureKey(file))?.mode === 0o010600 ? { ...stat, isFile: () => false } : stat
  } }
  const promises = { ...memory.promises, open: async (file: string, flags: string | number) => {
    const handle = await memory.promises.open(file, flags) as { stat: () => Promise<unknown> }
    if (memory.entries.get(fixtureKey(file))?.mode === 0o010600) handle.stat = async () => files.lstatSync(file)
    return handle
  } }
  const modules = { 'node:fs': files, 'node:fs/promises': promises, 'node:child_process': { spawn, execFileSync },
    'node:os': { tmpdir: () => fixtureRoot, homedir: () => join(fixtureRoot, 'home') }, 'node:perf_hooks': { performance: { now: () => 0 } } }
  const process = { env: {}, platform: 'linux', cwd: () => fixtureRoot, on: () => {}, once: () => {}, removeListener: () => {} }
  const globals = { process, console, AbortController, AbortSignal, queueMicrotask,
    setTimeout: (fn: () => void) => { timers.set(++serial, fn); return serial }, clearTimeout: (id: number) => timers.delete(id) }
  const sandbox = moduleSandbox(modules, globals)
  const root = resolve(import.meta.dirname, '../../../../../plugin/bin/lib/host')
  function instrument(name: string, transform: (source: string) => string) {
    const file = resolve(root, name)
    return moduleSandbox(modules, globals, sourceFile => sourceFile === file ? transform(readFileSync(sourceFile, 'utf8')) : readFileSync(sourceFile, 'utf8')).load(file)
  }
  return { ...memory, tracked, timers, load: sandbox.load, instrument, root, snapshot: sandbox.load(resolve(root, 'second-opinion-snapshot.mjs')),
    budget: sandbox.load(resolve(root, 'admission-snapshot-budget.mjs')) }
}

function assertSpawnOptions(options: Record<string, unknown>) {
  const env = options.env as Record<string, string>
  expect(options).toEqual({ env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  const config = env.GIT_CONFIG_GLOBAL!
  expect(basename(config)).toBe('config')
  expect(relative(fixtureRoot, dirname(config))).toMatch(/^wt-snapshot-git-\d+$/)
  expect(env).toEqual({ LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config,
    GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' })
}

function fifoCreator(memory: ReturnType<typeof snapshotMemoryFiles>) {
  return (binary: string, args: string[]) => {
    expect(binary).toBe('mkfifo'); expect(args).toHaveLength(1)
    memory.fs.writeFileSync(args[0]!, '')
    memory.entries.get(fixtureKey(args[0]!))!.mode = 0o010600
  }
}

function emitGit(child: EventEmitter & { stdout: PassThrough; stderr: PassThrough }, binary: string, args: string[], tracked: Map<string, string[]>) {
  if (binary !== 'git') { child.emit('error', Object.assign(new Error('missing git'), { code: 'ENOENT' })); return }
  const repo = fixtureKey(args[1]!), command = args.slice(2)
  const root = [...tracked.keys()].find(root => repo === fixtureKey(root) || repo.startsWith(`${fixtureKey(root)}/`))
  if (!root) { child.stderr.emit('data', Buffer.from('not a git repository')); child.emit('close', 128); return }
  let output = ''
  if (JSON.stringify(command) === '["rev-parse","--is-inside-work-tree"]') output = 'true\n'
  else if (JSON.stringify(command) === '["rev-parse","--show-prefix"]') output = repo === fixtureKey(root) ? '\n' : `${repo.slice(fixtureKey(root).length + 1)}/\n`
  else if (JSON.stringify(command) === '["ls-files","--cached","--deduplicate","--full-name","-z","--","."]') output = tracked.get(root)!.filter(name => repo === fixtureKey(root) || name.startsWith(`${repo.slice(fixtureKey(root).length + 1)}/`)).map(name => `${name}\0`).join('')
  else throw new Error(`unscripted git ${JSON.stringify(command)}`)
  child.stdout.emit('data', Buffer.from(output)); child.emit('close', 0)
}
