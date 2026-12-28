import assert from 'node:assert/strict'
import { runPlugin } from '../../../test-support/in-process-plugin.mjs'
import { files } from '../../../test-support/virtual-file-operations.mjs'
import { readFileSync as readSource } from 'node:fs'
const { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } = files
const tmpdir = () => '/virtual/tmp'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const WATCH = process.env.WT_QUOTA_WATCH_TEST_SCRIPT || fileURLToPath(new URL('../../../../plugin/bin/wt-quota-watch.mjs', import.meta.url))
// A window the probe does not report is named ONCE, in words.
const FIVE_HOUR_NOT_REPORTED = 'QUOTA WATCH: the 5-hour window is not reported by the probe'
const absentOptionalWindows = [
  ['missing', {}],
  ['null window', { five_hour: null }],
  ['null pct', { five_hour: { pct: null, resets_at: null } }],
]

function runReadings(readings) {
  mkdirSync(tmpdir(), { recursive: true })
  const cfg = mkdtempSync(join(tmpdir(), 'wt-quota-windows-'))
  try {
    const probe = join(cfg, 'probe.mjs')
    const sleepLog = join(cfg, 'sleeps.log')
    writeFileSync(join(cfg, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'fixture-account' } }))
    writeFileSync(probe, `
import { readFileSync, writeFileSync } from 'node:fs'
const counter = ${JSON.stringify(join(cfg, 'counter'))}
let n = 0; try { n = Number(readFileSync(counter, 'utf8')) } catch {}
writeFileSync(counter, String(n + 1))
const readings = ${JSON.stringify(readings)}
console.log(JSON.stringify({ configDir: process.env.CLAUDE_CONFIG_DIR, accountKey: 'token-fixture123fixture123', ...readings[Math.min(n, readings.length - 1)] }))
`)
    const result = runWatcher(['--probe', probe, '--poll', '5', '--timeout', '3'], {
      encoding: 'utf8', timeout: 30_000,
      // A token-launched session: its token-keyed cache file belongs to the hook, so the watcher
      // never refills it and every cycle reaches the probe. With an empty token the same key is a
      // pool login session, cached under the login file the watcher refills itself.
      env: { WT_SESSION_CONFIG_DIR_SET: '1', ANTHROPIC_BASE_URL: '', ANTHROPIC_AUTH_TOKEN: '', WT_SESSION_ROLE: '',
        CLAUDE_CONFIG_DIR: cfg, CLAUDE_CODE_OAUTH_TOKEN: 'fixture-token', WT_QUOTA_WATCH_ALLOW_DUPLICATE: '1',
        WT_QUOTA_WATCH_TEST_SLEEP_LOG: sleepLog, WT_QUOTA_WATCH_TEST_SLEEP_BARRIER: '',
        WT_QUOTA_WATCH_TEST_MAX_CYCLES: String(readings.length) },
    })
    assert.equal(result.status, 0, result.stderr)
    return { stdout: result.stdout, sleeps: readFileSync(sleepLog, 'utf8').trim().split('\n').map(Number) }
  } finally { rmSync(cfg, { recursive: true, force: true }) }
}

for (const [label, optional] of absentOptionalWindows) {
  test(`fresh seven-day usage is healthy with ${label} five-hour data`, () => {
    const result = runReadings([{ ...optional, seven_day: { pct: 96 } }])
    assert.doesNotMatch(result.stdout, /QUOTA WATCH DEGRADED/)
    assert.match(result.stdout, /7d 96%/)
    assert.equal(result.stdout.split('\n').filter((line) => line.startsWith(FIVE_HOUR_NOT_REPORTED)).length, 1)
    assert.deepEqual(result.sleeps, [5_000])
  })

  test(`seven-day usage clears degraded state with ${label} five-hour data`, () => {
    const healthy = { ...optional, seven_day: { pct: 96 } }
    const result = runReadings([{}, healthy, healthy])
    assert.deepEqual(result.sleeps, [10_000, 5_000, 5_000], 'a live seven-day recovery must reset probe backoff')
    assert.equal((result.stdout.match(/QUOTA WATCH DEGRADED/g) || []).length, 1)
    assert.match(result.stdout, /7d 96%/)
    assert.equal(result.stdout.split('\n').filter((line) => line.startsWith(FIVE_HOUR_NOT_REPORTED)).length, 1)
  })

  test(`seven-day thresholds and resets fire with ${label} five-hour data`, () => {
    const result = runReadings([10, 81, 4, 96].map((pct) => ({ ...optional, seven_day: { pct } })))
    assert.match(result.stdout, /QUOTA 7d: 81% — crossed the 80% threshold/)
    assert.match(result.stdout, /QUOTA RESET 7d: 4% \(was 81%\)/)
    assert.match(result.stdout, /QUOTA 7d: 96% — crossed the 95% threshold/)
    assert.doesNotMatch(result.stdout, /QUOTA WATCH DEGRADED/)
    assert.equal(result.stdout.split('\n').filter((line) => line.startsWith(FIVE_HOUR_NOT_REPORTED)).length, 1)
  })
}

