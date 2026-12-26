import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { resolve, relative, basename, dirname, join } from 'node:path'
import { fixtureKey } from './fixture-path.js'
import { readFileSync } from 'node:fs'
import { moduleSandbox } from './module-sandbox.js'
import { privateFiles } from './private-files.js'
import { expect } from 'vitest'

export function snapshotBoundsFixture() {
  const memory = privateFiles('snapshot-bounds'), { fs, root: fixtureRoot } = memory
  const tracked = new Map<string, string[]>()
  const timers = new Map<number, () => void>()
  let serial = 0
  const spawn = (binary: string, args: string[], options: Record<string, unknown>) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true })
    expect(args[0]).toBe('-C'); assertSpawnOptions(options, fixtureRoot)
    queueMicrotask(() => emitGit(child, binary, args, tracked))
    return child
  }
  const modules = { 'node:fs': fs, 'node:fs/promises': memory.promises, 'node:child_process': { spawn },
    'node:os': { tmpdir: () => fixtureRoot, homedir: () => join(fixtureRoot, 'home') }, 'node:perf_hooks': { performance: { now: () => 0 } } }
  modules['node:fs/promises'] = { ...memory.promises, lstat: (async (file, ...args) => {
    if (basename(String(file)) === '.git' && !fixtureKey(String(file)).startsWith(`${fixtureKey(fixtureRoot)}/`)) {
      throw Object.assign(new Error('fixture ancestor has no Git marker'), { code: 'ENOENT' })
    }
    return memory.promises.lstat(file, ...args)
  }) as typeof memory.promises.lstat }
  const process = { env: {}, platform: globalThis.process.platform, cwd: () => fixtureRoot, on: () => {}, once: () => {}, removeListener: () => {} }
  const globals = { process, console, AbortController, AbortSignal, queueMicrotask,
    setTimeout: (fn: () => void) => { timers.set(++serial, fn); return serial }, clearTimeout: (id: number) => timers.delete(id) }
  const sandbox = moduleSandbox(modules, globals)
  const root = resolve(import.meta.dirname, '../../../../../plugin/bin/lib/host')
  function instrument(name: string, transform: (source: string) => string) {
    const file = resolve(root, name)
    return moduleSandbox(modules, globals, sourceFile => sourceFile === file ? transform(readFileSync(sourceFile, 'utf8')) : readFileSync(sourceFile, 'utf8')).load(file)
  }
  return { ...memory, rootDirectory: fixtureRoot, tracked, timers, load: sandbox.load, instrument, root, snapshot: sandbox.load(resolve(root, 'second-opinion-snapshot.mjs')),
    budget: sandbox.load(resolve(root, 'admission-snapshot-budget.mjs')) }
}

function assertSpawnOptions(options: Record<string, unknown>, fixtureRoot: string) {
  const env = options.env as Record<string, string>
  expect(options).toEqual({ env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  const config = env.GIT_CONFIG_GLOBAL!
  expect(basename(config)).toBe('config')
  expect(relative(fixtureRoot, dirname(config))).toMatch(/^wt-snapshot-git-[A-Za-z0-9]+$/)
  expect(env).toEqual({ LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config,
    GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' })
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
