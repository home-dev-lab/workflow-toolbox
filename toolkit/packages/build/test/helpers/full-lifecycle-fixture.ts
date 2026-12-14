import { createRequire } from 'node:module'
import { resolve, dirname, join } from 'node:path'
import { fixtureKey, fixtureRoot } from './fixture-path.js'
import { EventEmitter } from 'node:events'
import { moduleSandbox } from './module-sandbox.js'
import { memoryFiles } from './memory-files.js'
import { LifecycleGit } from './lifecycle-git-fixture.js'
import { expect } from 'vitest'
import { lifecycleSdkFixture } from './lifecycle-sdk-fixture.js'
type Server = { instance: { _registeredTools: Record<string, { handler: (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }> }> };
  state: () => Record<string, unknown>; ledger: () => { priorReviewRounds: { at: (index: number) => { findingDetails: unknown; blockingFindings: unknown[] } } }; requestStop: (reason: string) => boolean;
  finalizePartial: (reason: string) => { partial: Record<string, unknown> } }

export function fullLifecycleFixture() {
  const memory = memoryFiles(), { fs } = memory
  fs.mkdirSync(fixtureRoot); fs.mkdirSync(join(fixtureRoot, 'home'))
  const process = { env: {} as Record<string, string>, pid: 42, platform: 'linux', execPath: '/runtime/node',
    cwd: () => fixtureRoot, getuid: () => 1000, stdout: { write: () => {} }, stderr: { on: () => {}, write: () => {} } }
  const git = new LifecycleGit(memory, process.env)
  const spawnSync = (program: string, args: string[], options: Record<string, unknown>) => {
    try { return { status: 0, stdout: git.run(program, args, options), stderr: '' } }
    catch (error) { return { status: 128, stdout: '', stderr: (error as Error).message } }
  }
  class Clock extends globalThis.Date {
    constructor(value: string | number = 1_797_120_000_000 + memory.entries.size) { super(value) }
    static now() { return 1_797_120_000_000 + memory.entries.size }
  }
  const files = { ...fs, lstatSync: (file: string, options?: { throwIfNoEntry?: boolean }) => {
    if (options?.throwIfNoEntry === false && !fs.existsSync(file)) return undefined
    return fs.lstatSync(file)
  }, renameSync: (source: string, target: string) => {
    if (!fs.statSync(source).isDirectory()) return fs.renameSync(source, target)
    copyTree(memory, source, target); fs.rmSync(source, { recursive: true })
  }, cpSync: (source: string, target: string) => copyTree(memory, source, target) }
  const modules = { 'node:fs': files, 'node:child_process': { execFileSync: git.run, spawnSync, spawn: launcher(memory, process, git) },
    'node:os': { homedir: () => join(fixtureRoot, 'home'), tmpdir: () => fixtureRoot, userInfo: () => ({ homedir: join(fixtureRoot, 'home') }) } }
  const sandbox = moduleSandbox(modules, { process, console, Date: Clock, structuredClone, queueMicrotask,
    setTimeout: (callback: () => void) => { queueMicrotask(callback); return 1 }, clearTimeout: () => {} })
  const plugin = resolve(import.meta.dirname, '../../../../../plugin')
  fs.mkdirSync(resolve(plugin, 'packs'), { recursive: true })
  const require = createRequire(import.meta.url)
  const sdkRequire = Object.assign((name: string) => require(name), { resolve: require.resolve })
  const skill = join(fixtureRoot, 'changelog.md'); fs.writeFileSync(skill, '---\nname: changelog\n---\n# Write release records\n')
  const create = sandbox.load(resolve(plugin, 'bin/lib/sdk-pilot-lifecycle-server.mjs')).createLifecycleServer as (options: Record<string, unknown>) => Server
  return { ...memory, process, Date: Clock, spawnSync, execFileSync: git.run, load: sandbox.load,
    createLifecycleServer: (options: Record<string, unknown>) => create({ git: git.run, sdk: lifecycleSdkFixture, sdkRequire, executorEnv: {}, changelogSkillPath: skill, ...options }) }
}

function copyTree(memory: ReturnType<typeof memoryFiles>, source: string, target: string) {
  source = fixtureKey(source)
  memory.fs.mkdirSync(target, { recursive: true })
  for (const [name, value] of [...memory.entries]) {
    if (!name.startsWith(`${source}/`)) continue
    const destination = target + name.slice(source.length)
    if (value.directory) memory.fs.mkdirSync(destination, { recursive: true })
    else { memory.fs.mkdirSync(dirname(destination), { recursive: true }); memory.fs.writeFileSync(destination, value.content) }
  }
}

function launcher(memory: ReturnType<typeof memoryFiles>, process: Record<string, unknown>, git: LifecycleGit) {
  return (binary: string, args: string[], options: { cwd: string; env: Record<string, string>; stdio: [string, number, number] }) => {
    expect(binary).toBe('/runtime/node')
    const child = new EventEmitter(), { fs } = memory
    queueMicrotask(() => {
      let signal: string | null = null
      const context = { ...process, argv: [binary, ...args], env: options.env, exitCode: 0,
        stdout: { write: (text: string) => fs.writeFileSync(options.stdio[1], text) }, stderr: { write: (text: string) => fs.writeFileSync(options.stdio[2], text) },
        kill: (_pid: number, value: string) => { signal = value } }
      const localFiles = relativeFiles(fs, options.cwd)
      const spawnSync = (program: string, args: string[]) => ({ status: 0, stdout: git.run(program, args, { cwd: options.cwd }) })
      try {
        moduleSandbox({ 'node:fs': localFiles, 'node:child_process': { spawnSync } }, { process: context, Atomics, SharedArrayBuffer, Int32Array },
          file => String(fs.readFileSync(file, 'utf8'))).load(args[0]!)
        child.emit('close', context.exitCode, signal)
      } catch (error) { child.emit('error', error) }
    })
    return child
  }
}

function relativeFiles(fs: ReturnType<typeof memoryFiles>['fs'], cwd: string) {
  const at = (file: string | number) => typeof file === 'number' ? file : resolve(cwd, file)
  return { ...fs, readFileSync: (file: string, encoding: unknown) => fs.readFileSync(at(file), encoding),
    writeFileSync: (file: string, text: string) => fs.writeFileSync(at(file), text),
    appendFileSync: (file: string, text: string) => fs.appendFileSync(String(at(file)), text),
    mkdirSync: (file: string) => fs.mkdirSync(String(at(file))), chmodSync: (file: string, mode: number) => fs.chmodSync(String(at(file)), mode),
    renameSync: (from: string, to: string) => fs.renameSync(String(at(from)), String(at(to))),
    rmSync: (file: string, opts: Parameters<typeof fs.rmSync>[1]) => fs.rmSync(String(at(file)), opts),
    symlinkSync: (value: string, file: string) => { fs.writeFileSync(String(at(file)), value); fs.chmodSync(String(at(file)), 0o120000) } }
}
