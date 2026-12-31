import { afterEach, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'

const state = vi.hoisted(() => ({ watch: vi.fn() }))
vi.mock('node:fs', () => ({ watch: state.watch }))
import { fileEvent } from './helpers/file-event.js'

afterEach(() => vi.useRealTimers())

function fixture() {
  const watcher = Object.assign(new EventEmitter(), { close: vi.fn() })
  let inspect!: () => void
  state.watch.mockImplementation((directory: string, _options: unknown, callback: () => void) => {
    expect(directory).toBe('/synthetic')
    inspect = callback
    return watcher
  })
  return { watcher, inspect: () => inspect() }
}

it('subscribes before inspecting an already-published event and closes once', async () => {
  const f = fixture()
  const condition = () => { expect(state.watch).toHaveBeenCalled(); return true }
  await fileEvent('/synthetic', condition).promise
  expect(f.watcher.close).toHaveBeenCalledOnce()
})

it('ignores unrelated changes and resolves on the publication itself', async () => {
  const f = fixture()
  let published = false
  let settled = false
  const waiting = fileEvent('/synthetic', () => published)
  void waiting.promise.then(() => { settled = true })
  f.inspect()
  await Promise.resolve()
  expect(settled).toBe(false)
  published = true
  f.inspect()
  await waiting.promise
  expect(f.watcher.close).toHaveBeenCalledOnce()
})

it('rejects predicate failures and watcher errors instead of hanging', async () => {
  const f = fixture()
  await expect(fileEvent('/synthetic', () => { throw new Error('read failed') }).promise).rejects.toThrow('read failed')
  expect(f.watcher.close).toHaveBeenCalledOnce()
  const second = fixture()
  const next = fileEvent('/synthetic', () => false)
  second.watcher.emit('error', new Error('watch failed'))
  await expect(next.promise).rejects.toThrow('watch failed')
  expect(second.watcher.close).toHaveBeenCalledOnce()
})

it('sees publication even when the watcher never sends an event', async () => {
  vi.useFakeTimers()
  const f = fixture()
  let published = false
  let settled = false
  const waiting = fileEvent('/synthetic', () => published)
  void waiting.promise.then(() => { settled = true })
  try {
    published = true
    await vi.advanceTimersToNextTimerAsync()
    expect(settled, 'a silent watcher must still see publication').toBe(true)
    expect(f.watcher.close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  } finally { waiting.close() }
})

it('rejects immediately with the exit code and missing condition', async () => {
  vi.useFakeTimers()
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null })
  const f = fixture()
  let failure: unknown
  const waiting = fileEvent('/synthetic', () => false, { child, description: 'broker.ready' })
  void waiting.promise.catch(error => { failure = error })
  try {
    child.emit('exit', 17, null)
    await Promise.resolve()
    expect(failure, 'process exit must fail without waiting for a deadline').toBeInstanceOf(Error)
    expect(String(failure)).toContain('17')
    expect(String(failure)).toContain('broker.ready')
    expect(f.watcher.close).toHaveBeenCalledOnce()
    expect(child.listenerCount('exit')).toBe(0)
  } finally { waiting.close() }
})

it('handles an already exited process and removes all resources', async () => {
  vi.useFakeTimers()
  const child = Object.assign(new EventEmitter(), { exitCode: 23, signalCode: null })
  const f = fixture()
  const waiting = fileEvent('/synthetic', () => false, { child, description: 'receipt' })
  await expect(waiting.promise).rejects.toThrow('process exited (23) before receipt')
  expect(child.listenerCount('exit')).toBe(0)
  expect(child.listenerCount('error')).toBe(0)
  expect(f.watcher.close).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('cancels polling on explicit close and ignores late events', async () => {
  vi.useFakeTimers()
  const f = fixture(), complete = vi.fn(() => false)
  const waiting = fileEvent('/synthetic', complete)
  waiting.close()
  f.inspect()
  await vi.advanceTimersToNextTimerAsync()
  expect(complete).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('looks once more when the process ends right after publishing', async () => {
  vi.useFakeTimers()
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null })
  fixture()
  let published = false
  const waiting = fileEvent('/synthetic', () => published, { child, description: 'receipt' })
  published = true
  child.emit('exit', 0, null)
  await expect(waiting.promise).resolves.toBeUndefined()
  expect(vi.getTimerCount()).toBe(0)
})

it('looks once more when the deadline comes before the next poll', async () => {
  vi.useFakeTimers()
  fixture()
  let published = false
  const waiting = fileEvent('/synthetic', () => published, { pollMs: 1_000, timeoutMs: 10, description: 'receipt' })
  published = true
  await vi.advanceTimersByTimeAsync(10)
  await expect(waiting.promise).resolves.toBeUndefined()
})
