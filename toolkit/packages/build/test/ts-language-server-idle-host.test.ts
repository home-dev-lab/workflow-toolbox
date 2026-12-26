import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'
import { inProcessCli } from './helpers/in-process-cli.mjs'

const scopeUrl = new URL('../../../../plugin/bin/lib/host/ts-cpu-scope.mjs', import.meta.url)
const priorityUrl = new URL('../../../../plugin/bin/lib/host/ts-priority.mjs', import.meta.url)
const processUrl = new URL('../../../../plugin/bin/lib/host/ts-process.mjs', import.meta.url)

it('launches a native backend in the verified low-weight scope', () => {
  const launch = vi.fn(), options = { stdio: 'pipe' }
  const loaded = inProcessCli(processUrl, { modules: {
    'node:child_process': { spawn: launch }, 'node:url': {},
    './ts-watch-count.mjs': {}, './ts-cpu-watchdog.mjs': {}, './ts-cpu-scope.mjs': {},
  } })
  loaded.exports.spawnTsProcess!('/backend', ['--lsp'], options, {
    launch, scope: () => ({ status: 'available', command: 'systemd-run', args: ['CPUWeight=1', '--'] }),
  })
  expect(launch).toHaveBeenCalledExactlyOnceWith('systemd-run', ['CPUWeight=1', '--', '/backend', '--lsp'], { stdio: 'pipe', detached: true })
})

it('reports the scheduling scope and lowers every existing Linux thread in order', () => {
  const stderr = new PassThrough(), calls: unknown[] = []
  let text = ''
  stderr.on('data', chunk => { text += chunk.toString() })
  const set = (pid: number, value: number) => calls.push(['set', pid, value])
  const get = (pid: number) => { calls.push(['get', pid]); return 19 }
  const loaded = inProcessCli(priorityUrl, { modules: {
    'node:os': { constants: { priority: { PRIORITY_LOW: 19 } }, setPriority: set, getPriority: get },
    'node:fs': { readdirSync: vi.fn(() => ['41', '101', '102', 'bad']) }, './ts-cpu-scope.mjs': {},
  } })
  expect(loaded.exports.lowerTsPriority!({ stderr })).toEqual({ status: 'lowered', priority: 19 })
  expect(calls).toEqual([['set', 0, 19], ['get', 0], ['set', 101, 19], ['get', 101], ['set', 102, 19], ['get', 102]])
  expect(text).toMatch(/cgroup.*thread.*WSL2.*Windows/)
})

it.each([0, 1, 7])('uses the default scope probe and preserves status %s', status => {
  const probe = vi.fn(() => ({ status }))
  const loaded = inProcessCli(scopeUrl, { modules: { 'node:child_process': { spawnSync: probe } } })
  const scope = loaded.exports.tsCpuScope!() as { status: string; args?: string[] }
  expect(scope.status).toBe(status === 0 ? 'available' : 'unavailable')
  expect(probe).toHaveBeenCalledExactlyOnceWith('systemd-run', [
    '--user', '--scope', '--quiet', '-p', 'CPUWeight=1', '--', '/fixture/node', '-e', expect.any(String),
  ], { timeout: 2000, stdio: 'ignore' })
  if (status === 0) expect(scope.args).toEqual(['--user', '--scope', '--quiet', '-p', 'CPUWeight=1', '--'])
  else expect(loaded.stderr).toContain('low-weight scope unavailable')
})

it.each(['1', '100'])('executes the actual cgroup probe program in-process (%s)', weight => {
  const paths: unknown[] = []
  const probe = vi.fn((_command: string, args: string[]) => {
    let status = 0
    const exited = new Error('exit')
    const readFileSync = (path: string, encoding: string) => {
      paths.push([path, encoding])
      return path === '/proc/self/cgroup' ? '9:cpu:/wrong\n0::/test\n' : weight
    }
    try { runInNewContext(args.at(-1)!, { require: () => ({ readFileSync }), process: { exit: (code: number) => { status = code; throw exited } } }) }
    catch (error) { if (error !== exited) throw error }
    return { status }
  })
  const loaded = inProcessCli(scopeUrl, { modules: { 'node:child_process': { spawnSync: probe } } })
  expect((loaded.exports.tsCpuScope!() as { status: string }).status).toBe(weight === '1' ? 'available' : 'unavailable')
  expect(paths).toEqual([['/proc/self/cgroup', 'utf8'], ['/sys/fs/cgroup/test/cpu.weight', 'utf8']])
})

it('attaches both monitors to the TLS spawn event, never to a native backend', () => {
  const child = new EventEmitter(), calls: unknown[] = []
  const launch = vi.fn(() => child)
  const loaded = inProcessCli(processUrl, { modules: {
    'node:child_process': { spawn: launch }, 'node:url': { fileURLToPath: () => '/fixture/preload.mjs', pathToFileURL: () => ({ href: 'file:///fixture/preload.mjs' }) },
    './ts-watch-count.mjs': { monitorTsserverWatches: (value: unknown) => calls.push(['watches', value]) },
    './ts-cpu-watchdog.mjs': { monitorTsserverCpu: (value: unknown) => calls.push(['cpu', value]) },
    './ts-cpu-scope.mjs': { tsCpuScope: () => ({ status: 'unavailable' }) },
  }, globals: { URL } })
  loaded.exports.spawnTsProcess!('/node', ['/tls/cli.mjs', '--stdio'], { env: { NODE_OPTIONS: '--no-warnings' } })
  expect(calls).toEqual([])
  child.emit('spawn')
  expect(calls).toEqual([['watches', child], ['cpu', child]])
  expect(launch).toHaveBeenCalledExactlyOnceWith('/node', ['/tls/cli.mjs', '--stdio'], { detached: true, env: { NODE_OPTIONS: '--no-warnings --import=file:///fixture/preload.mjs' } })
})

it.each([undefined, '', '--trace-warnings'])('preserves nullish NODE_OPTIONS semantics (%s)', value => {
  const loaded = inProcessCli(processUrl, { modules: {
    'node:child_process': {}, 'node:url': { fileURLToPath: () => '/fixture/preload.mjs', pathToFileURL: () => ({ href: 'file:///fixture/preload.mjs' }) },
    './ts-watch-count.mjs': {}, './ts-cpu-watchdog.mjs': {}, './ts-cpu-scope.mjs': {},
  }, env: { NODE_OPTIONS: value, SENTINEL: 'default-env' }, globals: { URL } })
  expect(loaded.exports.tsProcessOptions!({})).toEqual({ detached: true, env: {
    NODE_OPTIONS: value ? '--trace-warnings --import=file:///fixture/preload.mjs' : '--import=file:///fixture/preload.mjs', SENTINEL: 'default-env',
  } })
})
