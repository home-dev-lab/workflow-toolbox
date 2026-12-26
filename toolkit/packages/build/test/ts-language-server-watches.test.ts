import { EventEmitter } from 'node:events'
import type * as filesystem from 'node:fs'
import * as urls from 'node:url'
import * as events from 'node:events'
import ts from 'typescript'
import { afterEach, expect, it, vi } from 'vitest'
import { inProcessCli } from './helpers/in-process-cli.mjs'
import type * as installedCounts from '../../../../plugin/bin/lib/host/ts-watch-count.mjs'
import type * as installedPolicy from '../../../../plugin/bin/lib/host/ts-watch-policy.mjs'

vi.useFakeTimers({ now: 0 })
const counts = inProcessCli(new URL('../../../../plugin/bin/lib/host/ts-watch-count.mjs', import.meta.url), {
  modules: { 'node:fs': { readFileSync: () => { throw new Error('unexpected host read') },
    readdirSync: () => { throw new Error('unexpected host listing') } } },
  globals: { setInterval: (...args: Parameters<typeof setInterval>) => setInterval(...args), clearInterval: (timer: NodeJS.Timeout) => clearInterval(timer) },
}).exports as unknown as typeof installedCounts
const policy = inProcessCli(new URL('../../../../plugin/bin/lib/host/ts-watch-policy.mjs', import.meta.url), {
  modules: { 'node:fs': { watch: () => { throw new Error('unexpected native watch') } }, 'node:events': events },
  globals: { setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args), clearTimeout: (timer: NodeJS.Timeout) => clearTimeout(timer) },
  env: { WT_TSLS_NATIVE_WATCH_BUDGET: '1' },
}).exports as unknown as typeof installedPolicy
afterEach(() => vi.clearAllTimers())

function proc(watches: number, max = 1000) {
  return {
    platform: 'linux', list: () => ['1', '2'],
    read: (file: string) => file.endsWith('max_user_watches') ? `${max}\n` : file.endsWith('/1') ? `pos: 0\n${'inotify wd:1 ino:1\n'.repeat(watches)}` : 'pos: 0\n',
  }
}

it('inherits the preload without replacing an explicit Node client option', () => {
  const loaded = inProcessCli(new URL('../../../../plugin/bin/lib/host/ts-process.mjs', import.meta.url), { modules: {
    'node:url': urls, 'node:child_process': {}, './ts-watch-count.mjs': {}, './ts-cpu-watchdog.mjs': {}, './ts-cpu-scope.mjs': {},
  }, globals: { URL } })
  const env = { NODE_OPTIONS: '--no-warnings', SENTINEL: 'preserved' }
  const options = loaded.exports.tsProcessOptions!({ env, windowsHide: true }) as { env: typeof env; windowsHide: boolean }
  expect(options.env.NODE_OPTIONS).toContain('--no-warnings --import=file:')
  expect(options.env.NODE_OPTIONS).toContain('ts-watch-preload.mjs')
  expect(options.env.SENTINEL).toBe('preserved')
  expect(options.windowsHide).toBe(true)
  expect(env).toEqual({ NODE_OPTIONS: '--no-warnings', SENTINEL: 'preserved' })
})

it('preserves project watchOptions and explicit native options without mutating their objects', () => {
  const native = vi.fn<(...args: unknown[]) => filesystem.FSWatcher>(() => Object.assign(new EventEmitter(), { close: vi.fn(), ref() { return this }, unref() { return this } }) as unknown as filesystem.FSWatcher)
  const parsed = ts.parseJsonConfigFileContent({ watchOptions: { watchFile: 'useFsEvents', watchDirectory: 'dynamicPriorityPolling', excludeFiles: ['**/cache/**'] } }, {
    useCaseSensitiveFileNames: true, readDirectory: () => [], fileExists: () => false, readFile: () => undefined,
  }, '/fixture/project')
  const before = structuredClone(parsed.watchOptions)
  const options = { ...parsed.watchOptions, persistent: false, recursive: false, encoding: 'utf8' as const }, callback = () => {}
  const fs = { watch: native as typeof filesystem.watch, watchFile: vi.fn() }
  policy.boundTypeScriptWatches({ ...ts, sys: { ...ts.sys, watchDirectory: vi.fn() } }, fs)
  const handle = fs.watch('/fixture/project', options, callback)
  expect(native).toHaveBeenCalledExactlyOnceWith('/fixture/project', options, callback)
  expect(native.mock.calls[0]?.[1]).toMatchObject(before!)
  expect(options).toEqual({ ...before, persistent: false, recursive: false, encoding: 'utf8' })
  expect(parsed.watchOptions).toEqual(before)
  expect(parsed.watchOptions?.watchDirectory).toBe(2)
  expect(() => fs.watch('/fixture/project', options, callback)).toThrow(expect.objectContaining({ code: 'ENOSPC' }))
  expect(native).toHaveBeenCalledTimes(1)
  handle.close()
})

