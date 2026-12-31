import * as fs from 'node:fs'
import * as promises from 'node:fs/promises'
import * as path from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { expect } from 'vitest'
import { moduleSandbox } from './module-sandbox.js'
import { processEnds } from './process-ends.mjs'

const bin = path.resolve(import.meta.dirname, '../../../../../plugin/bin')
// Native filesystem adapter: application paths are owned by each mkdtemp fixture.
export const snapshotFiles = fs
type Fixture = { root: string; repo: string; config: string; module: string; variable: string; kind: string; marker: string; args: string[]; platform: string | undefined }
type Options = { cwd: string; env: Record<string, string | undefined> }

export async function admissionSnapshotRun(f: Fixture, options: Options) {
  const state = runtimeState(f, options)
  const modules = { ...runtimeModules(f, state), 'node:path': { ...path, resolve: (...parts: string[]) => path.resolve(options.cwd, ...parts) } }
  const runtime = moduleSandbox(modules, state.globals, file => instrumentSource(file, f))
  runtime.load(path.join(bin, `wt-${f.kind}.mjs`))
  await state.finished
  return { status: state.process.exitCode ?? 0, stdout: state.stdout, stderr: state.stderr, signal: null, error: undefined }
}

function runtimeState(f: Fixture, options: Options) {
  const events = new EventEmitter()
  const timers = new Map<number, { fn: () => void; ms: number }>()
  let finish!: () => void
  let status: number | undefined
  const finished = new Promise<void>(resolve => { finish = resolve })
  const state = { done: false, interrupted: false, stdout: '', stderr: '', serial: 0, timers }
  const process = Object.assign(events, { env: options.env, argv: ['node', path.join(bin, `wt-${f.kind}.mjs`), ...f.args],
    platform: globalThis.process.platform, pid: 42, execPath: 'node', cwd: () => options.cwd,
    get exitCode() { return status }, set exitCode(code: number | undefined) { status = code; finish() },
    exit: (code: number) => { process.exitCode = code; state.done = true; finish() },
    kill: (pid: number, signal: string) => { expect(pid).toBe(42); state.interrupted = true; events.emit(signal); return true },
    stdout: { write: (text: string) => { state.stdout += text; return true } },
    stderr: { write: (text: string) => { state.stderr += text; return true } } })
  const ends = processEnds(process, code => { status = code; finish() })
  const globals = { process, Date: runtimeClock(), performance: { now: () => 0 }, AbortController, AbortSignal, queueMicrotask,
    setTimeout: (fn: () => void, ms: number) => {
      const id = ++state.serial; timers.set(id, { fn, ms })
      if (state.interrupted && ms === 1000) queueMicrotask(fn)
      return id
    },
    clearTimeout: (id: number) => timers.delete(id), console }
  return Object.assign(state, { process: ends, globals, finished })
}
type State = ReturnType<typeof runtimeState>

function runtimeClock() {
  let tick = 1780401600000
  return class Clock extends Date {
    constructor(value: string | number = tick++) { super(value) }
    static override now() { return tick++ }
  }
}

function runtimeModules(f: Fixture, state: State) {
  const filesystem = recordedFilesystem(f, state)
  const child = { spawn: (binary: string, args: string[], options: Options) => binary === 'git' ? gitChild(f, args) : modelChild(f, state, binary, args, options),
    spawnSync: () => { throw new Error('unexpected synchronous process') }, fork: admissionFork(f, state) }
  const fence = { verifyOpencodeSkillFence: () => ({ ok: true }), verifyEffectiveOpencodeSkillDiscovery: () => ({ ok: true }),
    opencodeChildEnv: (env: unknown) => env,
    spawnOpencode: (run: (binary: string, args: string[], options: Options) => unknown, binary: string, args: string[], options: Options) => args[0] === 'providers' ? { status: 0 } : run(binary, args, options) }
  const sdk = { resolveAgentSdkRequire: () => () => ({ query: sdkQuery(f, state) }) }
  return { 'node:fs': filesystem, 'node:fs/promises': guardedPromises(f), 'node:os': { tmpdir: () => path.join(f.root, 'temp'), homedir: () => path.join(f.root, 'home') },
    'node:child_process': child, 'node:perf_hooks': { performance: { now: () => 0 } },
    './lib/opencode-skill-fence.mjs': fence, './lib/resolved-binary.mjs': { resolvedBinary: () => 'sealed' },
    './sdk-resolution.mjs': sdk, './lib/sdk-resolution.mjs': sdk,
    './lib/host/process-signal-boundary.mjs': { reapProcessFamily: () => { state.process.emit('model-stop'); return 0 } } }
}

