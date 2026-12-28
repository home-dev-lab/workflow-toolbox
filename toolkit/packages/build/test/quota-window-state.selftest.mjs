import assert from 'node:assert/strict'
import { runPlugin } from '../../../test-support/in-process-plugin.mjs'
import { files } from '../../../test-support/virtual-file-operations.mjs'
import { readFileSync as readSource } from 'node:fs'
const { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } = files
const tmpdir = () => '/virtual/tmp'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'

const WATCH = process.env.WT_QUOTA_WATCH_TEST_SCRIPT || fileURLToPath(new URL('../../../../plugin/bin/wt-quota-watch.mjs', import.meta.url))
const ACCOUNT_KEY = 'token-fixture123fixture123'

// Observe the real event maps at every sleep boundary, without adding a shipped test seam.
function instrumentWatcher(cfg) {
  const source = readSource(WATCH, 'utf8').replace(/from '(\.[^']+)'/g,
    (_, specifier) => `from ${JSON.stringify(new URL(specifier, new URL('../../../../plugin/bin/wt-quota-watch.mjs', import.meta.url)).href)}`)
  const instrumented = source.replace('async function sleep(ms) {',
    `async function sleep(ms) {\n  pollFinished(state)`)
  assert.notEqual(instrumented, source, 'the poll-boundary observation seam must be installed')
  const script = join(cfg, 'watch.mjs')
  writeFileSync(script, instrumented.replace("import { spawn }", () => `import { pollFinished } from ${JSON.stringify(pathToFileURL(join(cfg, 'fixture.mjs')).href)}\nimport { spawn }`))
  return script
}

function fixtureSource(cfg, readings, cache, fingerprint) {
  return `
import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const cfg = ${JSON.stringify(cfg)}
const readings = ${JSON.stringify(readings)}
export function index() { try { return Number(readFileSync(join(cfg, 'cycle'), 'utf8')) } catch { return 0 } }
export function reading(n) { return { configDir: cfg, accountKey: '${ACCOUNT_KEY}', ...readings[n] } }
export function prepare(n) {
  if (Number.isFinite(readings[n].nowMs)) Date.now = () => readings[n].nowMs
  if (!${cache}) rmSync(join(cfg, '.quota-cache.json'), { force: true })
  if (${fingerprint}) writeFileSync(join(cfg, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: readings[n].fixtureAccount === null ? null : readings[n].fixtureAccount || 'fixture-account' } }))
}
export function pollFinished(state) {
  const maps = Object.fromEntries(['lastPct', 'lastResetsAt', 'fired'].map(key => [key, [...state[key].keys()]]))
  appendFileSync(join(cfg, 'snapshots'), JSON.stringify(maps) + '\\n')
  const next = index() + 1
  writeFileSync(join(cfg, 'cycle'), String(next))
  if (next >= readings.length) return
  prepare(next)
   // The watcher uses a cached reading only when it carries the login's fingerprint:
  // without it every cache case would silently fall through to a live probe and prove nothing.
  if (${cache}) writeFileSync(join(cfg, '.quota-cache.${ACCOUNT_KEY}.json'), JSON.stringify({ at: Date.now(), data: { ...reading(next), accountFingerprint: fingerprintOf(next) } }))
}
function fingerprintOf(n) {
  return createHash('sha256').update(readings[n].fixtureAccount || 'fixture-account').digest('hex').slice(0, 8)
}
prepare(0)
`
}

