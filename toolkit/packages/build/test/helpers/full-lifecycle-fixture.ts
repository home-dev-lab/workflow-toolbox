import { createRequire } from 'node:module'
import { resolve, join } from 'node:path'
import { EventEmitter } from 'node:events'
import { moduleSandbox } from './module-sandbox.js'
import { privateFiles } from './private-files.js'
import { LifecycleGit } from './lifecycle-git-fixture.js'
import { expect } from 'vitest'
import { lifecycleSdkFixture } from './lifecycle-sdk-fixture.js'
type Server = { instance: { _registeredTools: Record<string, { handler: (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }> }> };
  state: () => Record<string, unknown>; ledger: () => { priorReviewRounds: { at: (index: number) => { findingDetails: unknown; blockingFindings: unknown[] } } }; requestStop: (reason: string) => boolean;
  finalizePartial: (reason: string) => { partial: Record<string, unknown> } }

export function fullLifecycleFixture() {
  const memory = privateFiles('full-lifecycle'), { fs, root: fixtureRoot } = memory
  fs.mkdirSync(join(fixtureRoot, 'home'))
  const process = { env: {} as Record<string, string>, pid: 42, platform: globalThis.process.platform, execPath: '/runtime/node',
    cwd: () => fixtureRoot, getuid: () => fs.statSync(fixtureRoot).uid, stdout: { write: () => {} }, stderr: { on: () => {}, write: () => {} } }
  const git = new LifecycleGit(memory, process.env)
  const spawnSync = (program: string, args: string[], options: Record<string, unknown>) => {
    try { return { status: 0, stdout: git.run(program, args, options), stderr: '' } }
    catch (error) { return { status: 128, stdout: '', stderr: (error as Error).message } }
  }
  class Clock extends globalThis.Date {
    constructor(value: string | number = 1_797_120_000_000 + memory.entries.size) { super(value) }
    static now() { return 1_797_120_000_000 + memory.entries.size }
  }
  const host = hostIdentity()
  const modules = { 'node:fs': host.fs(fs), 'node:child_process': { execFileSync: git.run, spawnSync, spawn: launcher(memory, process, git) },
    'node:os': { homedir: () => join(fixtureRoot, 'home'), tmpdir: () => fixtureRoot, userInfo: () => ({ homedir: join(fixtureRoot, 'home') }) } }
  const sandbox = moduleSandbox(modules, { process, console, Date: Clock, structuredClone, queueMicrotask,
    setTimeout: (callback: () => void) => { queueMicrotask(callback); return 1 }, clearTimeout: () => {} })
  const plugin = resolve(import.meta.dirname, '../../../../../plugin')
  const require = createRequire(import.meta.url)
  const sdkRequire = Object.assign((name: string) => require(name), { resolve: require.resolve })
  const skill = join(fixtureRoot, 'changelog.md'); fs.writeFileSync(skill, '---\nname: changelog\n---\n# Write release records\n')
  const create = sandbox.load(resolve(plugin, 'bin/lib/sdk-pilot-lifecycle-server.mjs')).createLifecycleServer as (options: Record<string, unknown>) => Server
  return { ...memory, dispose: () => { memory.dispose(); host.dispose() }, get entries() { return memory.entries }, process, Date: Clock, spawnSync, execFileSync: git.run, load: sandbox.load,
    createLifecycleServer: (options: Record<string, unknown>) => create({ git: git.run, sdk: lifecycleSdkFixture, sdkRequire, executorEnv: {}, changelogSkillPath: skill, ...options }) }
}

// The fixture process runs outside any user namespace: production's /proc/self/uid_map read gets the identity map
// from a file of its own private directory (the answer lane-private-host gives), never the runner's own map. The file
// lives outside the fixture root, whose entries drive the fixture clock and the Git double.
function hostIdentity() {
  const files = privateFiles('full-lifecycle-host')
  const uidMap = join(files.root, 'uid_map')
  files.fs.writeFileSync(uidMap, '         0          0 4294967295\n')
  const withIdentity = (base: typeof files.fs) => ({ ...base, readFileSync: ((file: unknown, ...args: unknown[]) =>
    (base.readFileSync as (...all: unknown[]) => unknown)(file === '/proc/self/uid_map' ? uidMap : file, ...args)) as typeof base.readFileSync })
  return { fs: withIdentity, dispose: files.dispose }
}

function launcher(memory: ReturnType<typeof privateFiles>, process: Record<string, unknown>, git: LifecycleGit) {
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

function relativeFiles(fs: ReturnType<typeof privateFiles>['fs'], cwd: string) {
  const at = (file: string | number) => typeof file === 'number' ? file : resolve(cwd, file)
  return { ...fs, readFileSync: (file: string, encoding: BufferEncoding) => fs.readFileSync(at(file), encoding),
    writeFileSync: (file: string, text: string) => fs.writeFileSync(at(file), text),
    appendFileSync: (file: string, text: string) => fs.appendFileSync(String(at(file)), text),
    mkdirSync: (file: string) => fs.mkdirSync(String(at(file))), chmodSync: (file: string, mode: number) => fs.chmodSync(String(at(file)), mode),
    renameSync: (from: string, to: string) => fs.renameSync(String(at(from)), String(at(to))),
    rmSync: (file: string, opts: Parameters<typeof fs.rmSync>[1]) => fs.rmSync(String(at(file)), opts),
    symlinkSync: (value: string, file: string) => fs.symlinkSync(value, String(at(file))) }
}