function gitChild(f: Fixture, args: string[]) {
  expect(args.slice(0, 2)).toEqual(['-C', f.repo])
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true })
  queueMicrotask(() => {
    const marker = path.join(f.repo, '.git')
    const tracked = fs.existsSync(marker) && fs.lstatSync(marker).isDirectory()
    const command = args.slice(2)
    if (!tracked) {
      expect(command).toEqual(['rev-parse', '--is-inside-work-tree'])
      child.stderr.emit('data', Buffer.from('not a git repository')); child.emit('close', 128); return
    }
    const responses: Record<string, string> = {
      '["rev-parse","--is-inside-work-tree"]': 'true\n', '["rev-parse","--show-prefix"]': '\n',
      '["ls-files","--cached","--deduplicate","--full-name","-z","--","."]': 'source.txt\0',
    }
    expect(Object.keys(responses)).toContain(JSON.stringify(command))
    child.stdout.emit('data', Buffer.from(responses[JSON.stringify(command)]!)); child.emit('close', 0)
  })
  return child
}

function guardedPromises(f: Fixture) {
  return { ...promises, lstat: (async (file: fs.PathLike, ...args: []) => {
    if (path.basename(String(file)) === '.git' && !String(file).startsWith(f.root + path.sep)) {
      throw Object.assign(new Error('no fixture ancestor marker'), { code: 'ENOENT' })
    }
    return promises.lstat(file, ...args)
  }) as typeof promises.lstat }
}

function recordedFilesystem(f: Fixture, state: State) {
  const absolute = (file: fs.PathLike) => typeof file === 'string' && !path.isAbsolute(file) ? `${state.process.cwd()}${path.sep}${file}` : file
  const realpath = Object.assign((file: fs.PathLike) => fs.realpathSync(absolute(file)), { native: (file: fs.PathLike) => fs.realpathSync.native(absolute(file)) })
  return { ...fs, realpathSync: realpath, existsSync: (file: fs.PathLike) => fs.existsSync(absolute(file)),
    statSync: ((file: fs.PathLike, options?: fs.StatSyncOptions) => fs.statSync(absolute(file), options)) as typeof fs.statSync,
    mkdtempSync: (prefix: string) => {
    if (prefix.includes('wt-admission-') && prefix.includes('requests-') && mode(f, 'request') === 'fail') {
      throw Object.assign(new Error('snapshot prompts denied'), { code: 'EACCES' })
    }
    const root = fs.mkdtempSync(prefix)
    if (path.basename(root).startsWith('wt-admission-')) fs.writeFileSync(path.join(f.root, 'snapshot-root'), root)
    return root
  }, cpSync: ((...args: Parameters<typeof fs.cpSync>) => {
    if (mode(f, 'copy') === 'fail') throw new Error('injected copy error')
    return fs.cpSync(...args)
  }) as typeof fs.cpSync, chmodSync: (file: fs.PathLike, bits: number) => {
    if ([0o444, 0o555, 0o500].includes(bits) && mode(f, 'permissions') === 'fail') throw Object.assign(new Error('injected permission error'), { code: 'EACCES' })
    return fs.chmodSync(file, bits)
  }, readFileSync: ((file: fs.PathOrFileDescriptor, ...args: []) => {
    if (String(file) === path.join(f.config, 'settings.json') && fs.existsSync(path.join(f.root, 'remove-profile'))) {
      fs.renameSync(f.config, path.join(f.root, 'removed-profile'))
    }
    return fs.readFileSync(file, ...args)
  }) as typeof fs.readFileSync }
}

function mode(f: Fixture, name: string) { return fs.readFileSync(path.join(f.root, `${name}-mode`), 'utf8') }

function instrumentSource(file: string, f: Fixture) {
  const source = fs.readFileSync(file, 'utf8')
  const name = path.basename(file)
  if (name === 'wt-opencode-envelope.mjs') return source.replace('process.exit(3)', 'return process.exit(3)')
  if (name === 'admission-containment.mjs' && f.platform && f.platform !== 'native') {
    return source.replace('return { platform: process.platform, fork }', `return { platform: ${JSON.stringify(f.platform)}, fork }`)
  }
  if (name === 'admission-snapshot-copy.mjs' && mode(f, 'copy') === 'fail') {
    return source.replace('export async function copyBoundedSnapshot(', 'async function originalCopyBoundedSnapshot(')
      + '\nexport async function copyBoundedSnapshot() { throw new Error("injected copy error") }'
  }
  return source
}