function runPolls(readings, { cache = false, fingerprint = true } = {}) {
  mkdirSync(tmpdir(), { recursive: true })
  const cfg = mkdtempSync(join(tmpdir(), 'wt-quota-state-'))
  try {
    writeFileSync(join(cfg, 'fixture.mjs'), fixtureSource(cfg, readings, cache, fingerprint))
    const probe = join(cfg, 'probe.mjs')
    writeFileSync(probe, `import { appendFileSync } from 'node:fs'
import { index, reading, prepare } from './fixture.mjs'
appendFileSync(${JSON.stringify(join(cfg, 'probes'))}, 'probe\\n')
prepare(index())
console.log(JSON.stringify(reading(index())))`)
    const result = runWatcher(instrumentWatcher(cfg), ['--probe', probe, '--poll', '5', '--timeout', '3'], {
      encoding: 'utf8', timeout: 60_000,
      // A token-launched session: the watcher reads the token-keyed file the fixture seeds and
      // never refills it, so a reading the fixture does not seed is measured live.
      env: { WT_SESSION_CONFIG_DIR_SET: '1', ANTHROPIC_BASE_URL: '', ANTHROPIC_AUTH_TOKEN: '', WT_SESSION_ROLE: '',
        CLAUDE_CONFIG_DIR: cfg, CLAUDE_CODE_OAUTH_TOKEN: 'fixture-token', WT_QUOTA_WATCH_ALLOW_DUPLICATE: '1',
        WT_QUOTA_WATCH_TEST_SLEEP_LOG: join(cfg, 'sleeps'), WT_QUOTA_WATCH_TEST_SLEEP_BARRIER: '',
        WT_QUOTA_WATCH_TEST_MAX_CYCLES: String(readings.length) },
    })
    assert.equal(result.status, 0, result.stderr)
    return { stdout: result.stdout,
      snapshots: readFileSync(join(cfg, 'snapshots'), 'utf8').trim().split('\n').map(line => JSON.parse(line)),
      probes: readFileSync(join(cfg, 'probes'), 'utf8').trim().split('\n').length }
  } finally { rmSync(cfg, { recursive: true, force: true }) }
}

function runWatcher(entry, args, options = {}) {
  const root = options.env?.CLAUDE_CONFIG_DIR ?? '/virtual/tmp'
  mkdirSync(root, { recursive: true })
  const preload = join(root, 'logical-timers.mjs')
  writeFileSync(preload, `globalThis.setTimeout = (fn, ms) => { if (ms === 0) Promise.resolve().then(fn); return {} }
globalThis.clearTimeout = () => {}`)
  if (entry === WATCH) {
    const canonical = new URL('../../../../plugin/bin/wt-quota-watch.mjs', import.meta.url)
    entry = join(root, 'help-watch.mjs')
    writeFileSync(entry, readSource(WATCH, 'utf8').replace(/from '(\.[^']+)'/g,
      (_, specifier) => `from ${JSON.stringify(new URL(specifier, canonical).href)}`))
  }
  return runPlugin(entry, { ...options, preload, args,
    spawn: (_binary, [probe], settings) => {
      const result = runPlugin(probe, { env: settings.env })
      return {
        stdout: { on: (_event, callback) => callback(Buffer.from(result.stdout)) },
        stderr: { on: (_event, callback) => callback(Buffer.from(result.stderr)) },
        on: (event, callback) => { if (event === 'close') callback(result.status) },
        kill: () => { throw new Error('unexpected probe termination') },
      }
    },
  })
}

test('control: a complete cached reading is used, so the cache path is really exercised', () => {
  const result = runPolls([
    { five_hour: { pct: 96 }, seven_day: { pct: 81 } },
    { five_hour: { pct: 97 }, seven_day: { pct: 82 } },
  ], { cache: true })
  assert.equal(result.probes, 1, 'the second reading must come from the cache')
})

test('a malformed optional cache window falls through to live measurement', () => {
  const result = runPolls([
    { five_hour: { pct: 96 }, seven_day: { pct: 81 } },
    { five_hour: { pct: 'unavailable' }, seven_day: { pct: 38 } },
  ], { cache: true })
  assert.equal(result.probes, 2, 'a malformed optional cache measurement must not be trusted')
})

// A reading with no numeric window is rejected and is not an observation: window history
// survives it, so recovery neither repeats a crossing nor loses a reset.
const rejectedSevenDay = [['null', { seven_day: null }], ['missing key', {}],
  ['null percentage', { seven_day: { pct: null, pctRaw: null, resets_at: null } }]]
