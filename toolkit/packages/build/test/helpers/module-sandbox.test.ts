import { expect, it } from 'vitest'
import { moduleSandbox } from './module-sandbox.js'
import { fixturePaths } from '../../../../test-support/fixture-paths.mjs'

it('executes an asynchronous hashbang entry and drains its own completion before returning', () => {
  const calls: string[] = []
  const sandbox = moduleSandbox({}, { record: (value: string) => calls.push(value) },
    () => '#!/usr/bin/env node\nrecord("before"); await Promise.resolve(); record("after"); export const complete = true')
  expect(sandbox.load(fixturePaths().file('async.mjs')).complete).toBe(true)
  expect(calls).toEqual(['before', 'after'])
})

it('executes the real entry, keeps import metadata and caches one module instance', () => {
  const calls: string[] = []
  const sandbox = moduleSandbox({ 'node:fs': { writeFileSync: (file: string, text: string) => calls.push(`${file}:${text}`) } }, {},
    () => "import {writeFileSync} from 'node:fs'; export const url=import.meta.url; writeFileSync('out','entry')")
  const fixture = fixturePaths()
  const first = sandbox.load(fixture.file('entry.mjs'))
  expect(first.url).toBe(fixture.url('entry.mjs').href)
  expect(sandbox.load(fixture.file('entry.mjs'))).toBe(first)
  expect(calls).toEqual(['out:entry'])
})

it('propagates entry errors and does not share mutable state across sandboxes', () => {
  const source = () => "export const state=[]; state.push('entry')"
  const first = moduleSandbox({}, {}, source).load('/fixture/entry.mjs')
  const second = moduleSandbox({}, {}, source).load('/fixture/entry.mjs')
  expect(first.state).toEqual(['entry']); expect(second.state).not.toBe(first.state)
  expect(() => moduleSandbox({}, {}, () => "throw new Error('entry failed')").load('/fixture/error.mjs')).toThrow('entry failed')
})

it('takes a file URL as a URL and refuses the drive-letter pathname a Windows file URL leaves', () => {
  const source = () => 'export const loaded = true'
  const fixture = fixturePaths()
  expect(moduleSandbox({}, {}, source).load(fixture.url('entry.mjs')).loaded).toBe(true)
  const windowsUrl = new URL('file:///D:/a/workflow-toolbox/plugin/bin/lib/host/suite-lock-reservations.mjs')
  expect(() => moduleSandbox({}, {}, source).load(windowsUrl.pathname)).toThrow(/file URL pathname with a drive letter: \/D:\/a\//)
})

it('loads the modules of one sandbox in one context, and another sandbox in its own', () => {
  const source = () => 'const own = 1; export const realm = Array; export const timer = typeof setTimeout'
  const sandbox = moduleSandbox({}, {}, source)
  const first = sandbox.load('/fixture/first.mjs')
  expect(sandbox.load('/fixture/second.mjs').realm, 'a context per module fills the heap under coverage').toBe(first.realm)
  expect(moduleSandbox({}, {}, source).load('/fixture/first.mjs').realm).not.toBe(first.realm)
  expect(first.timer).toBe('undefined')
})

it('gives each module the globals present when it loads', () => {
  const globals = { value: 1 }
  const sandbox = moduleSandbox({}, globals, () => 'export const read = () => value')
  const first = sandbox.load('/fixture/first.mjs') as { read: () => number }
  globals.value = 2
  const second = sandbox.load('/fixture/second.mjs') as { read: () => number }
  expect([first.read(), second.read()]).toEqual([1, 2])
})

it('removes obsolete supplied globals while retaining supplied names in the shared context', () => {
  const globals: Record<string, unknown> = { removed: 'first only', retained: 'both' }
  const source = () => 'export const missing = typeof removed; export const kept = retained; export const realm = Array'
  const sandbox = moduleSandbox({}, globals, source)
  const first = sandbox.load('/fixture/first.mjs')
  expect(first.missing).toBe('string')
  delete globals.removed
  const second = sandbox.load('/fixture/second.mjs')
  expect(second.missing).toBe('undefined')
  expect(second.kept).toBe('both')
  expect(second.realm).toBe(first.realm)
})
