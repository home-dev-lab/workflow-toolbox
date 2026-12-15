import { EventEmitter } from 'node:events'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { census, isWithinPluginBin } from '../plugin-bin-import-safety-census.mjs'
import { importerFilename, watchImport } from '../../test-support/import-probe.js'

afterEach(() => vi.useRealTimers())

function fixture() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const child = Object.assign(new EventEmitter(), { kill: vi.fn(), stdin: { write: vi.fn(), end: vi.fn() } })
  const result = watchImport(child, 4000)
  return { child, result }
}

it('recognizes Windows plugin-bin children without treating sibling prefixes as children', () => {
  const root = 'D:\\repo\\plugin\\bin'
  expect(isWithinPluginBin('D:\\repo\\plugin\\bin\\wt-hook.mjs', root, path.win32)).toBe(true)
  expect(isWithinPluginBin('D:\\repo\\plugin\\binary\\wt-hook.mjs', root, path.win32)).toBe(false)
})

it('names its importer script within a filename limit whatever the checkout path length', () => {
  const deepModule = path.join(path.sep, 'checkout'.repeat(40), 'plugin', 'bin', 'lib', 'module.mjs')
  expect(importerFilename(deepModule)).toMatch(/^[a-f0-9]{64}\.mjs$/)
  expect(importerFilename(deepModule).length).toBeLessThanOrEqual(255)
  expect(importerFilename('other.mjs')).not.toBe(importerFilename(deepModule))
})

it('census finds at least the modules known to be imported today', () => {
  expect(census().length).toBeGreaterThan(0)
})

it('kills a blocked import exactly at the bound, leaving stdin open', async () => {
  const { child, result } = fixture()
  vi.advanceTimersByTime(3999)
  expect(child.kill).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  await expect(result).resolves.toEqual({ hung: true })
  expect(child.kill.mock.calls).toEqual([['SIGKILL']])
  vi.advanceTimersByTime(1)
  child.emit('exit', null, 'SIGKILL')
  expect(child.kill).toHaveBeenCalledTimes(1)
  expect(child.stdin.write).not.toHaveBeenCalled()
  expect(child.stdin.end).not.toHaveBeenCalled()
})

it.each(['exit', 'error'])('cancels the watchdog after an early %s', async (event) => {
  const { child, result } = fixture()
  vi.advanceTimersByTime(3999)
  child.emit(event)
  await expect(result).resolves.toEqual({ hung: false })
  expect(vi.getTimerCount()).toBe(0)
  vi.advanceTimersByTime(2)
  expect(child.kill).not.toHaveBeenCalled()
})

it('keeps a timeout verdict after a late error and exit', async () => {
  const { child, result } = fixture()
  vi.advanceTimersByTime(4000)
  child.emit('error', new Error('late spawn error'))
  child.emit('exit', 0)
  await expect(result).resolves.toEqual({ hung: true })
  expect(child.kill.mock.calls).toEqual([['SIGKILL']])
})