for (const [variant, rejected] of rejectedSevenDay) {
  test(`a rejected live reading (seven_day ${variant}) does not repeat a threshold crossing`, () => {
    const result = runPolls([{ seven_day: { pct: 79 } }, { seven_day: { pct: 81 } }, rejected, { seven_day: { pct: 81 } }])
    const crossings = result.stdout.split('\n').filter(line => line.includes('crossed the 80% threshold'))
    assert.equal(crossings.length, 1, `exactly one 80% crossing expected:\n${result.stdout}`)
    assert.match(crossings[0], /^QUOTA 7d: 81% — crossed the 80% threshold/)
    assert.match(result.stdout, /QUOTA WATCH DEGRADED: probe output INVALID \(missing window\(s\): five_hour,seven_day\)/)
  })
  test(`a rejected live reading (seven_day ${variant}) keeps the next seven-day reset`, () => {
    const result = runPolls([{ seven_day: { pct: 79 } }, { seven_day: { pct: 81 } }, rejected, { seven_day: { pct: 4 } }])
    assert.match(result.stdout, /^QUOTA RESET 7d: 4% \(was 81%\) — new window, capacity available$/m,
      `the reset after a rejected reading must be reported:\n${result.stdout}`)
  })
}

test('help explicitly describes five-hour usage as optional', () => {
  const result = runWatcher(WATCH, ['--help'])
  assert.equal(result.status, 0)
  assert.match(result.stdout, /optional five-hour/, 'help must name the optional five-hour window')
})

const DIP_NOW = Date.parse('2030-01-01T00:00:00Z')
const DIP_DEADLINE = '2030-01-08T00:00:00Z'
const dipReading = (pct, resetsAt = DIP_DEADLINE, nowMs = DIP_NOW) => ({
  nowMs, five_hour: { pct: 20, resets_at: DIP_DEADLINE }, seven_day: { pct, resets_at: resetsAt },
})
const eventLines = (stdout) => stdout.split('\n').filter(line => /^QUOTA (DROP|RESET) /.test(line))

for (const cache of [false, true]) {
  test(`five one-point seven-day dips produce zero DROP lines (${cache ? 'cache' : 'live'})`, () => {
    const result = runPolls([4, 3, 5, 4, 6, 5, 7, 6, 8, 7].map(pct => dipReading(pct)), { cache })
    assert.equal(result.probes, cache ? 1 : 10, 'the requested reading path must be exercised')
    assert.equal(eventLines(result.stdout).length, 0, `five one-point dips must be silent:\n${result.stdout}`)
  })
}

test('one-point dips never re-arm a threshold already crossed', () => {
  const result = runPolls([79, 80, 79, 80, 79, 80].map(pct => dipReading(pct)))
  const crossings = result.stdout.split('\n').filter(line => line.includes('crossed the 80% threshold'))
  assert.equal(crossings.length, 1, `the 80% threshold must fire only once:\n${result.stdout}`)
  assert.equal(eventLines(result.stdout).length, 0)
})

test('the recent maximum preserves a cumulative five-point drop at full precision', () => {
  const result = runPolls([8, 7, 3.01, 3].map(pct => dipReading(pct)))
  assert.equal(eventLines(result.stdout).length, 1, 'only the full five-point drop must emit')
  assert.match(eventLines(result.stdout)[0], /^QUOTA DROP 7d: 3% \(was 8%\)/)
})

test('a real reset with an advanced deadline still emits after the silent dips', () => {
  const readings = [4, 3, 5, 4, 6, 5, 7, 6, 8, 7].map(pct => dipReading(pct))
  readings.push(dipReading(1, '2030-01-15T00:00:00Z', Date.parse(DIP_DEADLINE)))
  const result = runPolls(readings)
  assert.deepEqual(eventLines(result.stdout), [
    'QUOTA RESET 7d: 1% (was 8%) — reset deadline advanced; new window, thresholds re-armed',
  ])
})

test('an early deadline change does not turn a one-point dip into an event', () => {
  const result = runPolls([dipReading(8), dipReading(7, '2030-01-09T00:00:00Z')])
  assert.deepEqual(eventLines(result.stdout), [])
})

