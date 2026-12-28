import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { EventEmitter } from 'node:events'
import { Volume, createFsFromVolume } from 'memfs'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const compiledAdmission = new Map()
const builtinAdapters = {
  fs: ({ fs }) => fs,
  'fs/promises': ({ fs }) => fs.promises,
  process: ({ process }) => process,
  os: ({ clock }) => ({ homedir: () => '/fixture', tmpdir: () => '/fixture', platform: () => 'linux',
    availableParallelism: () => 8, cpus: () => Array(8).fill({}), loadavg: () => [0],
    totalmem: () => 16 * 1024 ** 3, freemem: () => 8 * 1024 ** 3, uptime: () => clock.now / 1000,
    release: () => 'linux', userInfo: () => ({ homedir: '/fixture' }) }),
  child_process: ({ options }) => ({ spawn: options.spawn ?? (() => { throw new Error('unexpected real child') }),
    spawnSync: options.spawnSync ?? (() => ({ status: 1, stdout: '', stderr: '' })),
    execFileSync: () => { throw new Error('unexpected external command') } }),
}

export function copyAdmissionSources(fs, from, to) {
  fs.mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name), target = path.join(to, entry.name)
    if (entry.isDirectory()) copyAdmissionSources(fs, source, target)
    else if (entry.isFile()) fs.writeFileSync(target, readFileSync(source))
  }
}

// Execute the complete production module graph with case-owned files and clocks.
export function admissionRuntime(bin, options = {}) {
  const fs = options.fs ?? createFsFromVolume(new Volume())
  const clock = options.clock ?? { now: 100_000, timers: [], dead: new Set(), stderr: '', stdout: '' }
  const process = admissionProcess(clock)
  const context = admissionContext(fs, clock, process, options)
  const cache = new Map()
  const load = (file) => loadAdmissionModule(file, { bin, fs, clock, process, context, cache, load, options })
  fs.mkdirSync('/fixture', { recursive: true })
  const manifest = path.resolve(bin, '../.claude-plugin/plugin.json')
  fs.mkdirSync(path.dirname(manifest), { recursive: true })
  fs.writeFileSync(manifest, readFileSync(manifest))
  fs.mkdirSync('/proc', { recursive: true })
  fs.writeFileSync('/proc/meminfo', 'MemAvailable: 8388608 kB\n')
  fs.mkdirSync('/proc/123', { recursive: true })
  fs.writeFileSync('/proc/123/stat', `123 (fixture) S ${Array(18).fill('0').join(' ')} 7`)
  return { fs, clock, process, load: (file) => load(path.resolve(bin, file)),
    async tick(ms = 20) {
      clock.now += ms
      const ready = clock.timers.filter((timer) => timer.due <= clock.now)
      clock.timers = clock.timers.filter((timer) => timer.due > clock.now)
      for (const timer of ready) {
        if (timer.interval) { timer.due = clock.now + timer.interval; clock.timers.push(timer) }
        timer.fn()
      }
      for (let turn = 0; turn < 30; turn++) await Promise.resolve()
    } }
}

function admissionProcess(clock) {
  return Object.assign(new EventEmitter(), { pid: 123, ppid: 1, platform: 'linux', execPath: '/fixture/node',
    env: { HOME: '/fixture', WT_SUITE_LOCK_BROKER: '', WT_SUITE_LOCK_DIR: '/fixture/lock' }, argv: ['node', 'fixture'],
    cwd: () => '/fixture', getuid: () => 1000, geteuid: () => 1000, uptime: () => 0, hrtime: Object.assign(() => [0, 0], { bigint: () => BigInt(clock.now) * 1_000_000n }),
    stdout: { write: (text) => { clock.stdout += text; return true }, on() {} },
    stderr: { write: (text) => { clock.stderr += text; return true }, on() {} },
    kill(pid) { if (clock.dead.has(pid)) throw Object.assign(new Error('gone'), { code: 'ESRCH' }) },
  })
}

