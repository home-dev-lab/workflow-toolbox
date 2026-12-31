import { expect, it } from 'vitest'
import { namedComponent } from '../../../test-support/named-component.js'
import { FrozenDate } from '../../../test-support/frozen-date.js'
import { synthesisPrompt } from '../../../test-support/synthesis-prompt.js'
import { acceptRow, advanceTimer, codexAnswer, empty, fixtureUuid } from '../../../test-support/agent-results.js'
import { acceptingWrite, appendFileTo, appendTo, logLine, recordTo, writeTo } from '../../../test-support/captured-output.mjs'
import { orphanWatchOption } from '../../../test-support/orphan-watch-options.mjs'

it('preserves named component defaults, identity and property access', () => {
  const old = (name: string) => (props: Record<string, unknown> = {}) => ({ name, props })
  for (const name of ['Box', 'Text', 'Button', 'Link']) {
    const props = { children: ['text'] }
    expect(namedComponent(name)()).toEqual(old(name)())
    expect(namedComponent(name)(props)).toEqual(old(name)(props))
    expect(namedComponent(name)(props).props).toBe(props)
  }
})

it('preserves frozen date construction, errors and static methods', () => {
  class Date extends globalThis.Date {
    constructor(value: string | number = 1_800_000_000_000) { super(value) }
    static override now() { return 1_800_000_000_000 }
  }
  for (const value of [undefined, 0, '2026-01-01', 'invalid']) {
    expect(new FrozenDate(value).getTime()).toEqual(new Date(value).getTime())
  }
  expect(FrozenDate.now()).toBe(Date.now())
  expect(FrozenDate.parse('2026-01-01')).toBe(Date.parse('2026-01-01'))
  expect(() => new FrozenDate('invalid').toISOString()).toThrow(RangeError)
})

it('preserves synthesis formatting and thrown join errors', () => {
  const old = (parts: readonly string[]) => `synthesize: ${parts.join(', ')}`
  for (const parts of [[], ['a'], ['a', 'b']]) expect(synthesisPrompt(parts)).toBe(old(parts))
  const broken = new Proxy<string[]>([], { get() { throw new Error('join failed') } })
  expect(() => old(broken)).toThrow('join failed')
  expect(() => synthesisPrompt(broken)).toThrow('join failed')
})

it('preserves agent answers, fresh arrays and asynchronous row mutation', async () => {
  const old = () => ({ status: 0, stdout: 'astra answer\n', stderr: '' })
  expect(codexAnswer()).toEqual(old())
  expect(codexAnswer()).not.toBe(codexAnswer())
  expect(empty()).toEqual((() => [])())
  expect(empty()).not.toBe(empty())
  const row = { decision: 'pending' }, before = { decision: 'pending' }
  const previous = async ({ row }: { row: { decision: string } }) => { row.decision = 'accepted' }
  expect(await acceptRow({ row })).toBe(await previous({ row: before }))
  expect(row).toEqual(before)
  await expect(acceptRow({ row: Object.freeze({ decision: '' }) })).rejects.toThrow(TypeError)
})

it('preserves capture values, return values and coercion errors', () => {
  const actual: string[] = [], previous: string[] = []
  const oldRecord = (value: string) => { previous.push(value) }
  expect(recordTo(actual)('a')).toBe(oldRecord('a'))
  expect(appendTo(actual)('b')).toBe(previous.push('b'))
  expect(appendFileTo(actual)('/file', 'c')).toBe(((_path: string, value: string) => previous.push(value))('/file', 'c'))
  expect(writeTo(actual)(12)).toBe(((chunk: unknown) => { previous.push(String(chunk)); return true })(12))
  expect(actual).toEqual(previous)
  const broken = { toString() { throw new Error('coercion failed') } }
  expect(() => writeTo(actual)(broken)).toThrow('coercion failed')
  const sink: string[] = []
  expect(acceptingWrite(text => { sink.push(text) })(12)).toBe(true)
  expect(sink).toEqual(['12'])
  expect(() => acceptingWrite(text => { sink.push(text) })(broken)).toThrow('coercion failed')
})

it('preserves watcher option defaults for every option branch', () => {
  const old = (name: string) => ({ value: name === 'lane_stall_minutes' ? 1 : 'observe' })
  for (const name of ['', 'lane_stall_minutes', 'other']) expect(orphanWatchOption(name)).toEqual(old(name))
})

it('preserves line formatting, uuid sequence and timer evaluation order', () => {
  let actual = '', previous = '', sequence = 0, before = 0
  const oldLog = (text: string) => { previous += `${text}\n` }
  expect(logLine(text => { actual += text })('line')).toBe(oldLog('line'))
  expect(actual).toBe(previous)
  const uuid = fixtureUuid(() => ++sequence), oldUuid = () => `fixture-uuid-${++before}`
  for (let i = 0; i < 3; i++) expect(uuid()).toBe(oldUuid())
  const calls: unknown[] = [], oldCalls: unknown[] = []
  let now = 0, oldNow = 0
  const timer = advanceTimer(ms => { now += ms })
  const oldTimer = (done: () => void, ms: number) => { oldNow += ms; done() }
  expect(timer(() => { calls.push(now) }, 12)).toBe(oldTimer(() => { oldCalls.push(oldNow) }, 12))
  expect(calls).toEqual(oldCalls)
  expect(() => timer(() => { throw new Error('callback failed') }, 1)).toThrow('callback failed')
})
