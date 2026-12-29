import { describe, expect, it } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

type Core = {
  inspectProcess: (pid: number, options: object) => unknown
  classifyLane: (record: object, options: object) => { worker: string }
}
type Helper = { parentAlive: (pid: number, start: null, options: object) => boolean }
type Signals = { readProcessExecutionState: (platform: string, invoke: object, pid: number) => { status: string } }
type Census = { readCensus: (options: object) => { rows: Map<string, unknown> } }
type Cpu = { createTsCpuReader: (options: object) => { census: (pids: number[]) => Promise<{ processes: unknown[] }> } }
type Session = { inspectSession: (procfs: object, census: object, pid: string, plugin: string, files: object) => { vanished: number; reason: string | null } }
type Deadline = { activityEvidence: (options: object) => { descendants: number[] } }

function stat(state: string, name = 'worker') {
  return `42 (${name}) ${[state, 1, 42, ...Array<string>(16).fill('0'), 100].join(' ')}`
}

function fixture(text: string, missingCwd = false, vanished = false) {
  const calls: string[] = []
  const read = (file: string) => {
    calls.push(file)
    if (file.endsWith('/cmdline')) return 'node\0worker\0'
    if (vanished && calls.filter(value => value.endsWith('/stat')).length > 1) throw new Error('gone')
    return text
  }
  const host = moduleSandbox({ 'node:fs': { readFileSync: read, readlinkSync: () => {
    if (missingCwd) throw new Error('cwd unavailable')
    return '/synthetic'
  } } }, { process: { platform: 'linux', env: {}, pid: 99, stderr: { on() {}, write() {} } } })
  const load = (name: string) => host.load(new URL(`../../../../plugin/bin/lib/${name}.mjs`, import.meta.url))
  return { read, calls, core: load('lane-supervisor-core') as Core,
    helper: load('host/lane-helper-process') as Helper, signals: load('host/process-signals') as Signals,
    census: load('host/loaded-version/census') as Census, cpu: load('host/ts-cpu-sample') as Cpu,
    session: load('host/loaded-version/session') as Session, deadline: load('lane-deadline-core') as Deadline }
}

describe('process state ended letters', () => {
  it.each(['X', 'x', 'Z', 'R', 'S', 'D', 'T', 't', 'I'])('process state %s has consistent execution evidence', async (state) => {
    const f = fixture(stat(state))
    const ended = ['Z', 'X', 'x'].includes(state)
    expect(f.helper.parentAlive(42, null, { kill() {} })).toBe(!ended)
    expect(f.core.inspectProcess(42, { platform: 'linux' }) === null).toBe(ended)
    const fallback = fixture(stat(state), true)
    expect(fallback.core.inspectProcess(42, { platform: 'linux' }) === null).toBe(ended)
    expect(f.signals.readProcessExecutionState('linux', { kill() {}, read: () => ({ status: 'read', value: stat(state) }) }, 42).status).toBe(ended ? 'gone' : 'alive')
    const procfs = { listProcesses: () => ['42'], processDirectoryStat: () => ({ uid: 1 }), readProcessStat: () => stat(state) }
    expect(f.census.readCensus({ procfs }).rows.size).toBe(ended ? 0 : 1)
    expect((await f.cpu.createTsCpuReader({ platform: 'linux', read: f.read }).census([42])).processes.length).toBe(ended ? 0 : 1)
  })
})

describe('process state empty command and idle evidence', () => {
  it.each(['X', 'x', 'Z', 'S'])('process state %s shares empty-command exit evidence', (state) => {
    const f = fixture(stat(state))
    const procfs = { listDescriptors: () => [], readCommandLine: () => '', readProcessStat: () => stat(state) }
    const census = { children: new Map([['1', ['42']]]), rows: new Map([['42', { comm: 'node' }]]) }
    const result = f.session.inspectSession(procfs, census, '1', 'synthetic', {})
    expect(result.vanished).toBe(state === 'S' ? 0 : 1)
    expect(result.reason === null).toBe(state !== 'S')
  })

  it.each(['X', 'x', 'Z', 'S'])('process state %s shares idle descendant evidence', (state) => {
    const f = fixture(stat(state))
    const processes = [{ pid: 42, ppid: 1, state: 'S', cpuTicks: 0 }, { pid: 43, ppid: 42, state, cpuTicks: 0 }]
    const result = f.deadline.activityEvidence({ snapshot: { supported: true, processes }, worktree: { status: 'known' }, rootPid: 42, requireCpu: true })
    expect(result.descendants).toEqual(state === 'S' ? [43] : [])
  })
})

