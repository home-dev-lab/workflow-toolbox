import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'

const here = dirname(fileURLToPath(import.meta.url))
// `Date.now() - <name>` is a wall-clock offset (a file age, a seeded stamp), not a measured interval, for these names.
const OFFSET_NAMES = new Set(['shift', 'ageMs', 'reclaimAgeMs', 'now'])
const ELAPSED = /Date\.now\(\)\s*-\s*([A-Za-z_]\w*)/g

function elapsedWallClockUses(file: string, source = readFileSync(join(here, file), 'utf8')): string[] {
  const hits: string[] = []
  source.split('\n').forEach((line, index) => {
    for (const match of line.matchAll(ELAPSED)) {
      if (!OFFSET_NAMES.has(match[1] ?? '')) hits.push(`${file}:${index + 1}: ${line.trim()}`)
    }
  })
  return hits
}

it('the source audit distinguishes elapsed measurements from seeded wall-clock offsets', () => {
  expect(elapsedWallClockUses('fixture.test.ts', 'const waited = Date.now() - started')).toEqual([
    'fixture.test.ts:1: const waited = Date.now() - started',
  ])
  for (const name of ['shift', 'ageMs', 'reclaimAgeMs', 'now']) {
    expect(elapsedWallClockUses('fixture.test.ts', `const stamp = Date.now() - ${name}`)).toEqual([])
  }
})

it('suite-lock tests measure elapsed intervals on the monotonic clock', () => {
  const files = readdirSync(here).filter((name) => /^suite-lock.*\.test\.ts$/.test(name) && name !== 'suite-lock-clock.test.ts')
  expect(files.length).toBeGreaterThan(3)
  // A wall clock can step back mid-window (NTP, VM resume): a Date.now() difference then reads shorter than the real wait.
  expect(files.flatMap((file) => elapsedWallClockUses(file))).toEqual([])
})

// The production direct-run watcher, loaded with the fake clocks as its globals: it reads no real clock.
function directRunWatcher(processDouble: object = { env: {} }) {
  const unused = () => { throw new Error('the watcher must not inspect files') }
  const sandbox = moduleSandbox({ './host/suite-lock-direct-file.mjs': {
    directRunIsFile: unused, directRunNodeHead: unused, directRunTestFilename: unused } },
  { performance, setTimeout, clearTimeout, Date, process: processDouble })
  const file = fileURLToPath(new URL('../../../../plugin/bin/lib/suite-lock-direct-run.mjs', import.meta.url))
  return sandbox.load(file) as { watchDirectRun: (options?: object) => () => void }
}

it('the monotonic clock ignores a wall-clock step back that shrinks a Date.now() interval', () => {
  const START = 1_797_120_000_000
  vi.useFakeTimers({ now: START, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] })
  try {
    const lines: string[] = []
    const stop = directRunWatcher().watchDirectRun({ env: { WT_SUITE_LOCK_DIRECT_WARN_S: '1' }, write: (text: string) => lines.push(text) })
    vi.advanceTimersByTime(25)
    vi.setSystemTime(START + 25 - 900)
    // The wall clock now reads 875 ms BEFORE the start: a Date.now() interval would be negative.
    expect(vi.getMockedSystemTime()!.getTime() - START).toBeLessThan(0)
    expect(vi.getMockedSystemTime()!.getTime() - START).toBe(-875)
    // The watcher measures 25 + 974 = 999 monotonic ms: still under its one-second bound.
    vi.advanceTimersByTime(974)
    expect(lines).toEqual([])
    // At 1000 monotonic ms (the wall clock reads only 100 ms after the start) the warning fires once.
    vi.advanceTimersByTime(1)
    expect(lines).toEqual(['wt-suite-lock: direct run still running after 1.0 seconds; a run this long belongs in the queue: wt-suite-lock run -- <command> [args...]\n'])
    vi.advanceTimersByTime(60_000)
    expect(lines).toHaveLength(1)
    stop()
  } finally { vi.useRealTimers() }
}, 5000)

it('the watcher defaults to the process environment and stderr when no options are given', () => {
  vi.useFakeTimers({ now: 1_797_120_000_000, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] })
  try {
    const written: string[] = []
    const stderr = { write: (text: string) => { written.push(text); return true } }
    directRunWatcher({ env: { WT_SUITE_LOCK_DIRECT_WARN_S: '2' }, stderr }).watchDirectRun()
    vi.advanceTimersByTime(1_999)
    expect(written).toEqual([])
    vi.advanceTimersByTime(1)
    expect(written).toEqual(['wt-suite-lock: direct run still running after 2.0 seconds; a run this long belongs in the queue: wt-suite-lock run -- <command> [args...]\n'])
  } finally { vi.useRealTimers() }
}, 5000)

it('an unset, empty, zero or non-numeric warning bound falls back to sixty seconds', () => {
  vi.useFakeTimers({ now: 1_797_120_000_000, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] })
  try {
    const { watchDirectRun } = directRunWatcher()
    // Number('') is 0 and Number(undefined) is NaN: neither is a positive finite bound.
    for (const env of [{}, { WT_SUITE_LOCK_DIRECT_WARN_S: '' }, { WT_SUITE_LOCK_DIRECT_WARN_S: '0' }, { WT_SUITE_LOCK_DIRECT_WARN_S: 'soon' }]) {
      const lines: string[] = []
      const stop = watchDirectRun({ env, write: (text: string) => lines.push(text) })
      vi.advanceTimersByTime(59_999)
      expect(lines, JSON.stringify(env)).toEqual([])
      vi.advanceTimersByTime(1)
      expect(lines, JSON.stringify(env)).toEqual(['wt-suite-lock: direct run still running after 60.0 seconds; a run this long belongs in the queue: wt-suite-lock run -- <command> [args...]\n'])
      stop()
    }
  } finally { vi.useRealTimers() }
}, 5000)
