import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error Plain ESM test-support script has no TypeScript declarations.
import { listTaggedPids, onParentDeath, parentGone, parseStatFields, reapRegisteredWorkers, reapTagged, RUN_TAG_ENV } from '../../../test-support/orphan-reaper.mjs'
// @ts-expect-error Plain ESM test-support script has no TypeScript declarations.
import { launchWatchdog } from '../../../test-support/orphan-reaper.global-setup.mjs'

// Cases that start, kill and reap real processes (and nested real Vitest runs) are in
// test-orphan-reaper.integration.test.ts; every case here injects its procfs root, ps runner, kill and spawn.
const roots: string[] = []
// Above every platform's pid ceiling, so an unfixed reaper that ignores the injected kill hits nothing.
const UNUSED_PID = 2_147_483_646

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), 'wt-orphan-reaper-'))
  roots.push(root)
  return root
}

describe.skipIf(process.platform === 'win32')('orphan reaper (Windows has no process enumeration)', () => {
  it('kills workers before tagged descendants on parent death, even if a step throws', () => {
    const order: string[] = []
    onParentDeath({ tag: randomUUID(), registry: 'registry',
      reapRegisteredWorkers: () => { order.push('workers'); throw new Error('worker step failed') },
      reapTagged: () => { order.push('tagged') },
      removeRegistry: () => { order.push('remove') },
    })
    expect(order).toEqual(['workers', 'tagged', 'remove'])
  })
  it('continues killing tagged and registered targets after EPERM', () => {
    const root = tempRoot()
    const tag = randomUUID()
    for (const pid of [101, 102]) {
      mkdirSync(join(root, String(pid)))
      writeFileSync(join(root, String(pid), 'environ'), `${RUN_TAG_ENV}=${tag}\0`)
    }
    const attempted: number[] = []
    const kill = (pid: number) => {
      attempted.push(pid)
      if (pid === 101) throw Object.assign(new Error('denied'), { code: 'EPERM' })
    }
    expect(reapTagged(tag, { platform: 'linux', procRoot: root, kill })).toEqual({ supported: true, killed: [102], errors: [{ pid: 101, code: 'EPERM' }] })
    expect(attempted).toContain(102)
    const registry = tempRoot()
    for (const pid of [101, 102]) writeFileSync(join(registry, String(pid)), 'start')
    attempted.length = 0
    expect(reapRegisteredWorkers(registry, { platform: 'linux', startTimeOf: () => 'start', kill })).toEqual({ killed: [102], errors: [{ pid: 101, code: 'EPERM' }] })
    expect(attempted).toContain(102)
  })
})

describe.skipIf(process.platform === 'win32')('orphan reaper (Windows has no process enumeration)', () => {
  it('reports an asynchronous watchdog spawn failure without crashing', () => {
    const child = new EventEmitter() as EventEmitter & { unref: () => void }
    child.unref = () => {}
    const lines: string[] = []
    launchWatchdog(randomUUID(), 'registry', {
      spawn: () => child,
      report: (line: string) => { lines.push(line) },
    })
    child.emit('error', new Error('spawn failed'))
    expect(lines).toEqual(['orphan reaper: watchdog failed to start: spawn failed; killed runs will not be reaped\n'])
  })
  it('matches only exact exec-time environment entries across platforms', () => {
    const root = tempRoot()
    const tag = randomUUID()
    for (const [pid, value] of [[101, `${RUN_TAG_ENV}=${tag}`], [102, `${RUN_TAG_ENV}=${tag}x`], [103, `${RUN_TAG_ENV}=${randomUUID()}`]] as const) {
      mkdirSync(join(root, String(pid)))
      writeFileSync(join(root, String(pid), 'environ'), `OTHER=yes\0${value}\0`)
    }
    expect(listTaggedPids(tag, { platform: 'linux', procRoot: root })).toEqual({ supported: true, pids: [101], unreadable: 0 })
    const runPs = () => ` 101 node -e code ${RUN_TAG_ENV}=${tag} OTHER=yes\n 102 node ${RUN_TAG_ENV}=${tag}x\n 103 node ${RUN_TAG_ENV}=${randomUUID()}\n`
    expect(listTaggedPids(tag, { platform: 'darwin', runPs })).toEqual({ supported: true, pids: [101] })
    expect(listTaggedPids(tag, { platform: 'win32' })).toEqual({ supported: false, pids: [], reason: 'process enumeration unavailable on win32' })
    expect(() => listTaggedPids('')).toThrow()
    expect(() => listTaggedPids(`${tag}x`)).toThrow()
  })
  it('reports darwin ps failure as unsupported', () => {
    expect(listTaggedPids(randomUUID(), {
      platform: 'darwin',
      runPs: () => { throw new Error('ps failed') },
    })).toEqual({ supported: false, pids: [], reason: 'ps failed: ps failed' })
  })
})