test('both numeric windows retain their threshold and reset events', () => {
  const result = runReadings([10, 81, 4, 96].map((pct) => ({ five_hour: { pct }, seven_day: { pct } })))
  for (const label of ['5h', '7d']) {
    assert.ok(result.stdout.includes(`QUOTA ${label}: 81% — crossed the 80% threshold`))
    assert.ok(result.stdout.includes(`QUOTA RESET ${label}: 4% (was 81%)`))
    assert.ok(result.stdout.includes(`QUOTA ${label}: 96% — crossed the 95% threshold`))
  }
  assert.doesNotMatch(result.stdout, /QUOTA WATCH DEGRADED/)
})

const FIXED_NOW = Date.parse('2030-01-01T00:00:00Z')
const FUTURE_RESET = '2030-01-02T00:00:00Z'
const PAST_RESET = '2029-12-31T00:00:00Z'
const countLines = (stdout, pattern) => stdout.split('\n').filter((line) => pattern.test(line)).length

// Reuse the bounded-cycle/sleep seam, with a fixed clock and an in-memory proxy response.
function hysteresisPreload(root, readings) {
  const preload = join(root, 'preload.mjs')
  writeFileSync(preload, `
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
let now = ${FIXED_NOW}
Date.now = () => now
const read = fs.readFileSync
fs.readFileSync = function(path, ...args) {
  if (String(path).endsWith('.claude.json')) return '{"oauthAccount":{"accountUuid":"fixture"}}'
  return read.call(this, path, ...args)
}
syncBuiltinESMExports()
const readings = ${JSON.stringify(readings)}
let index = 0
// A reading may carry nowMs: the multi-family route then sees that clock from this reading on.
globalThis.fetch = async () => ({ status: 200, json: async () => {
  const reading = readings[index++]
  if (Number.isFinite(reading.nowMs)) now = reading.nowMs
  return { state: 'ok', family: 'codex', windows: [{ name: 'primary', window_minutes: 10080,
    used_percent: reading.pct, resets_at: reading.resetsAt }] }
} })
`)
  return preload
}

function hysteresisProbe(root, readings) {
  const probe = join(root, 'probe.mjs')
  writeFileSync(probe, `
import { readFileSync, writeFileSync } from 'node:fs'
const counter = ${JSON.stringify(join(root, 'counter'))}
let index = 0; try { index = Number(readFileSync(counter, 'utf8')) } catch {}
writeFileSync(counter, String(index + 1))
const reading = ${JSON.stringify(readings)}[index]
console.log(JSON.stringify({ configDir: process.env.CLAUDE_CONFIG_DIR, accountKey: 'token-fixture',
  seven_day: { pct: reading.pct, resets_at: reading.resetsAt } }))
`)
  return probe
}

function runHysteresis(values, { proxy = false, args = [], reset = FUTURE_RESET } = {}) {
  mkdirSync(tmpdir(), { recursive: true })
  const root = mkdtempSync(join(tmpdir(), 'wt-quota-hysteresis-'))
  const readings = values.map((value) => typeof value === 'number' ? { pct: value, resetsAt: reset } : value)
  try {
    const result = runWatcher(['--probe', hysteresisProbe(root, readings), '--poll', '5', '--timeout', '3', ...args], {
      encoding: 'utf8', timeout: 30_000,
      preload: hysteresisPreload(root, readings),
      env: {
        WT_SESSION_CONFIG_DIR_SET: '1', CLAUDE_CONFIG_DIR: root, CLAUDE_CODE_OAUTH_TOKEN: 'fixture-token',
        WT_SESSION_ROLE: '', CLAUDE_CODE_SESSION_ID: 'fixture', ANTHROPIC_MODEL: 'fixture-model',
        ANTHROPIC_BASE_URL: proxy ? 'http://127.0.0.1:8317' : '', ANTHROPIC_AUTH_TOKEN: 'fixture',
        WT_QUOTA_PROXY_ORIGINS: 'http://127.0.0.1:8317', WT_QUOTA_WATCH_ALLOW_DUPLICATE: '1',
        WT_QUOTA_WATCH_TEST_SLEEP_LOG: join(root, 'sleeps'), WT_QUOTA_WATCH_TEST_SLEEP_BARRIER: '',
        WT_QUOTA_WATCH_TEST_MAX_CYCLES: String(readings.length) },
    })
    return result
  } finally { rmSync(root, { recursive: true, force: true }) }
}