it('counts inotify records across fdinfo and reads the watch budget', () => {
  expect(counts.readTsserverWatchCount(123, proc(301))).toEqual({ status: 'measured', watches: 301, max: 1000 })
})
it('warns exactly once above the threshold using full precision before rendering', () => {
  const write = vi.fn(), check = counts.createWatchWarning({ write }, { ...proc(2504, 10_000), threshold: 25 })
  check(123); check(123)
  expect(write.mock.calls).toEqual([['wt-tsls: warning: tsserver holds 2504 inotify watches (25.0% of max_user_watches 10000)\n']])
})
it('stays silent below and exactly at the threshold', () => {
  const write = vi.fn()
  for (const n of [0, 249, 250]) counts.createWatchWarning({ write }, { ...proc(n), threshold: 25 })(123)
  expect(write).not.toHaveBeenCalled()
})
it('silences every proc read failure and reports unavailable rather than zero', () => {
  const write = vi.fn()
  for (const seam of ['kernel', 'fdinfo', 'list']) {
    const original = proc(301), fail = () => { throw new Error('unreadable proc') }
    const reader = { ...original, list: seam === 'list' ? fail : original.list, read: (file: string) => file.includes(seam === 'kernel' ? 'max_user_watches' : 'fdinfo') ? fail() : original.read(file) }
    expect(counts.createWatchWarning({ write }, reader)(123)).toEqual({ status: 'unavailable' })
  }
  expect(write).not.toHaveBeenCalled()
})
it('names the non-Linux skipped state without reading proc on macOS or Windows', () => {
  const read = vi.fn(() => { throw new Error('must not read') })
  for (const platform of ['darwin', 'win32']) expect(counts.readTsserverWatchCount(123, { platform, read })).toEqual({ status: 'skipped', reason: 'non-linux' })
  expect(read).not.toHaveBeenCalled()
})
it('uses the named 25 percent default and validates the environment override', () => {
  expect(counts.DEFAULT_WATCH_WARN_PCT).toBe(25)
  for (const value of [undefined, '', 'garbage', '-1', '101']) expect(counts.watchWarningThreshold(value)).toBe(25)
  expect(counts.watchWarningThreshold('12.5')).toBe(12.5)
  expect(counts.watchWarningThreshold('0')).toBe(0)
})
it('counts the other descriptors when one closes between the listing and its read', () => {
  const gone = (path: string) => { throw Object.assign(new Error(path), { code: 'ENOENT' }) }
  const read = (path: string) => path.endsWith('max_user_watches') ? '1000\n' : path.endsWith('/7') ? gone(path) : 'inotify wd:1\ninotify wd:2\n'
  expect(counts.readTsserverWatchCount(123, { platform: 'linux', read, list: () => ['5', '7', '9'] })).toEqual({ status: 'measured', watches: 4, max: 1000 })
})
it('stays unavailable when a descriptor is refused or the process is gone', () => {
  const fail = (code: string) => () => { throw Object.assign(new Error(code), { code }) }
  const read = (path: string) => path.endsWith('max_user_watches') ? '1000\n' : fail('EACCES')()
  expect(counts.readTsserverWatchCount(123, { platform: 'linux', read, list: () => ['5'] })).toEqual({ status: 'unavailable' })
  expect(counts.readTsserverWatchCount(123, { platform: 'linux', read, list: fail('ENOENT') })).toEqual({ status: 'unavailable' })
})
it('rejects an invalid kernel budget rather than returning a plausible measured value', () => {
  for (const max of [0, -1, 0.5, NaN]) expect(counts.readTsserverWatchCount(123, proc(1, max))).toEqual({ status: 'unavailable' })
})
it('monitors only its own TLS tsserver children, warns once, and stops on close', () => {
  vi.useFakeTimers({ now: 0 })
  const child = Object.assign(new EventEmitter(), { pid: 10 }), write = vi.fn()
  const read = vi.fn((file: string) => {
    if (file === '/proc/10/task/10/children') return '11 12'
    if (file === '/proc/11/cmdline') return '/node\0/tsserver.js\0'
    if (file === '/proc/12/cmdline') return '/node\0/typingsInstaller.js\0'
    return proc(301).read(file)
  })
  expect(counts.monitorTsserverWatches(child, { write }, { ...proc(301), read })).toEqual({ status: 'monitoring' })
  vi.advanceTimersByTime(10_000)
  expect(write).toHaveBeenCalledTimes(1)
  expect(read).toHaveBeenCalledWith('/proc/11/fdinfo/1')
  expect(read).not.toHaveBeenCalledWith('/proc/12/fdinfo/1')
  child.emit('close')
  const calls = read.mock.calls.length
  vi.advanceTimersByTime(5000)
  expect(read).toHaveBeenCalledTimes(calls)
})