test('a passed or unknown deadline still suppresses a one-point dip', () => {
  for (const deadline of [null, 'invalid', '2029-12-31T00:00:00Z']) {
    const result = runPolls([dipReading(8, deadline), dipReading(7, deadline)])
    assert.equal(eventLines(result.stdout).length, 0, `a minor dip with deadline ${deadline} must be silent`)
  }
})

test('unknown account continuity still suppresses a one-point dip', () => {
  const unknown = runPolls([dipReading(8), dipReading(7)], { fingerprint: false })
  assert.deepEqual(eventLines(unknown.stdout), [])
})

test('a known account change is reported despite a one-point drop', () => {
  const changed = runPolls([dipReading(8), { ...dipReading(7), fixtureAccount: 'other-fixture' }])
  assert.match(changed.stdout, /QUOTA ACCOUNT CHANGED:/)
})

for (const dropDuringGap of [true, false]) {
  test(`an identity gap does not re-arm a threshold on a one-point dip (${dropDuringGap ? 'unreadable' : 'recovered'} fingerprint)`, () => {
    const readings = [
      { ...dipReading(79), fixtureAccount: 'account-a' },
      { ...dipReading(80), fixtureAccount: 'account-a' },
      { ...dipReading(dropDuringGap ? 79 : 80), fixtureAccount: null },
      { ...dipReading(dropDuringGap ? 80 : 79), fixtureAccount: 'account-b' },
    ]
    if (!dropDuringGap) readings.push({ ...dipReading(80), fixtureAccount: 'account-b' })
    const result = runPolls(readings.map(reading => ({ ...reading, accountKey: 'login' })))
    assert.equal(result.probes, readings.length, 'every identity-gap reading must be measured live')
    const crossings = result.stdout.split('\n').filter(line => line.includes('crossed the 80% threshold'))
    assert.equal(crossings.length, 1, `an unproven account change must not re-arm on noise:\n${result.stdout}`)
    assert.deepEqual(eventLines(result.stdout), [])
  })
}

test('an advanced deadline proves even a one-point reset and re-arms thresholds', () => {
  const nextDeadline = '2030-01-15T00:00:00Z'
  const afterReset = Date.parse(DIP_DEADLINE)
  const result = runPolls([dipReading(80), dipReading(79, nextDeadline, afterReset), dipReading(80, nextDeadline, afterReset)])
  assert.match(result.stdout, /^QUOTA RESET 7d: 79% \(was 80%\) — reset deadline advanced/m)
  assert.equal(result.stdout.split('\n').filter(line => line.includes('crossed the 80% threshold')).length, 1)
})

test('a deadline corrected during an ignored dip is kept: no false RESET, the real one still fires', () => {
  const [jan2, jan3] = ['2030-01-02T00:00:00Z', '2030-01-03T00:00:00Z']
  const result = runPolls([
    dipReading(95, jan2),
    dipReading(94, jan3, Date.parse('2030-01-01T12:00:00Z')),
    dipReading(95, jan3, Date.parse(jan2)),
    dipReading(95, '2030-01-10T00:00:00Z', Date.parse(jan3)),
  ])
  assert.deepEqual(eventLines(result.stdout), [
    'QUOTA RESET 7d: 95% (was 95%) — reset deadline advanced; new window, thresholds re-armed',
  ], `only the reset after the corrected deadline may print:\n${result.stdout}`)
  assert.equal(result.stdout.split('\n').filter(line => line.includes('crossed the 95% threshold')).length, 1)
})

test('equivalent reset encodings still describe the same future window', () => {
  const result = runPolls([dipReading(8), dipReading(7, Date.parse(DIP_DEADLINE) / 1000)])
  assert.equal(eventLines(result.stdout).length, 0)
})

test('the optional five-hour window uses the same dip policy independently', () => {
  const readings = [80, 79, 80].map(pct => ({ ...dipReading(30), five_hour: { pct, resets_at: DIP_DEADLINE } }))
  const result = runPolls(readings)
  assert.equal(eventLines(result.stdout).length, 0)
  assert.doesNotMatch(result.stdout, /crossed the 80% threshold/)
})