function admissionContext(fs, clock, process, options) {
  const DateDouble = class extends Date {
    constructor(...args) { super(...(args.length ? args : [clock.now])) }
    static now() { return clock.now }
  }
  const timer = (fn, ms = 0, interval = 0) => {
    const handle = { fn, due: clock.now + ms, interval, unref() {} }
    clock.timers.push(handle)
    return handle
  }
  const clear = (handle) => { clock.timers = clock.timers.filter((entry) => entry !== handle) }
  const performance = { now: () => clock.now, timeOrigin: 0 }
  return vm.createContext({ process, Date: DateDouble, performance, Buffer, URL, console,
    setTimeout: timer, clearTimeout: clear, setInterval: (fn, ms) => timer(fn, ms, ms), clearInterval: clear, setImmediate: queueMicrotask,
    AbortController, AbortSignal, TextEncoder, TextDecoder, SharedArrayBuffer, Int32Array,
    Atomics: { wait: (_array, _index, _value, ms) => { clock.now += ms; options.onPause?.(ms, fs, clock); return 'timed-out' } } })
}

function admissionBuiltin(name, state) {
  if (builtinAdapters[name]) return builtinAdapters[name](state)
  if (['net', 'http', 'https'].includes(name)) return { createConnection: () => { throw new Error('unexpected network') } }
  return require(`node:${name}`)
}

function loadAdmissionModule(file, state) {
  if (state.cache.has(file)) return state.cache.get(file).exports
  const module = { exports: {} }
  state.cache.set(file, module)
  const source = (state.options.source?.(file) ?? (state.fs.existsSync(file) ? state.fs.readFileSync(file, 'utf8') : readFileSync(file, 'utf8'))).replace(/^#![^\n]*/, '')
    .replace(/^if \(isInvokedDirectly\(import.meta.url\)\).*$/gm, '')
    .replaceAll('import.meta.url', JSON.stringify(pathToFileURL(file).href))
    .replaceAll('import.meta.dirname', JSON.stringify(path.dirname(file)))
  if (!compiledAdmission.has(source)) compiledAdmission.set(source, ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText)
  const code = compiledAdmission.get(source)
  const localRequire = (name) => name.startsWith('.') || path.isAbsolute(name) ? state.load(path.resolve(path.dirname(file), name))
    : admissionBuiltin(name.replace(/^node:/, ''), state)
  new vm.Script(`(function(require,module,exports){${code}\n})`, { filename: file })
    .runInContext(state.context)(localRequire, module, module.exports)
  return module.exports
}

export function runAdmissionSelftest(file, pattern, execute = execFileSync) {
  try {
    return execute(process.execPath, ['--test', ...(pattern ? ['--test-name-pattern', pattern] : []), file],
      { encoding: 'utf8', timeout: 180_000 })
  } catch (error) {
    throw new Error(`admission selftest failed: ${file}\nstatus=${error.status} signal=${error.signal}\nstdout:\n${error.stdout ?? ''}\nstderr:\n${error.stderr ?? ''}`, { cause: error })
  }
}

// Exit precedes pipe drainage. Assertions on captured diagnostics need close.
export const childClosed = (child) => new Promise((resolve, reject) => {
  child.once('error', reject)
  child.once('close', resolve)
})

export function legacyHeadScript({ lib, root, queued, acquired, release }) {
  return `import fs from 'node:fs';
const { acquireSuiteLock, releaseSuiteLock } = await import(${JSON.stringify(lib)});
const clock=Date.now();Date.now=()=>clock;
const lease = await acquireSuiteLock({root:${JSON.stringify(root)},priority:'P0',waitS:120,staleS:120,pollMs:10,argv:['fixture'],env:{},onQueuePlace:()=>{fs.writeFileSync(${JSON.stringify(queued)},'queued');while(!fs.existsSync(${JSON.stringify(queued + '.resume')}))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10)}});
fs.writeFileSync(${JSON.stringify(acquired)},'acquired');
await new Promise(resolve=>{const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(timer);resolve()}},10)});
releaseSuiteLock(lease,{exit:0});`
}

export async function requestMemoryStop({ read, watch, advance, wait }) {
  const state = read()
  const leaseId = state.holders[0].leaseId
  advance(Math.max(Date.now(), (state.lastStopConfirmedAt ?? 0) + 5001))
  await wait(() => {
    watch()
    return read().holders.some((holder) => holder.leaseId === leaseId && holder.stop?.cause === 'memory-pressure')
  }, 'memory stop must be published before waiting for a retry')
}
