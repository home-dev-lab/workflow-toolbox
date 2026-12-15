import { expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'

const state = vi.hoisted(() => ({ watch: vi.fn() }))
vi.mock('node:fs', () => ({ watch: state.watch }))
import { fileEvent } from './helpers/file-event.js'

function fixture() {
  const watcher = Object.assign(new EventEmitter(), { close: vi.fn() })
  let inspect!: () => void
  state.watch.mockImplementation((directory: string, callback: () => void) => {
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