describe('process state unknown and platform boundaries', () => {
  it.each(['', '?', null])('process state %s never turns unreadable state into ended', (state) => {
    const f = fixture(stat('S'))
    expect(f.helper.parentAlive(42, null, { kill() {}, readState: () => state })).toBe(true)
    expect(f.signals.readProcessExecutionState('linux', { kill() {}, read: () => ({ status: 'read', value: stat(state ?? '') }) }, 42).status).toBe('unknown')
  })

  it.each(['darwin', 'win32'])('process state leaves %s unavailable without a Linux read', (platform) => {
    const f = fixture(stat('X'))
    const invoke = { kill() {}, read: () => { throw new Error('unexpected Linux read') } }
    expect(f.signals.readProcessExecutionState(platform, invoke, 42).status).toBe('unknown')
    const record = { runId: 'synthetic', state: 'running', workerPid: 42, workerArgv: ['node'], workerStartTime: 100 }
    expect(f.core.classifyLane(record, { platform, inspect: () => null, processExists: () => true,
      processState: () => 'X' }).worker).toBe('unknown')
  })
})

function validationRun(value: unknown, original: boolean, mutate = false) {
  const reads: string[] = []
  const expected = value && new Proxy(value as object, { get(target, key) {
    reads.push(String(key))
    return Reflect.get(target, key)
  } })
  const source = (file: string) => {
    let text = readFileSync(file, 'utf8')
    if (original) text = text.replace('!validExpectedIdentity(expected)', "!Number.isSafeInteger(expected?.pid) || expected.pid <= 1 || !Array.isArray(expected.argv) || !Number.isFinite(expected.startTime)")
    if (mutate) text = text.replace('expected.pid > 1', 'expected.pid > 42')
    return text
  }
  const sandbox = moduleSandbox({ 'node:fs': {}, './host/lane-diagnostics.mjs': {} }, { process: { platform: 'linux' } }, source)
  const core = sandbox.load(new URL('../../../../plugin/bin/lib/lane-supervisor-core.mjs', import.meta.url)) as Core
  // Exercise the extracted predicate through identityStatus with the same getter-backed identity.
  const record = { runId: 'synthetic', state: 'running', workerPid: 42, workerArgv: ['node'], workerStartTime: 100 }
  const actual = core.classifyLane(record, { inspect: () => null, processExists: () => false,
    processState: () => null, platform: 'linux' })
  const predicate = source(fileURLToPath(new URL('../../../../plugin/bin/lib/lane-supervisor-core.mjs', import.meta.url)))
  const body = original ? "return !(!Number.isSafeInteger(expected?.pid) || expected.pid <= 1 || !Array.isArray(expected.argv) || !Number.isFinite(expected.startTime))" : predicate.match(/function validExpectedIdentity\(expected\) \{([\s\S]*?)\n\}/)![1]
  return { actual, result: runInNewContext(`(function(expected) {${body}})(expected)`, { expected }), reads }
}

describe('process state identity validation comparison', () => {
  it.each([null, {}, { pid: 1 }, { pid: 42 }, { pid: 42, argv: [] }, { pid: 42, argv: [], startTime: 0 }])('process state validation preserves ordered reads for %j', (value) => {
    expect(validationRun(value, false)).toEqual(validationRun(value, true))
  })
  it('process state validation comparison detects a changed predicate', () => {
    const value = { pid: 42, argv: [], startTime: 0 }
    expect(validationRun(value, false, true)).not.toEqual(validationRun(value, true))
  })
})

describe('process state text and exit races', () => {
  it.each(['S', 'X', 'x', 'Z'])('process state %s uses the last closing parenthesis', (state) => {
    const f = fixture(stat(state, 'name) X (embedded'))
    const ended = state !== 'S'
    expect(f.helper.parentAlive(42, null, { kill() {} })).toBe(!ended)
    expect(f.core.inspectProcess(42, { platform: 'linux' }) === null).toBe(ended)
  })

  it('process state disappearing between fallback reads keeps inspection unknown', () => {
    const f = fixture(stat('S'), false, true)
    f.read('/proc/42/stat')
    expect(f.core.inspectProcess(42, { platform: 'linux' })).toBeNull()
    expect(f.calls.filter(file => file.endsWith('/stat'))).toHaveLength(3)
  })

  it.each(['X', 'x', 'Z', null, ''])('process state %s preserves classifier unknown evidence', (state) => {
    const f = fixture(stat('S'))
    const record = { runId: 'synthetic', state: 'running', workerPid: 42, workerArgv: ['node'], workerStartTime: 100 }
    expect(f.core.classifyLane(record, { platform: 'linux', inspect: () => null, processExists: () => true,
      processState: () => state }).worker).toBe(state ? 'gone' : 'unknown')
  })
})