function admissionFork(f: Fixture, state: State) {
  return (entry: string, args: string[], options: { env: unknown; stdio: string[] }) => {
    expect(entry).toBe(path.join(bin, 'lib/host/admission-process.mjs'))
    expect(args).toEqual(['node'])
    expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe', 'ipc', 'pipe'])
    expect(options.env).toBe(state.process.env)
    const child = Object.assign(new EventEmitter(), { pid: 43, exitCode: 0, signalCode: null, connected: false,
      stdout: new PassThrough(), stderr: new PassThrough(), stdio: [] as unknown[],
      send: (message: { options: { repo: string; request: string }; admission: { path: string }; moduleVariable: string }) => {
        void executePolicy(f, state, message).then(refusal => child.emit('message', { refusal }), error => child.emit('message', { error: error.message }))
      } })
    const shutdown = Object.assign(new PassThrough(), { end: () => { child.emit('exit', 0); return shutdown } })
    child.stdio[4] = shutdown
    return child
  }
}

async function executePolicy(f: Fixture, state: State, message: { options: { repo: string; request: string }; admission: { path: string }; moduleVariable: string }) {
  const policyProcess = Object.assign(Object.create(state.process), { env: { ...state.process.env, WT_TEST_ADMISSION_CALLER_PID: '42' } })
  const loaded = moduleSandbox({ 'node:fs': fs }, { ...state.globals, process: policyProcess })
    .load(message.admission.path).default as (options: unknown) => unknown
  const verdict = loaded(message.options)
  if (state.interrupted) return `${message.moduleVariable}: interrupted during admission`
  const result = await verdict
  afterPolicy(f, message.options)
  return typeof result === 'string' ? `${message.moduleVariable}: ${result}` : result
}

function afterPolicy(f: Fixture, options: { repo: string; request: string }) {
  if (fs.existsSync(path.join(f.root, 'race'))) {
    fs.writeFileSync(path.join(f.repo, 'late-private.txt'), 'synthetic private detail')
    fs.writeFileSync(path.join(f.repo, 'source.txt'), 'changed caller source')
    fs.writeFileSync(path.join(f.root, 'input.md'), 'changed caller request')
    fs.writeFileSync(path.join(f.config, 'settings.json'), '{invalid after resolution')
  }
  if (fs.existsSync(path.join(f.root, 'probe-readonly'))) {
    const paths = [path.join(options.repo, 'post-scan.txt'), path.join(options.repo, 'source.txt'), fs.statSync(options.request).isDirectory() ? path.join(options.request, 'post-scan.md') : options.request]
    const errors = paths.map(file => { try { fs.writeFileSync(file, 'not admitted'); return null } catch (error) { return (error as NodeJS.ErrnoException).code } })
    fs.writeFileSync(path.join(f.root, 'readonly.json'), JSON.stringify(errors))
  }
}

function modelChild(f: Fixture, state: State, binary: string, args: string[], options: Options) {
  expect(binary).toBe('sealed')
  expect(args[0]).toBe('run')
  expect(args.slice(-4, -2)).toEqual(['--format', 'json'])
  const task = fs.readFileSync(args[args.indexOf('-f') + 1]!, 'utf8')
  const child = Object.assign(new EventEmitter(), { pid: 44, stdout: new PassThrough(), stderr: new PassThrough(),
    kill: (signal: string) => { queueMicrotask(() => child.emit('close', null, signal)); return true } })
  state.process.once('model-stop', () => child.kill('SIGTERM'))
  queueMicrotask(() => {
    if (interruptModel(f, state, task)) return
    recordModel(f, options.cwd, task, options.env)
    child.stdout.emit('data', Buffer.from('{"part":{"type":"text","text":"SEALED ANSWER"}}\n'))
    child.emit('close', task.includes('model-error') ? 9 : 0, null)
  })
  return child
}

function interruptModel(f: Fixture, state: State, task: string) {
  if (!/signal-model|quit-model|repeat-termination/.test(task)) return false
  fs.writeFileSync(path.join(f.root, 'model-started'), 'yes')
  state.process.kill(42, task.includes('quit-model') ? 'SIGQUIT' : 'SIGTERM')
  if (task.includes('repeat-termination')) state.process.kill(42, 'SIGTERM')
  return true
}

function recordModel(f: Fixture, cwd: string, task: string, env: Record<string, string | undefined>) {
  expect(env.TMPDIR).toBeDefined()
  fs.writeFileSync(path.join(env.TMPDIR!, 'model-scratch'), 'runtime scratch')
  fs.appendFileSync(f.marker, JSON.stringify({ cwd, task, files: fs.readdirSync(cwd, { recursive: true }), alive: fs.existsSync(cwd), source: fs.readFileSync(path.join(cwd, 'source.txt'), 'utf8') }) + '\n')
}

function sdkQuery(f: Fixture, state: State) {
  return async function* ({ prompt, options }: { prompt: string; options: { cwd: string; env: Record<string, string | undefined> } }) {
    if (interruptModel(f, state, prompt)) throw new Error('sealed model cancelled')
    recordModel(f, options.cwd, prompt, options.env)
    if (prompt.includes('model-error')) throw new Error('sealed model failed')
    yield { type: 'result', result: 'SEALED ANSWER' }
  }
}
