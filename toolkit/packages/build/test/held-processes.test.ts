import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
// @ts-expect-error Plain ESM test support.
import { createHeldProcesses } from '../../../test-support/held-processes.mjs'
import { withoutRealDeps } from './helpers/no-real-deps.js'

function fixture(platform = 'linux') {
  const events = new EventEmitter()
  const child = Object.assign(new EventEmitter(), { pid: 42 as number | undefined, exitCode: null as number | null,
    signalCode: null as string | null, kill: vi.fn() })
  const spawn = vi.fn(() => child), kill = vi.fn(), on = vi.fn((name: string, listener: () => void) => events.on(name, listener))
  return { child, events, spawn, kill, on, ...createHeldProcesses({ platform, spawn, kill, on }) }
}

it.each(['linux', 'darwin', 'win32'])('passes exact spawn arguments and options on %s', platform => withoutRealDeps(() => {
  const f = fixture(platform), options = { stdio: ['ignore', 'pipe', 'pipe'], detached: false, env: { SENTINEL: 'λ' } }
  expect(f.spawnHeld('fixture-node', ['--flag', '', 'a b'], options)).toBe(f.child)
  expect(f.spawn.mock.calls).toEqual([['fixture-node', ['--flag', '', 'a b'], platform === 'win32' ? options : { ...options, detached: true }]])
  expect(options.detached).toBe(false)
}))

it('keeps default argv and options without consulting external dependencies', () => withoutRealDeps(() => {
  const f = fixture()
  f.spawnHeld('fixture-node')
  expect(f.spawn.mock.calls).toEqual([['fixture-node', [], { detached: true }]])
}))

it.each(['SIGKILL', 'SIGTERM'])('signals the whole group, including an exited leader, with %s', signal => withoutRealDeps(() => {
  const f = fixture()
  f.spawnHeld('fixture-node'); f.child.exitCode = 7; f.child.emit('exit', 7)
  f.stopHeld(f.child, signal)
  expect(f.kill.mock.calls).toEqual([[-42, signal]])
  expect(f.child.kill).not.toHaveBeenCalled()
}))

it('uses SIGKILL when the signal is omitted and stops tracking a stopped child', () => withoutRealDeps(() => {
  const f = fixture()
  f.spawnHeld('fixture-node'); f.stopHeld(f.child); f.reapHeld(); f.events.emit('exit')
  expect(f.kill.mock.calls).toEqual([[-42, 'SIGKILL']])
}))

it('does not signal a child without a pid', () => withoutRealDeps(() => {
  const f = fixture(); f.child.pid = undefined
  f.spawnHeld('fixture-node'); f.stopHeld(f.child); f.reapHeld()
  expect(f.kill).not.toHaveBeenCalled()
}))

it.each(['ESRCH', 'EPERM'])('only suppresses a gone group error (%s)', code => withoutRealDeps(() => {
  const f = fixture(), error = Object.assign(new Error(code), { code })
  f.kill.mockImplementation(() => { throw error })
  if (code === 'ESRCH') expect(() => f.stopHeld(f.child)).not.toThrow()
  else expect(() => f.stopHeld(f.child)).toThrow(error)
}))

it.each(['live', 'exited', 'signalled'])('only kills a live direct child on Windows (%s)', state => withoutRealDeps(() => {
  const f = fixture('win32')
  if (state === 'exited') f.child.exitCode = 9
  if (state === 'signalled') f.child.signalCode = 'SIGTERM'
  f.stopHeld(f.child)
  expect(f.child.kill.mock.calls).toEqual(state === 'live' ? [['SIGKILL']] : [])
  expect(f.kill).not.toHaveBeenCalled()
}))

it('forgets a Windows child after its exit event', () => withoutRealDeps(() => {
  const f = fixture('win32')
  f.spawnHeld('fixture-node'); f.child.emit('exit', 0); f.reapHeld()
  expect(f.child.kill).not.toHaveBeenCalled()
}))

it('installs one exit hook and continues reaping after one signal fails', () => withoutRealDeps(() => {
  const f = fixture(), second = Object.assign(new EventEmitter(), { pid: 43 })
  f.spawn.mockReturnValueOnce(f.child).mockReturnValueOnce(second as typeof f.child)
  f.kill.mockImplementationOnce(() => { throw Error('denied') })
  f.spawnHeld('first'); f.spawnHeld('second'); f.events.emit('exit'); f.reapHeld()
  expect(f.on.mock.calls.map(([name]: [string, ...unknown[]]) => name)).toEqual(['exit'])
  expect(f.kill.mock.calls).toEqual([[-42, 'SIGKILL'], [-43, 'SIGKILL']])
}))