function runWatcher(args, options) {
  const preload = options.preload ?? join(options.env.CLAUDE_CONFIG_DIR, 'logical-timers.mjs')
  const existing = options.preload ? readFileSync(preload, 'utf8') : ''
  writeFileSync(preload, `globalThis.setTimeout = (fn, ms) => { if (ms === 0) Promise.resolve().then(fn); return {} }
globalThis.clearTimeout = () => {}
globalThis.AbortController = class { signal = {}; abort() {} }
${existing}`)
  const entry = join(options.env.CLAUDE_CONFIG_DIR, 'watch.mjs')
  const canonical = new URL('../../../../plugin/bin/wt-quota-watch.mjs', import.meta.url)
  writeFileSync(entry, readSource(WATCH, 'utf8').replace(/from '(\.[^']+)'/g,
    (_, specifier) => `from ${JSON.stringify(new URL(specifier, canonical).href)}`))
  return runPlugin(entry, { ...options, preload, args, now: FIXED_NOW,
    spawn: (_binary, [probe], settings) => {
      const result = runPlugin(probe, { env: settings.env, now: FIXED_NOW })
      return {
        stdout: { on: (_event, callback) => callback(Buffer.from(result.stdout)) },
        stderr: { on: (_event, callback) => callback(Buffer.from(result.stderr)) },
        on: (event, callback) => { if (event === 'close') callback(result.status) },
        kill: () => { throw new Error('unexpected probe termination') },
      }
    },
  })
}

for (const proxy of [false, true]) {
  const route = proxy ? 'multi-family' : 'single-family'
  for (const reset of [FUTURE_RESET, null, 'invalid']) {
    test(`${route}: one-point oscillation with deadline ${reset} stays quiet`, () => {
      // The first 90 establishes the baseline; the requested sequence starts at the next 95.
      const result = runHysteresis([90, 95, 94, 95, 94, 95], { proxy, reset })
      assert.equal(result.status, 0, result.stderr)
      assert.equal(countLines(result.stdout, /crossed the 95% threshold/), 1, 'one-point oscillation must cross 95 exactly once')
      assert.equal(countLines(result.stdout, /^QUOTA (DROP|RESET) /), 0, 'minor dips must emit neither DROP nor RESET')
    })
  }

  test(`${route}: a six-point drop prints once and re-arms 95`, () => {
    const result = runHysteresis([90, 95, 89, 95], { proxy })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(countLines(result.stdout, /^QUOTA DROP /), 1)
    assert.equal(countLines(result.stdout, /crossed the 95% threshold/), 2)
  })

  test(`${route}: startup at 95 stays baselined across one-point oscillation`, () => {
    const result = runHysteresis([95, 94, 95, 94, 95], { proxy })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(countLines(result.stdout, /crossed the 95% threshold/), 0)
    assert.equal(countLines(result.stdout, /^QUOTA (DROP|RESET) /), 0)
  })

  test(`${route}: cumulative small dips reach the minimum from the retained maximum`, () => {
    const result = runHysteresis([90, 95, 94, 93, 92, 91, 90, 95], { proxy })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(countLines(result.stdout, /^QUOTA DROP /), 1)
    assert.equal(countLines(result.stdout, /crossed the 95% threshold/), 2)
  })

  test(`${route}: extending a future deadline does not prove a reset`, () => {
    const result = runHysteresis([90, 95, { pct: 94, resetsAt: '2030-01-03T00:00:00Z' }, 95], { proxy })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(countLines(result.stdout, /^QUOTA (DROP|RESET) /), 0)
    assert.equal(countLines(result.stdout, /crossed the 95% threshold/), 1)
  })

  test(`${route}: large drop near a fired threshold does not prematurely re-arm it`, () => {
    const result = runHysteresis([90, 100, 94, 95, 90, 95], { proxy })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(countLines(result.stdout, /crossed the 95% threshold/), 2)
  })

  // Only the single-family route has an account identity; the multi-family cases are below.
  for (const pct of proxy ? [] : [3, 94, 96]) {
    test(`${route}: advanced elapsed deadline prints RESET immediately at ${pct}`, () => {
      const result = runHysteresis([{ pct: 95, resetsAt: PAST_RESET }, { pct, resetsAt: FUTURE_RESET }], { proxy })
      assert.equal(result.status, 0, result.stderr)
      assert.equal(countLines(result.stdout, /^QUOTA RESET /), 1)
      assert.equal(countLines(result.stdout, /^QUOTA DROP /), 0)
    })
  }

  test(`${route}: exact five-point boundary re-arms, smaller dip does not`, () => {
    const result = runHysteresis([90, 95, 90.01, 95, 90, 95], { proxy })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(countLines(result.stdout, /^QUOTA DROP /), 1)
    assert.equal(countLines(result.stdout, /crossed the 95% threshold/), 2)
  })

  test(`${route}: --min-drop accepts a fractional override`, () => {
    const result = runHysteresis([90, 95, 93, 95, 92.5, 95], { proxy, args: ['--min-drop', '2.5'] })
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(countLines(result.stdout, /^QUOTA DROP /), 1)
    assert.equal(countLines(result.stdout, /crossed the 95% threshold/), 2)
  })
}