describe.skipIf(process.platform === 'win32')('orphan reaper (Windows has no process enumeration)', () => {
  it('kills a registered pid only on linux and only when its start time still matches', () => {
    const registry = tempRoot()
    writeFileSync(join(registry, String(UNUSED_PID)), 'recorded-start-time')
    const cases = [
      { platform: 'linux', startTime: 'recorded-start-time', expected: [UNUSED_PID] },
      { platform: 'linux', startTime: 'different-start-time', expected: [] },
      { platform: 'linux', startTime: undefined, expected: [] },
      { platform: 'darwin', startTime: 'recorded-start-time', expected: [] },
      { platform: 'win32', startTime: 'recorded-start-time', expected: [] },
    ] as const
    for (const { platform, startTime, expected } of cases) {
      const killed: number[] = []
      reapRegisteredWorkers(registry, { platform, startTimeOf: () => startTime, kill: (pid: number) => { killed.push(pid) } })
      expect({ platform, startTime, killed }).toEqual({ platform, startTime, killed: expected })
    }
  })
  it('reads state and start time after the LAST parenthesis of a stat line', () => {
    const after = ['S', ...Array.from({ length: 18 }, (_, index) => String(index + 1)), '987654', '7', '8']
    expect(parseStatFields(`4242 (a) b (c) ${after.join(' ')}`)).toEqual({ state: 'S', startTime: '987654' })
  })
  it('treats only a vanished, zombie or replaced parent as gone', () => {
    const stat = (state: string, start: string) => `9 (node) ${[state, ...Array.from({ length: 18 }, () => '0'), start].join(' ')}`
    const fail = (code: string) => () => { throw Object.assign(new Error(code), { code }) }
    const live = { platform: 'linux', probe: () => true }
    expect(parentGone(9, '100', { ...live, readStat: () => stat('S', '100') })).toBe(false)
    expect(parentGone(9, '100', { ...live, readStat: fail('EACCES') })).toBe(false)
    expect(parentGone(9, '100', { ...live, readStat: fail('EIO') })).toBe(false)
    expect(parentGone(9, '100', { ...live, readStat: fail('ENOENT') })).toBe(true)
    expect(parentGone(9, '100', { ...live, readStat: () => stat('Z', '100') })).toBe(true)
    expect(parentGone(9, '100', { ...live, readStat: () => stat('S', '200') })).toBe(true)
    expect(parentGone(9, '100', { platform: 'linux', probe: fail('ESRCH'), readStat: () => stat('S', '100') })).toBe(true)
    expect(parentGone(9, '100', { platform: 'linux', probe: fail('EPERM'), readStat: () => stat('S', '100') })).toBe(false)
  })
})

describe.skipIf(process.platform === 'win32')('orphan reaper (Windows has no process enumeration)', () => {
  it('names a ps buffer overflow and counts unexpected environ read errors', () => {
    const tag = randomUUID()
    const overflow = () => { throw Object.assign(new Error('stdout maxBuffer length exceeded'), { code: 'ENOBUFS' }) }
    expect(listTaggedPids(tag, { platform: 'darwin', runPs: overflow })).toEqual({ supported: false, pids: [], reason: 'ps output exceeded its buffer' })
    const root = tempRoot()
    mkdirSync(join(root, '101', 'environ'), { recursive: true })
    expect(listTaggedPids(tag, { platform: 'linux', procRoot: root })).toEqual({ supported: true, pids: [], unreadable: 1 })
    expect(reapTagged(tag, { platform: 'linux', procRoot: root }).errors).toEqual([{ pid: 'scan', code: '1 unreadable environ' }])
  })
})