for (const proxy of [false, true]) {
  const route = proxy ? 'multi-family' : 'single-family'

  test(`${route}: a reading a full minimum below a fired threshold re-arms it, even inside an ignored dip`, () => {
    const result = runHysteresis([90, 100, 94, 90, 95], { proxy })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(countLines(result.stdout, /^QUOTA DROP /), 1)
    assert.equal(countLines(result.stdout, /crossed the 95% threshold/), 2, result.stdout)
  })

  test(`${route}: a fractional minimum drop is met at its exact decimal boundary`, () => {
    const result = runHysteresis([90, 95, 92.4, 95], { proxy, args: ['--min-drop', '2.6'] })
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(countLines(result.stdout, /^QUOTA DROP /), 1, result.stdout)
    assert.equal(countLines(result.stdout, /crossed the 95% threshold/), 2, result.stdout)
  })
}

// Without an identity signal an advanced deadline proves no reset: a different account looks the same.
// Any drop across it stays the classifier's DROP, whatever its size; a rise across it prints nothing.
const MULTI_FAMILY_ADVANCED = [
  [3, 'QUOTA DROP codex 7d: 3% (was 95%) — reset likely but unverified: past the reported reset time'],
  [94, 'QUOTA DROP codex 7d: 94% (was 95%) — reset likely but unverified: past the reported reset time'],
  [96, null],
]
for (const [pct, expected] of MULTI_FAMILY_ADVANCED) {
  test(`multi-family: advanced elapsed deadline is no RESET without an identity signal at ${pct}`, () => {
    const result = runHysteresis([{ pct: 95, resetsAt: PAST_RESET }, { pct, resetsAt: FUTURE_RESET }], { proxy: true })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(countLines(result.stdout, /^QUOTA RESET /), 0, result.stdout)
    assert.equal(countLines(result.stdout, /^QUOTA DROP /), expected ? 1 : 0, result.stdout)
    if (expected) assert.ok(result.stdout.includes(expected), result.stdout)
    assert.equal(countLines(result.stdout, /crossed the/), 0, result.stdout)
  })
}

// The real reset after a corrected deadline is locked on the single-family route, where continuity
// exists, by the state selftest's "a deadline corrected during an ignored dip is kept" case.
test('multi-family: a deadline corrected during an ignored dip is kept: no false RESET, no repeated crossing', () => {
  const at = (iso) => Date.parse(iso)
  const result = runHysteresis([
    { pct: 95, resetsAt: '2030-01-02T00:00:00Z', nowMs: at('2030-01-01T00:00:00Z') },
    { pct: 94, resetsAt: '2030-01-03T00:00:00Z', nowMs: at('2030-01-01T12:00:00Z') },
    { pct: 95, resetsAt: '2030-01-03T00:00:00Z', nowMs: at('2030-01-02T00:00:00Z') },
    { pct: 95, resetsAt: '2030-01-10T00:00:00Z', nowMs: at('2030-01-03T00:00:00Z') },
  ], { proxy: true })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(countLines(result.stdout, /^QUOTA (DROP|RESET) /), 0, result.stdout)
  assert.equal(countLines(result.stdout, /crossed the/), 0, result.stdout)
})

for (const value of ['nope', '-1', 'NaN', 'Infinity', '', '5junk', '101']) {
  test(`--min-drop rejects ${JSON.stringify(value)} with a usage error`, () => {
    const result = runHysteresis([90], { args: ['--min-drop', value] })
    assert.equal(result.status, 2)
    assert.match(result.stdout, /invalid --min-drop/)
  })
}

test('--min-drop requires a value', () => {
  const result = runHysteresis([90], { args: ['--min-drop'] })
  assert.equal(result.status, 2)
  assert.match(result.stdout, /missing value for --min-drop/)
})

test('--help documents the minimum drop and default', () => {
  const result = runHysteresis([90], { args: ['--min-drop', '5', '--help'] })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /--min-drop <points>.*default 5/)
})

test('--min-drop zero retains one-point drop reporting', () => {
  const result = runHysteresis([90, 95, 94, 95], { args: ['--min-drop', '0'] })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(countLines(result.stdout, /^QUOTA DROP /), 1)
  assert.equal(countLines(result.stdout, /crossed the 95% threshold/), 2)
})
