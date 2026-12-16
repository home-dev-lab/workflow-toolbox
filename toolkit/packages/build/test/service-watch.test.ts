// service-watch.test.ts — behavior gates for plugin/bin/wt-service-watch.mjs,
// plugin/bin/lib/service-flag.mjs, and the flag-consulting change in
// plugin/bin/wt-arc-watch.mjs.
//
// WHAT THIS PROTECTS. During a real Anthropic outage every other monitor keeps
// running (they are scripts, nothing stops them), and their events become
// noise the session cannot reason about. wt-service-watch.mjs maintains a
// flag file the other monitors consult to fall silent meanwhile. The single
// most dangerous failure mode is the inverse of the feature: a PROBE failure
// (network down, bad JSON, HTTP error) must never be read as an outage, or a
// transient blip would blind every monitor on the machine. That is why "probe
// failure never writes/deletes the flag" gets as much coverage below as the
// happy path.
//
// Service-status cases execute the complete entry in-process with private files
// and a fixture clock. The remaining quota/arc cases still use child processes.
// Payloads are injected via `--fixture <path>` (wt-service-watch.mjs
// reads a local JSON file instead of fetching). `--once` runs a single poll
// iteration and exits, so transitions are tested by chaining several `--once`
// invocations against the same `--flag` path, exactly the way the real
// process would see them across successive polls.

import { spawn } from 'node:child_process'
import { HOOK_SPAWN_TIMEOUT_MS, spawnSync as boundedSpawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, readdirSync, existsSync, realpathSync, utimesSync, watch } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, it, expect } from 'vitest'
import { quotaCli } from './helpers/private-quota-cli.js'
import { FixtureDate, fixtureInstant } from './helpers/private-plugin-cli.js'
import { moduleSandbox } from './helpers/module-sandbox.js'
import * as fileApi from 'node:fs'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const SERVICE_WATCH = join(REPO_ROOT, 'plugin/bin/wt-service-watch.mjs')
const ARC_WATCH = join(REPO_ROOT, 'plugin/bin/wt-arc-watch.mjs')
const MONITORS_JSON = join(REPO_ROOT, 'plugin/monitors/monitors.json')
const SERVICE_FLAG_LIB = join(REPO_ROOT, 'plugin/bin/lib/service-flag.mjs')
const QUOTA_WATCH = join(REPO_ROOT, 'plugin/bin/wt-quota-watch.mjs')
const QUOTA_CACHE_LIB = join(REPO_ROOT, 'plugin/bin/lib/quota-cache.mjs')
const QUOTA_BACKOFF_LIB = join(REPO_ROOT, 'plugin/bin/lib/quota-backoff.mjs')
const QUOTA_CACHE_TOLERANCE_LIB = join(REPO_ROOT, 'plugin/bin/lib/quota-cache-tolerance.mjs')
const QUOTA_WINDOW_COMPLETENESS_LIB = join(REPO_ROOT, 'plugin/bin/lib/quota-window-completeness.mjs')
const CONTAINMENT_CEILING_MS = HOOK_SPAWN_TIMEOUT_MS
// Five chained probe processes, plus teardown after containment.
const CONTAINMENT_TEST_BUDGET_MS = CONTAINMENT_CEILING_MS * 5 + 5000

// Exit at the real watcher's sleep boundary, after all output for that poll.
// A delegation fixture creates its transcript only after the gate's first check.
function runArcPoll(project: string, env: NodeJS.ProcessEnv, delegationFile?: string) {
  const preload = join(tmpRoot('wt-arc-poll-'), 'poll.mjs')
  writeFileSync(preload, `import fs from 'node:fs';
    const original = globalThis.setTimeout;
    const waitFrame = ${JSON.stringify(`at wait (${pathToFileURL(realpathSync(ARC_WATCH)).href}:`)};
    let delegated = false;
    let polls = 0;
    globalThis.setTimeout = function(callback, ms, ...args) {
      if (ms !== 5000 || !(new Error().stack ?? '').includes(waitFrame)) return original(callback, ms, ...args);
      if (${JSON.stringify(delegationFile ?? '')} && !delegated) {
        delegated = true;
        fs.writeFileSync(${JSON.stringify(delegationFile ?? '')}, '{}');
        process.stderr.write('DELEGATION GATE WITNESS\\n');
        return setImmediate(callback, ...args);
      }
      if (++polls < 2) return setImmediate(callback, ...args);
      process.stderr.write('ARC POLL WITNESS\\n'); process.exit(0);
    };`)
  const res = boundedSpawnSync(process.execPath, ['--import', pathToFileURL(preload).href, ARC_WATCH, '--project', project, '--poll', '5', '--stale', '1'], { encoding: 'utf8', env })
  expect(res.status, res.stderr).toBe(0)
  expect(res.stderr).toContain('ARC POLL WITNESS')
  if (delegationFile) expect(res.stderr).toContain('DELEGATION GATE WITNESS')
  return res
}

function runQuotaUntilArmed(cfg: string) {
  const preload = join(tmpRoot('wt-quota-armed-'), 'armed.mjs')
  writeFileSync(preload, `import { writeSync } from 'node:fs';
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = function(chunk, ...args) {
      const result = write(chunk, ...args);
      if (String(chunk).includes('QUOTA WATCH ARMED')) {
        writeSync(2, 'QUOTA ARMED WITNESS\\n');
        setImmediate(() => process.exit(0));
      }
      return result;
    };`)
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: cfg }
  for (const key of Object.keys(env)) if (key.startsWith('WT_QUOTA_WATCH_TEST_')) delete env[key]
  const res = boundedSpawnSync(process.execPath, ['--import', pathToFileURL(preload).href, QUOTA_WATCH, '--poll', '5', '--timeout', '1'], { encoding: 'utf8', env })
  expect(res.status, res.stderr).toBe(0)
  expect(res.stderr).toContain('QUOTA ARMED WITNESS')
  return res
}

// Keep the existing call sites while running the real reader with explicit
// private-directory filesystem and clock adapters.
function readDegradedViaChildProcess(flagPath: string): unknown {
  const { isServiceDegraded } = moduleSandbox({ 'node:fs/promises': {
    readFile: (file: string, encoding: BufferEncoding) => readFileSync(file, encoding),
  }, 'node:os': { homedir: () => join(flagPath, '..', 'home') } },
  { process: { env: {} }, Date: FixtureDate }).load(SERVICE_FLAG_LIB) as {
    isServiceDegraded: (file: string) => Promise<unknown>
  }
  return isServiceDegraded(flagPath)
}

// A stand-in "own config dir" for every test in this file's quota-cache describe block —
// not a real path, just a stable string every read/write in a given test agrees on, the
// way a real caller's CLAUDE_CONFIG_DIR would be one value for the whole process.
const TEST_OWN_CONFIG_DIR = '/test/own-config-dir'

// Same Vite-external-path rationale as readDegradedViaChildProcess above, applied to the
// two quota-watch helper libs. `expectedConfigDir` is REQUIRED (mirrors the production
// signature — see plugin/bin/lib/quota-cache.mjs) so a test cannot silently exercise a
// path that skips the provenance check by omission.
function readQuotaCacheViaChildProcess(cachePath: string, ttlMs?: number, expectedConfigDir: string = TEST_OWN_CONFIG_DIR): unknown {
  const res = boundedSpawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { readQuotaCache } from ${JSON.stringify(pathToFileURL(QUOTA_CACHE_LIB).href)};
       const r = await readQuotaCache(${JSON.stringify(cachePath)}, ${ttlMs !== undefined ? ttlMs : 'undefined'}, ${JSON.stringify(expectedConfigDir)});
       process.stdout.write(JSON.stringify(r));`,
    ],
    { encoding: 'utf8' },
  )
  if (res.status !== 0) throw new Error(`quota-cache read child failed: ${res.stderr}`)
  return JSON.parse(res.stdout)
}

function writeQuotaCacheViaChildProcess(cachePath: string, data: unknown, expectedConfigDir: string = TEST_OWN_CONFIG_DIR): void {
  const res = boundedSpawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { writeQuotaCacheAtomic } from ${JSON.stringify(pathToFileURL(QUOTA_CACHE_LIB).href)};
       await writeQuotaCacheAtomic(${JSON.stringify(cachePath)}, ${JSON.stringify(data)}, ${JSON.stringify(expectedConfigDir)});`,
    ],
    { encoding: 'utf8' },
  )
  if (res.status !== 0) throw new Error(`quota-cache write child failed: ${res.stderr}`)
}

function computeBackoffViaChildProcess(pollSeconds: number, consecutiveFailures: number): number {
  const res = boundedSpawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { computeBackoffMs } from ${JSON.stringify(pathToFileURL(QUOTA_BACKOFF_LIB).href)};
       process.stdout.write(JSON.stringify(computeBackoffMs(${pollSeconds}, ${consecutiveFailures})));`,
    ],
    { encoding: 'utf8' },
  )
  if (res.status !== 0) throw new Error(`backoff child failed: ${res.stderr}`)
  return JSON.parse(res.stdout)
}

function computeWatcherCacheToleranceViaChildProcess(pollSeconds: number): number {
  const res = boundedSpawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { computeWatcherCacheToleranceMs } from ${JSON.stringify(pathToFileURL(QUOTA_CACHE_TOLERANCE_LIB).href)};
       process.stdout.write(JSON.stringify(computeWatcherCacheToleranceMs(${pollSeconds})));`,
    ],
    { encoding: 'utf8' },
  )
  if (res.status !== 0) throw new Error(`cache-tolerance child failed: ${res.stderr}`)
  return JSON.parse(res.stdout)
}

function readDefaultCacheTtlMsViaChildProcess(): number {
  const res = boundedSpawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { DEFAULT_CACHE_TTL_MS } from ${JSON.stringify(pathToFileURL(QUOTA_CACHE_LIB).href)};
       process.stdout.write(JSON.stringify(DEFAULT_CACHE_TTL_MS));`,
    ],
    { encoding: 'utf8' },
  )
  if (res.status !== 0) throw new Error(`cache-ttl child failed: ${res.stderr}`)
  return JSON.parse(res.stdout)
}

function readMaxToleranceMsViaChildProcess(): number {
  const res = boundedSpawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { MAX_TOLERANCE_MS } from ${JSON.stringify(pathToFileURL(QUOTA_CACHE_TOLERANCE_LIB).href)};
       process.stdout.write(JSON.stringify(MAX_TOLERANCE_MS));`,
    ],
    { encoding: 'utf8' },
  )
  if (res.status !== 0) throw new Error(`max-tolerance child failed: ${res.stderr}`)
  return JSON.parse(res.stdout)
}

function readShortestWatchedWindowMsViaChildProcess(): number {
  const res = boundedSpawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { SHORTEST_WATCHED_WINDOW_MS } from ${JSON.stringify(pathToFileURL(QUOTA_CACHE_TOLERANCE_LIB).href)};
       process.stdout.write(JSON.stringify(SHORTEST_WATCHED_WINDOW_MS));`,
    ],
    { encoding: 'utf8' },
  )
  if (res.status !== 0) throw new Error(`shortest-window child failed: ${res.stderr}`)
  return JSON.parse(res.stdout)
}

function isUsableReadingViaChildProcess(windows: unknown): boolean {
  const res = boundedSpawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { isUsableReading } from ${JSON.stringify(pathToFileURL(QUOTA_WINDOW_COMPLETENESS_LIB).href)};
       process.stdout.write(JSON.stringify(isUsableReading(${JSON.stringify(windows)})));`,
    ],
    { encoding: 'utf8' },
  )
  if (res.status !== 0) throw new Error(`window-completeness child failed: ${res.stderr}`)
  return JSON.parse(res.stdout)
}

// Real OS-level concurrency (not just interleaved promises in one event loop) — the
// property under test is whether several independent PROCESSES writing the same cache
// path can ever leave a reader with a torn/partial file, which an in-process Promise.all
// would not exercise faithfully (one process, one fs driver, naturally serialized syscalls).
function writeQuotaCacheAsync(cachePath: string, data: unknown, expectedConfigDir: string = TEST_OWN_CONFIG_DIR): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      '--input-type=module',
      '-e',
      `import { writeQuotaCacheAtomic } from ${JSON.stringify(pathToFileURL(QUOTA_CACHE_LIB).href)};
       await writeQuotaCacheAtomic(${JSON.stringify(cachePath)}, ${JSON.stringify(data)}, ${JSON.stringify(expectedConfigDir)});`,
    ])
    let stderr = ''
    child.stderr.on('data', (d) => {
      stderr += d
    })
    child.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`concurrent writer failed: ${stderr}`))
    })
  })
}

function sampleCachePublications(dir: string, cachePath: string) {
  const samples: string[] = []
  let published!: () => void
  let failed!: (error: unknown) => void
  const first = new Promise<void>((resolve, reject) => { published = resolve; failed = reject })
  const watcher = watch(dir, () => {
    try { samples.push(readFileSync(cachePath, 'utf8')); published() }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failed(error) }
  })
  const signal = AbortSignal.timeout(CONTAINMENT_CEILING_MS)
  const onTimeout = () => failed(new Error('waiting for cache publication witness'))
  signal.addEventListener('abort', onTimeout, { once: true })
  const close = () => { watcher.close(); signal.removeEventListener('abort', onTimeout) }
  return { samples, first, close }
}

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

function tmpRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

function writeFixture(dir: string, name: string, payload: unknown): string {
  const p = join(dir, name)
  writeFileSync(p, typeof payload === 'string' ? payload : JSON.stringify(payload))
  return p
}

function operationalPayload() {
  return {
    status: { indicator: 'none', description: 'All Systems Operational' },
    components: [
      { name: 'Claude API (api.anthropic.com)', status: 'operational' },
      { name: 'Claude Code', status: 'operational' },
      { name: 'claude.ai', status: 'operational' },
    ],
    incidents: [],
  }
}

function degradedApiPayload() {
  return {
    status: { indicator: 'major', description: 'Major Service Outage' },
    components: [
      { name: 'Claude API (api.anthropic.com)', status: 'major_outage' },
      { name: 'Claude Code', status: 'operational' },
      { name: 'claude.ai', status: 'operational' },
    ],
    incidents: [
      {
        name: 'Elevated errors on the API',
        impact: 'major',
        status: 'investigating',
        started_at: '2026-07-30T00:00:00Z',
        incident_updates: [{ body: 'We are investigating elevated error rates.' }],
      },
    ],
  }
}

function claudeAiOnlyDegradedPayload() {
  return {
    status: { indicator: 'minor', description: 'Minor Service Outage' },
    components: [
      { name: 'Claude API (api.anthropic.com)', status: 'operational' },
      { name: 'Claude Code', status: 'operational' },
      { name: 'claude.ai', status: 'partial_outage' },
    ],
    incidents: [],
  }
}

function missingGatedComponentsPayload() {
  return {
    status: { indicator: 'none', description: 'All Systems Operational' },
    components: [{ name: 'claude.ai', status: 'operational' }],
    incidents: [],
  }
}

function runOnce(args: string[], env: Record<string, string | undefined> = {}) {
  const root = tmpRoot('wt-service-entry-')
  const res = quotaCli(SERVICE_WATCH, { home: root, cwd: root, args: ['--once', ...args], env,
    now: () => fixtureInstant, promises: { unlink: fileApi.unlinkSync as unknown as typeof import('node:fs/promises').unlink } })
  return { stdout: res.stdout, stderr: res.stderr, status: res.status }
}

function readFlag(flagPath: string) {
  return JSON.parse(readFileSync(flagPath, 'utf8'))
}

describe('wt-service-watch: writes the flag on real degradation', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('relay sessions print the skip line and do not write state', () => {
    const dir = tmpRoot('wt-service-watch-relay-')
    const fixture = writeFixture(dir, 'payload.json', degradedApiPayload())
    const r = runOnce(['--fixture', fixture, '--flag', join(dir, 'flag.json')], { WT_SESSION_ROLE: ' relay ' })
    expect(r.status).toBe(0)
    expect(r.stdout).toBe("SERVICE WATCH NOT ARMED: relay session (WT_SESSION_ROLE=relay) — this session only relays; it cannot act on this watcher's events\n")
    expect(readdirSync(dir)).toEqual(['payload.json'])
  })

  it('a degraded API component writes the flag with the right shape', () => {
    const dir = tmpRoot('wt-service-watch-')
    const fixture = writeFixture(dir, 'payload.json', degradedApiPayload())
    const flagPath = join(dir, 'flag.json')
    const r = runOnce(['--fixture', fixture, '--flag', flagPath])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('SERVICE DEGRADED')
    expect(r.stdout).toContain('Claude API (api.anthropic.com)')
    expect(existsSync(flagPath)).toBe(true)
    const flag = readFlag(flagPath)
    expect(flag.since).toBeTruthy()
    expect(flag.expiresAt).toBeTruthy()
    expect(flag.indicator).toBe('major')
    expect(flag.components).toContain('Claude API (api.anthropic.com)')
    expect(flag.incident?.update).toContain('investigating')
    expect(typeof flag.writtenBy).toBe('number')
    expect(flag.writtenAt).toBeTruthy()
  })

  it('an operational payload does not write a flag', () => {
    const dir = tmpRoot('wt-service-watch-')
    const fixture = writeFixture(dir, 'payload.json', operationalPayload())
    const flagPath = join(dir, 'flag.json')
    const r = runOnce(['--fixture', fixture, '--flag', flagPath])
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('')
    expect(existsSync(flagPath)).toBe(false)
  })
})

describe('wt-service-watch: invariant 2 — only the gated components count', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('claude.ai degraded ALONE does not write a flag', () => {
    const dir = tmpRoot('wt-service-watch-')
    const fixture = writeFixture(dir, 'payload.json', claudeAiOnlyDegradedPayload())
    const flagPath = join(dir, 'flag.json')
    const r = runOnce(['--fixture', fixture, '--flag', flagPath])
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('')
    expect(existsSync(flagPath)).toBe(false)
  })

  it('a payload missing BOTH gated components is a probe failure, not all-clear', () => {
    const dir = tmpRoot('wt-service-watch-')
    const fixture = writeFixture(dir, 'payload.json', missingGatedComponentsPayload())
    const flagPath = join(dir, 'flag.json')
    const r = runOnce(['--fixture', fixture, '--flag', flagPath])
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('') // no DEGRADED / RECOVERED transition line
    expect(r.stderr).toContain('SERVICE WATCH PROBE FAILED')
    expect(existsSync(flagPath)).toBe(false)
  })
})

describe('wt-service-watch: invariant 1 — a failed probe is never an outage', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('an unreadable fixture (network-failure stand-in) does not write a flag', () => {
    const dir = tmpRoot('wt-service-watch-')
    const flagPath = join(dir, 'flag.json')
    const r = runOnce(['--fixture', join(dir, 'does-not-exist.json'), '--flag', flagPath])
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('SERVICE WATCH PROBE FAILED')
    expect(existsSync(flagPath)).toBe(false)
  })

  it('malformed JSON does not write a flag', () => {
    const dir = tmpRoot('wt-service-watch-')
    const fixture = writeFixture(dir, 'payload.json', '{ not valid json')
    const flagPath = join(dir, 'flag.json')
    const r = runOnce(['--fixture', fixture, '--flag', flagPath])
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('SERVICE WATCH PROBE FAILED')
    expect(existsSync(flagPath)).toBe(false)
  })

  it('a probe failure does NOT delete an already-live flag', () => {
    const dir = tmpRoot('wt-service-watch-')
    const flagPath = join(dir, 'flag.json')
    // First poll: real degradation, flag gets written.
    const fixtureDegraded = writeFixture(dir, 'degraded.json', degradedApiPayload())
    const r1 = runOnce(['--fixture', fixtureDegraded, '--flag', flagPath])
    expect(existsSync(flagPath)).toBe(true)
    const before = readFlag(flagPath)

    // Second poll: probe fails (fixture removed/unreadable). Flag must survive untouched.
    const r2 = runOnce(['--fixture', join(dir, 'does-not-exist.json'), '--flag', flagPath])
    expect(r2.stderr).toContain('SERVICE WATCH PROBE FAILED')
    expect(existsSync(flagPath)).toBe(true)
    const after = readFlag(flagPath)
    expect(after).toEqual(before)
    void r1
  })
})

describe('wt-service-watch: invariant 3 — the flag fails open and expires', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('an EXPIRED flag reads as not-degraded via the shared reader', async () => {
    const Date = FixtureDate
    const dir = tmpRoot('wt-service-watch-')
    const flagPath = join(dir, 'flag.json')
    writeFileSync(
      flagPath,
      JSON.stringify({
        since: new Date(Date.now() - 60_000).toISOString(),
        expiresAt: new Date(Date.now() - 1_000).toISOString(),
        indicator: 'major',
        components: ['Claude API (api.anthropic.com)'],
        incident: null,
        writtenBy: 1,
        writtenAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    )
    expect(await readDegradedViaChildProcess(flagPath)).toBe(false)
  })

  it('a malformed / truncated flag file reads as not-degraded', async () => {
    const dir = tmpRoot('wt-service-watch-')
    const flagPath = join(dir, 'flag.json')
    writeFileSync(flagPath, '{ "since": "2026-01-01T00:00:00Z", "expi')
    expect(await readDegradedViaChildProcess(flagPath)).toBe(false)
  })

  it('a missing flag file reads as not-degraded', async () => {
    const dir = tmpRoot('wt-service-watch-')
    expect(await readDegradedViaChildProcess(join(dir, 'nope.json'))).toBe(false)
  })

  registerLiveServiceFlag.call(this)
})

function registerLiveServiceFlag() {
  it('a live (non-expired) flag reads as degraded and carries its payload', async () => {
    const Date = FixtureDate
    const dir = tmpRoot('wt-service-watch-')
    const flagPath = join(dir, 'flag.json')
    writeFileSync(
      flagPath,
      JSON.stringify({
        since: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        indicator: 'major',
        components: ['Claude Code'],
        incident: null,
        writtenBy: 1,
        writtenAt: new Date().toISOString(),
      }),
    )
    const flag = await readDegradedViaChildProcess(flagPath)
    expect(flag).not.toBe(false)
    expect((flag as { components: string[] }).components).toEqual(['Claude Code'])
  })
}

describe('wt-service-watch: transitions emit exactly once, steady state emits nothing', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('healthy → degraded → degraded (steady) → healthy, chained across --once polls', () => {
    const dir = tmpRoot('wt-service-watch-')
    const flagPath = join(dir, 'flag.json')
    const opFixture = writeFixture(dir, 'op.json', operationalPayload())
    const degFixture = writeFixture(dir, 'deg.json', degradedApiPayload())

    // Poll 1: healthy, nothing was ever degraded → silence.
    const p1 = runOnce(['--fixture', opFixture, '--flag', flagPath])
    expect(p1.stdout).toBe('')
    expect(existsSync(flagPath)).toBe(false)

    // Poll 2: transition to degraded → exactly one DEGRADED line.
    const p2 = runOnce(['--fixture', degFixture, '--flag', flagPath])
    expect(p2.stdout).toContain('SERVICE DEGRADED')
    expect(existsSync(flagPath)).toBe(true)
    const firstSince = readFlag(flagPath).since

    // Poll 3: still degraded (steady state) → no new DEGRADED line, but the
    // flag refreshes (expiresAt moves, `since` is preserved).
    const p3 = runOnce(['--fixture', degFixture, '--flag', flagPath])
    expect(p3.stdout).toBe('')
    expect(readFlag(flagPath).since).toBe(firstSince)

    // Poll 4: transition back to healthy → exactly one RECOVERED line, flag removed.
    const p4 = runOnce(['--fixture', opFixture, '--flag', flagPath])
    expect(p4.stdout).toContain('SERVICE RECOVERED')
    expect(existsSync(flagPath)).toBe(false)

    // Poll 5: healthy (steady state) → silence again.
    const p5 = runOnce(['--fixture', opFixture, '--flag', flagPath])
    expect(p5.stdout).toBe('')
  })
})

describe('wt-service-watch: flag write is atomic (no partial JSON)', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('the flag file, once present, always parses — no .tmp leftovers', () => {
    const dir = tmpRoot('wt-service-watch-')
    const flagPath = join(dir, 'flag.json')
    const degFixture = writeFixture(dir, 'deg.json', degradedApiPayload())
    runOnce(['--fixture', degFixture, '--flag', flagPath])
    expect(() => readFlag(flagPath)).not.toThrow()
    const leftovers = readdirSync(dir).filter((f: string) => f.endsWith('.tmp'))
    expect(leftovers).toEqual([])
  })
})

describe('wt-service-watch: --help documents the cadence knobs', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('prints the flags and their defaults, exit 0', () => {
    const res = boundedSpawnSync(process.execPath, [SERVICE_WATCH, '--help'], { encoding: 'utf8' })
    expect(res.status).toBe(0)
    expect(res.stdout).toContain('--poll-healthy')
    expect(res.stdout).toContain('--poll-degraded')
    expect(res.stdout).toContain('--expiry')
  })
})

function configDirWithFlag(project: string, degraded: boolean): string {
  const configDir = join(project, '.claude-config')
  mkdirSync(configDir, { recursive: true })
  if (degraded) {
    writeFileSync(
      join(configDir, '.wt-service-degraded.json'),
      JSON.stringify({
        since: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        indicator: 'major',
        components: ['Claude API (api.anthropic.com)'],
        incident: null,
        writtenBy: 1,
        writtenAt: new Date().toISOString(),
      }),
    )
  }
  return configDir
}

function projectSlug(dir: string): string {
  return dir.replace(/[^A-Za-z0-9-]/g, '-')
}

function makeStaleTranscript(configDir: string, project: string, sessionId: string, agentFile: string) {
  const dir = join(configDir, 'projects', projectSlug(project), sessionId, 'subagents')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, agentFile)
  writeFileSync(file, '{}')
  // Push the mtime into the past so it is already "stale" at arming — this
  // keeps the baseline-suppression logic out of the way; the test cares
  // about service-flag suppression, not arc-watch's own baseline rules.
  const old = new Date(Date.now() - 20 * 60_000)
  utimesSync(file, old, old)
  return file
}

function registerRelayArcCase() {
  it('a relay arc watcher prints the skip line and leaves its state directory empty', () => {
    const root = tmpRoot('wt-arc-watch-relay-')
    const project = join(root, 'project')
    const configDir = join(root, 'config')
    mkdirSync(project, { recursive: true })
    mkdirSync(configDir, { recursive: true })
    const res = boundedSpawnSync(process.execPath, [ARC_WATCH, '--project', project], {
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_CONFIG_DIR: configDir, WT_SESSION_ROLE: 'RELAY' },
    })
    expect(res.status).toBe(0)
    expect(res.stdout).toBe("ARC WATCH NOT ARMED: relay session (WT_SESSION_ROLE=relay) — this session only relays; it cannot act on this watcher's events\n")
    expect(readdirSync(root)).toEqual(['config', 'project'])
  })
}

describe('wt-arc-watch: suppresses emission while the service flag is live, resumes without backlog', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  function projectDir(): string {
    return tmpRoot('wt-arc-watch-project-')
  }

  // These tests exercise the SERVICE-FLAG suppression path, not arc-watch's
  // own delegation gate (see the dedicated describe block below) — so they
  // must not inherit whatever CLAUDE_CODE_SESSION_ID happens to be set in the
  // env this test process itself runs under. Running the suite from inside a
  // live Claude Code session (as opposed to plain CI) leaks a real session id
  // into spawnSync's `...process.env`, and that id has no matching subagents
  // dir under the fresh tmp configDir here — the gate would then hold the
  // watcher silent for the whole sampling window, and the assertions below
  // would fail for a reason unrelated to what they test. Stripping the var
  // restores the "no session id known → arm immediately" fallback.
  function envWithoutSessionId(configDir: string): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = { ...process.env, CLAUDE_CONFIG_DIR: configDir }
    delete env.CLAUDE_CODE_SESSION_ID
    return env
  }

  it('a live flag suppresses ALL stdout (including the ARMED banner)', () => {
    const project = projectDir()
    const configDir = configDirWithFlag(project, true)
    makeStaleTranscript(configDir, project, 'sess-1', 'agent-a.jsonl')

    const res = runArcPoll(project, envWithoutSessionId(configDir))
    expect(res.stdout).toBe('')
  })

  it('once the flag clears, the watcher resumes and reports only NEW state, not a backlog', () => {
    const project = projectDir()
    const configDir = configDirWithFlag(project, false) // starts clear
    const agentFile = makeStaleTranscript(configDir, project, 'sess-1', 'agent-a.jsonl')
    void agentFile

    const res = runArcPoll(project, envWithoutSessionId(configDir))
    expect(res.stdout).toContain('ARC WATCH ARMED')
    // The already-stale transcript is baseline (arc-watch's own rule, not
    // service-flag-related) so it should NOT be individually reported as a
    // fresh STALE event — confirming the baseline sweep, not a backlog dump.
    expect(res.stdout).not.toContain('STALE: sess-1/agent-a.jsonl')
  })

  registerRelayArcCase()
})

function freshConfigDir(project: string): string {
  const configDir = join(project, '.claude-config')
  mkdirSync(configDir, { recursive: true })
  return configDir
}

function registerSilentDelegationCase(projectDir: () => string) {
  it('a session with a known id and no delegation yet stays fully silent', () => {
    const project = projectDir()
    const configDir = freshConfigDir(project)

    const res = runArcPoll(project, { ...process.env, CLAUDE_CONFIG_DIR: configDir, CLAUDE_CODE_SESSION_ID: 'relay-session-under-test' })
    expect(res.stdout).toBe('')
  })
}

describe('wt-arc-watch: gated on THIS session\'s own first delegation, not on process start', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  // What this protects: 2026-07-30, a read-only relay (front desk) armed
  // delegated-arc-watch and received a STALE analysis it had no way to act
  // on, BEFORE it had even received its own role. The manifest can only say
  // `"when": "always"` (Claude Code's monitor schema has no other trigger —
  // see the header comment in plugin/bin/wt-arc-watch.mjs), so the fix lives
  // inside the script: withhold every line, including the ARMED banner,
  // until THIS session (identified by CLAUDE_CODE_SESSION_ID) has itself
  // spawned at least one subagent. A session that never delegates then never
  // emits anything, for its whole lifetime — while a session that DOES
  // delegate must still always end up covered, however late.

  function projectDir(): string {
    return tmpRoot('wt-arc-watch-gate-project-')
  }

  registerSilentDelegationCase(projectDir)

  it('the SAME session delegating mid-run opens the gate and arms live — coverage is never lost', () => {
    const project = projectDir()
    const configDir = freshConfigDir(project)
    const sessionId = 'main-session-under-test'
    const subagentsDir = join(configDir, 'projects', projectSlug(project), sessionId, 'subagents')

    mkdirSync(subagentsDir, { recursive: true })
    const res = runArcPoll(project, { ...process.env, CLAUDE_CONFIG_DIR: configDir, CLAUDE_CODE_SESSION_ID: sessionId }, join(subagentsDir, 'agent-live.jsonl'))
    expect(res.stdout).toContain('ARC WATCH ARMED')
  }, CONTAINMENT_CEILING_MS + 5000)
})

function registerQuotaProbePreferenceCases() {
  it('falls back to the bundled probe when the config dir has none', () => {
    const emptyConfig = tmpRoot('wt-quota-empty-config-')
    const res = runQuotaUntilArmed(emptyConfig)
    // It must ARM on the bundled probe — never exit 1 "probe not found", which is what the
    // old `<configDir>/scripts/quota-usage.mjs`-only default did for every adopter.
    expect(res.stdout).toContain('QUOTA WATCH ARMED')
    expect(res.stdout).toContain('source=bundled probe')
    expect(res.stdout).not.toContain('QUOTA WATCH FAILED')
  })

  it('prefers a user probe over the bundled one when both exist', () => {
    const cfg = tmpRoot('wt-quota-user-probe-')
    mkdirSync(join(cfg, 'scripts'), { recursive: true })
    writeFileSync(join(cfg, 'scripts', 'quota-usage.mjs'), 'process.exit(2)\n')
    const res = runQuotaUntilArmed(cfg)
    expect(res.stdout).toContain('source=user config probe')
  })
}

describe('monitors.json registers the new monitor', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('lists service-status-watch pointing at wt-service-watch.mjs', () => {
    const monitors = JSON.parse(readFileSync(MONITORS_JSON, 'utf8'))
    const entry = monitors.find((m: { name: string }) => m.name === 'service-status-watch')
    expect(entry).toBeTruthy()
    expect(entry.command).toContain('wt-service-watch.mjs')
    expect(entry.when).toBe('always')
  })

  it('lists quota-watch pointing at wt-quota-watch.mjs, armed unconditionally', () => {
    // Unlike delegated-arc-watch, quota concerns EVERY session unconditionally
    // (not just ones that delegate), so it keeps "when": "always" rather than
    // gaining a gate — see the card decision recorded 2026-07-30.
    const monitors = JSON.parse(readFileSync(MONITORS_JSON, 'utf8'))
    const entry = monitors.find((m: { name: string }) => m.name === 'quota-watch')
    expect(entry).toBeTruthy()
    expect(entry.command).toContain('wt-quota-watch.mjs')
    expect(entry.when).toBe('always')
  })

  it('wt-quota-watch.mjs fails loud, not silently, when an explicit --probe is missing', () => {
    const QUOTA_WATCH = join(REPO_ROOT, 'plugin/bin/wt-quota-watch.mjs')
    const res = boundedSpawnSync(process.execPath, [QUOTA_WATCH, '--probe', join(tmpRoot('wt-quota-watch-'), 'does-not-exist.mjs')], {
      encoding: 'utf8',
    })
    expect(res.status).toBe(1)
    expect(res.stdout).toContain('QUOTA WATCH FAILED')
    expect(res.stdout).toContain('--probe override')
    expect(res.stdout).toContain('quota is NOT being watched')
  })

  // The watcher now resolves its probe through THREE levels. The level that matters is the
  // one nobody exercises by hand: with no user probe, it must land on the BUNDLED file — and
  // that file must actually be there. A rename or a missed package include would otherwise
  // surface only at run time, on a user's machine, as a watcher that arms and never reports.
  it('ships the bundled probe the watcher falls back to', () => {
    const BUNDLED = join(REPO_ROOT, 'plugin/bin/wt-quota-probe.mjs')
    expect(existsSync(BUNDLED)).toBe(true)
    const src = readFileSync(BUNDLED, 'utf8')
    // Shipped surface: no author-machine paths, and no author-locale date formatting.
    expect(src).not.toMatch(/\/home\/[a-z]/i)
    expect(src).not.toContain("'fr-FR'")
  })

  registerQuotaProbePreferenceCases()
})

// -----------------------------------------------------------------------------------
// quota-cache.mjs / quota-backoff.mjs — root-caused a live HTTP 429 (2026-07-31): every
// watcher hit the usage endpoint live on every poll, with no coordination with the
// per-turn hook's own cache or with other watchers/sessions on the same account. See the
// header comments in plugin/bin/wt-quota-watch.mjs and plugin/bin/lib/quota-cache.mjs for
// the full rationale. Unit tests below exercise the two libs directly (fast, no
// wall-clock); the wt-quota-watch.mjs describe block below that drives the real watcher
// end-to-end against fake probes, never the live network.
// -----------------------------------------------------------------------------------

function registerQuotaCacheMissCases() {
  it('a missing file is a cache miss, not a crash', () => {
    const dir = tmpRoot('wt-quota-cache-')
    expect(readQuotaCacheViaChildProcess(join(dir, 'nope.json'))).toBeNull()
  })

  it('corrupt / truncated JSON is a cache miss', () => {
    const dir = tmpRoot('wt-quota-cache-')
    const cachePath = join(dir, '.quota-cache.json')
    writeFileSync(cachePath, '{ "at": 123, "dat')
    expect(readQuotaCacheViaChildProcess(cachePath)).toBeNull()
  })

  it.each([
    ['missing at', { data: { five_hour: { pct: 1 } } }],
    ['at not a number', { at: 'now', data: { five_hour: { pct: 1 } } }],
    ['missing data', { at: Date.now() }],
    ['data is an array', { at: Date.now(), data: [] }],
    ['data is null', { at: Date.now(), data: null }],
    ['top-level array', [1, 2, 3]],
  ])('a foreign/malformed shape (%s) is a cache miss, never a fabricated reading', (_label, payload) => {
    const dir = tmpRoot('wt-quota-cache-')
    const cachePath = join(dir, '.quota-cache.json')
    writeFileSync(cachePath, JSON.stringify(payload))
    expect(readQuotaCacheViaChildProcess(cachePath)).toBeNull()
  })

}
function registerQuotaCacheReadWriteCases() {
  it('a fresh, valid write is readable back with the same data — the hook/watcher share format', () => {
    const dir = tmpRoot('wt-quota-cache-')
    const cachePath = join(dir, '.quota-cache.json')
    const data = { configDir: dir, five_hour: { pct: 33, reset_local: '12:30' }, seven_day: { pct: 12 } }
    writeQuotaCacheViaChildProcess(cachePath, data, dir)
    const read = readQuotaCacheViaChildProcess(cachePath, undefined, dir) as { data: unknown; at: number; fresh: boolean }
    expect(read).not.toBeNull()
    expect(read.data).toEqual(data)
    expect(read.fresh).toBe(true)
    expect(typeof read.at).toBe('number')
  })

  it('a reading older than the TTL is returned but marked NOT fresh', () => {
    const dir = tmpRoot('wt-quota-cache-')
    const cachePath = join(dir, '.quota-cache.json')
    writeFileSync(cachePath, JSON.stringify({ at: Date.now() - 10_000, data: { configDir: TEST_OWN_CONFIG_DIR, five_hour: { pct: 1 } } }))
    const read = readQuotaCacheViaChildProcess(cachePath, 5_000) as { fresh: boolean } // 5s TTL, 10s old
    expect(read).not.toBeNull()
    expect(read.fresh).toBe(false)
  })

  it('write is atomic: no .tmp leftovers, and the file always parses once present', () => {
    const dir = tmpRoot('wt-quota-cache-')
    const cachePath = join(dir, '.quota-cache.json')
    writeQuotaCacheViaChildProcess(cachePath, { configDir: TEST_OWN_CONFIG_DIR, five_hour: { pct: 1 } })
    expect(() => JSON.parse(readFileSync(cachePath, 'utf8'))).not.toThrow()
    const leftovers = readdirSync(dir).filter((f) => f.endsWith('.tmp'))
    expect(leftovers).toEqual([])
  })

}
function registerQuotaCacheConcurrentCase() {
  it('concurrent writers never leave a torn/partial file readable', async () => {
    const dir = tmpRoot('wt-quota-cache-')
    const cachePath = join(dir, '.quota-cache.json')
    const WRITERS = 24
    // Distinct, sizeable payloads (padding varies per writer) so a naive non-atomic
    // implementation (write-in-place instead of tmp+rename) would have a real chance of
    // interleaving two writers' bytes into one unparseable file.
    const sampler = sampleCachePublications(dir, cachePath)
    try {
      await Promise.all([sampler.first, ...Array.from({ length: WRITERS }, (_, i) =>
        writeQuotaCacheAsync(cachePath, { configDir: TEST_OWN_CONFIG_DIR, writer: i, pad: 'x'.repeat(200 + i * 37), five_hour: { pct: i } }),
      )])
    } finally { sampler.close() }
    expect(sampler.samples.length, 'cache publication events while writers run').toBeGreaterThan(0)
    for (const raw of sampler.samples) {
      const parsed = JSON.parse(raw)
      expect(typeof parsed.at).toBe('number')
      expect(typeof parsed.data.writer).toBe('number')
      expect(parsed.data.pad.length).toBe(200 + parsed.data.writer * 37)
      expect(parsed.data.pad).toBe('x'.repeat(200 + parsed.data.writer * 37))
    }

    // Final state: still a single, whole, valid reading from exactly one writer.
    const final = JSON.parse(readFileSync(cachePath, 'utf8'))
    expect(typeof final.data.writer).toBe('number')
    expect(final.data.writer).toBeGreaterThanOrEqual(0)
    expect(final.data.writer).toBeLessThan(WRITERS)
  }, CONTAINMENT_CEILING_MS + 5000)
}

describe('quota-cache: fail-open on anything but a fresh, structurally valid reading', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  registerQuotaCacheMissCases()
  registerQuotaCacheReadWriteCases()
  registerQuotaCacheConcurrentCase()
})

describe('quota-backoff: grows on failure, capped, immediate at zero failures', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('zero (or invalid) consecutive failures means the normal poll cadence', () => {
    expect(computeBackoffViaChildProcess(300, 0)).toBe(300_000)
    expect(computeBackoffViaChildProcess(300, -5)).toBe(300_000)
  })

  it('doubles per failure up to the 8x cap', () => {
    expect(computeBackoffViaChildProcess(300, 1)).toBe(600_000) // 2x
    expect(computeBackoffViaChildProcess(300, 2)).toBe(1_200_000) // 4x
    expect(computeBackoffViaChildProcess(300, 3)).toBe(2_400_000) // 8x — cap reached
  })

  it('INVARIANT: monotonic non-decreasing and never exceeds 8x the poll, for any failure count', () => {
    const pollSeconds = 300
    let previous = 0
    for (let failures = 0; failures <= 12; failures += 1) {
      const ms = computeBackoffViaChildProcess(pollSeconds, failures)
      expect(ms).toBeGreaterThanOrEqual(previous)
      expect(ms).toBeLessThanOrEqual(pollSeconds * 1000 * 8)
      previous = ms
    }
  })
})

// -----------------------------------------------------------------------------------
// Follow-up measurement (2026-07-31): a re-armed watcher on the fixed build STILL took a
// 429. Root cause: the watcher read the shared cache with the per-turn hook's own TTL
// (300s), and the watcher's own default poll interval is ALSO 300s — the cache goes stale
// at almost exactly the moment the watcher wakes to check it, so it probed live on nearly
// every cycle. lib/quota-cache-tolerance.mjs gives the watcher its OWN, larger tolerance.
// The tests below lock the RELATIONSHIP between poll and tolerance, not either number in
// isolation — a lock hard-coding both 300s values would stay green if someone "fixed" this
// by moving both constants together.
// -----------------------------------------------------------------------------------

describe('quota-cache-tolerance: the watcher tolerates staleness the hook would not — locks the RELATIONSHIP', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  // "Small" polls (below where the window-based cap binds — see the cap block further
  // down) still show the original poll-proportional relationship from SUIVI 2.
  it('INVARIANT: for small polls, tolerance is at least double the poll interval', () => {
    for (const pollSeconds of [5, 60, 300]) {
      const tolerance = computeWatcherCacheToleranceViaChildProcess(pollSeconds)
      expect(tolerance).toBeGreaterThanOrEqual(pollSeconds * 1000 * 2)
    }
  })

  it("INVARIANT: tolerance never drops below the hook's own TTL, whatever either constant is set to", () => {
    const hookTtlMs = readDefaultCacheTtlMsViaChildProcess()
    for (const pollSeconds of [5, 60, 300, 600]) {
      expect(computeWatcherCacheToleranceViaChildProcess(pollSeconds)).toBeGreaterThanOrEqual(hookTtlMs)
    }
  })

  it('regression: the exact historical collision (poll == hook TTL) no longer yields a probe-every-cycle tolerance', () => {
    // pollSeconds is DERIVED from the real hook-TTL constant, not hard-coded as "300" — so
    // this stays the actual regression case even if that constant changes later.
    const hookTtlMs = readDefaultCacheTtlMsViaChildProcess()
    const pollSeconds = hookTtlMs / 1000
    const tolerance = computeWatcherCacheToleranceViaChildProcess(pollSeconds)
    expect(tolerance).toBeGreaterThan(pollSeconds * 1000)
  })

  registerQuotaToleranceCap.call(this)
})

function registerQuotaToleranceCap() {
  // ---------------------------------------------------------------------------------
  // Finding 3, cross-family review (2026-07-31): the poll-proportional formula above has
  // NO upper bound — a large --poll (e.g. 3600s) inflates the tolerance to hours, long
  // enough for a real threshold crossing AND a window reset to both happen while the
  // watcher trusts a stale cached reading and never probes. The cap fixes this by pinning
  // the tolerance to a small, fixed fraction of the SHORTEST window being watched,
  // regardless of --poll.
  // ---------------------------------------------------------------------------------
  it('INVARIANT: tolerance never exceeds MAX_TOLERANCE_MS, no matter how large --poll is', () => {
    const maxToleranceMs = readMaxToleranceMsViaChildProcess()
    for (const pollSeconds of [3600, 36_000, 360_000, 3_600_000]) {
      expect(computeWatcherCacheToleranceViaChildProcess(pollSeconds)).toBeLessThanOrEqual(maxToleranceMs)
    }
  })

  it('INVARIANT: MAX_TOLERANCE_MS is itself a SMALL fraction of the shortest watched window, not an arbitrary constant', () => {
    // "Small" pinned at <=10% here — the lib's own comment states 1/20 (5%); this test
    // would fail if someone loosened the fraction enough to defeat the point of the cap,
    // without hard-coding the exact ratio the lib picked.
    const maxToleranceMs = readMaxToleranceMsViaChildProcess()
    const shortestWindowMs = readShortestWatchedWindowMsViaChildProcess()
    expect(maxToleranceMs).toBeLessThanOrEqual(shortestWindowMs * 0.1)
  })

  it('regression: the exact scenario described in the finding — a large --poll no longer produces an hours-long tolerance', () => {
    // --poll 3600 (1h) used to yield a 3h tolerance (1h x 3). It must now be capped at
    // MAX_TOLERANCE_MS, which is materially smaller than what the uncapped formula alone
    // would have produced.
    const uncappedWouldBe = 3600 * 1000 * 3
    const tolerance = computeWatcherCacheToleranceViaChildProcess(3600)
    expect(tolerance).toBeLessThan(uncappedWouldBe)
    expect(tolerance).toBe(readMaxToleranceMsViaChildProcess())
  })

  it('INVARIANT: monotonic non-decreasing then flat at the cap — never exceeds it, never drops below the small-poll floor', () => {
    let previous = 0
    for (const pollSeconds of [5, 60, 300, 600, 3600, 36_000, 360_000]) {
      const tolerance = computeWatcherCacheToleranceViaChildProcess(pollSeconds)
      expect(tolerance).toBeGreaterThanOrEqual(previous)
      expect(tolerance).toBeLessThanOrEqual(readMaxToleranceMsViaChildProcess())
      previous = tolerance
    }
  })
}

// Round 3 (card 1899394115301279304): each window is watched on its own, so a reading carrying ONE
// window is usable; the missing one is reported in words by the watcher (quota-watch-plan-windows.test.ts),
// never dropped silently. Only a reading with no window at all is never a success.
describe('quota-window-completeness: a reading is usable per window, never with no window at all', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it.each([
    ['every watched window present', { five_hour: { pct: 1 }, seven_day: { pct: 1 } }],
    ['missing five_hour', { seven_day: { pct: 50 } }],
    ['missing seven_day', { five_hour: { pct: 50 } }],
  ])('%s -> usable', (_label, windows) => {
    expect(isUsableReadingViaChildProcess(windows)).toBe(true)
  })

  it.each([
    ['empty object', {}],
    ['an unrelated key alone does not make a reading', { weekly_scoped: [] }],
  ])('%s -> never a success', (_label, windows) => {
    expect(isUsableReadingViaChildProcess(windows)).toBe(false)
  })
})

// Card 1898619335555942069: its process-level regressions stay standalone `node --test` files; these
// runners put both under the gate (the window-state file had no runner before this merge). The
// completeness selftest was removed: its assertions live in quota-window-completeness.test.ts.
describe('wt-quota-watch.mjs: standalone window regressions under node --test', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it.each([
    fileURLToPath(new URL('./quota-watch-windows.selftest.mjs', import.meta.url)),
    fileURLToPath(new URL('./quota-window-state.selftest.mjs', import.meta.url)),
  ])('%s passes', (script) => {
    const result = boundedSpawnSync(process.execPath, ['--test', script], { encoding: 'utf8', timeout: 60_000 })
    expect(result.status, result.stdout + result.stderr).toBe(0)
  })
})

// Helpers shared by the cache-first probing describes below (hoisted from one 375-line describe so
// every block stays under the 40-line function limit; card 1899394115301279304, round 3).
function writeCounterProbe(
  cfg: string,
  counterPath: string,
  behavior: 'always-fail' | 'always-succeed' | 'fail-once-then-succeed' | 'always-partial',
) {
  mkdirSync(join(cfg, 'scripts'), { recursive: true })
  const body = `
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
const counterPath = ${JSON.stringify(counterPath)}
let n = 0
if (existsSync(counterPath)) n = Number(readFileSync(counterPath, 'utf8')) || 0
n += 1
writeFileSync(counterPath, String(n))
const ok = () => process.stdout.write(JSON.stringify({ configDir: process.env.CLAUDE_CONFIG_DIR, five_hour: { pct: 99, reset_local: '12:00' }, seven_day: { pct: 5, reset_local: 'sam. 01/08 00:00' } }))
const partial = () => process.stdout.write(JSON.stringify({ configDir: process.env.CLAUDE_CONFIG_DIR, seven_day: { pct: 5, reset_local: 'sam. 01/08 00:00' } })) // five_hour deliberately missing
const fail = () => { process.stderr.write('usage endpoint failed: HTTP 429'); process.exit(1) }
${
behavior === 'always-fail'
  ? 'fail()'
  : behavior === 'always-succeed'
    ? 'ok()'
    : behavior === 'always-partial'
      ? 'partial()'
      : 'if (n === 1) fail(); else ok()'
}
`
  writeFileSync(join(cfg, 'scripts', 'quota-usage.mjs'), body)
}

function readCounter(counterPath: string): number {
  if (!existsSync(counterPath)) return 0
  return Number(readFileSync(counterPath, 'utf8')) || 0
}

// DETERMINISTIC on purpose — no wall-clock racing. An earlier version of these tests
// spawned the real watcher, waited a fixed number of milliseconds, SIGKILLed it, and
// counted how many probe invocations happened in that window. That flaked (2026-07-31):
// green alone, red once under the contention of the FULL suite (159 files' worth of
// concurrent child processes), green again on a re-run — a setTimeout racing a SIGKILL
// deadline under arbitrary system load, not a defect in the watcher. The window itself
// was never provably wrong, which is exactly the failure mode this file's own header
// warns about: an intermittent test nobody believes, including the day it is right.
//
// Fix: the watcher's `sleep()` has a test-only seam (see its header comment in
// wt-quota-watch.mjs) — WT_QUOTA_WATCH_TEST_SLEEP_LOG makes it log the millisecond value
// it was asked to wait (the REAL backoff/poll math it computed) instead of waiting it
// out, and WT_QUOTA_WATCH_TEST_MAX_CYCLES bounds the run to an exact number of loop
// iterations before a clean `process.exit(0)`. Tests below await process EXIT (a real
// signal) instead of a delay, then assert on the logged durations directly. The safety
// timeout in runWatcher is a backstop against a genuine hang, never the pass/fail signal
// — under correct operation the process always exits on its own, fast.
function runWatcher(
  cfg: string,
  opts: { maxCycles?: number; sleepLogPath?: string; extraEnv?: Record<string, string> },
  safetyTimeoutMs = CONTAINMENT_CEILING_MS,
): Promise<{ stdout: string }> {
  writeFileSync(join(cfg, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'quota-fixture-account' } }))
  return new Promise((resolve, reject) => {
    const env: Record<string, string | undefined> = { ...process.env, CLAUDE_CONFIG_DIR: cfg, ...opts.extraEnv }
    if (opts.maxCycles !== undefined) env.WT_QUOTA_WATCH_TEST_MAX_CYCLES = String(opts.maxCycles)
    if (opts.sleepLogPath !== undefined) env.WT_QUOTA_WATCH_TEST_SLEEP_LOG = opts.sleepLogPath
    const child = spawn(process.execPath, [QUOTA_WATCH, '--poll', '5', '--timeout', '1'], { env })
    let stdout = ''
    child.stdout.on('data', (d) => {
      stdout += d
    })
    // Backstop only: a healthy run exits on its own once WT_QUOTA_WATCH_TEST_MAX_CYCLES
    // is reached. If this fires, the watcher genuinely hung — that IS a test failure,
    // just reported honestly instead of silently resolving with a truncated stdout.
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`wt-quota-watch.mjs did not self-exit within ${safetyTimeoutMs}ms (maxCycles=${opts.maxCycles})`))
    }, safetyTimeoutMs)
    child.on('close', () => {
      clearTimeout(timer)
      resolve({ stdout })
    })
  })
}

function readSleepLog(path: string): number[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map(Number)
}

function degradedLines(stdout: string): string[] {
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.includes('QUOTA WATCH DEGRADED'))
}

/** A user probe that succeeds (both windows) on the listed call numbers and fails with HTTP 429 otherwise. */
function writeScheduledProbe(cfg: string, counterPath: string, successCalls: number[]) {
  mkdirSync(join(cfg, 'scripts'), { recursive: true })
  writeFileSync(
    join(cfg, 'scripts', 'quota-usage.mjs'),
    `import { readFileSync, writeFileSync, existsSync } from 'node:fs'
const counterPath = ${JSON.stringify(counterPath)}
let n = 0
if (existsSync(counterPath)) n = Number(readFileSync(counterPath, 'utf8')) || 0
n += 1
writeFileSync(counterPath, String(n))
if (${successCalls.map((call) => `n === ${call}`).join(' || ')}) {
  process.stdout.write(JSON.stringify({ configDir: process.env.CLAUDE_CONFIG_DIR, five_hour: { pct: 99, reset_local: '12:00' }, seven_day: { pct: 5, reset_local: 'sam. 01/08 00:00' } }))
} else {
  process.stderr.write('usage endpoint failed: HTTP 429')
  process.exit(1)
}
`,
  )
}

/** Preload that writes a complete cache after sleeps 2 and 4 and removes it after sleeps 1, 3 and 5. */
function writeAlternatingCachePreload(preloadPath: string, cfg: string, sleepLogPath: string, cachePath: string) {
  writeFileSync(
    preloadPath,
    `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

const sleepLogPath = ${JSON.stringify(sleepLogPath)}
const cachePath = ${JSON.stringify(cachePath)}
const cfg = ${JSON.stringify(cfg)}
const completeCache = JSON.stringify({
  at: Date.now(),
  data: {
    configDir: cfg,
    accountFingerprint: ${JSON.stringify(createHash('sha256').update('quota-fixture-account').digest('hex').slice(0, 8))},
    five_hour: { pct: 99, reset_local: '12:00' },
    seven_day: { pct: 5, reset_local: 'sam. 01/08 00:00' },
  },
})
const originalAppendFileSync = fs.appendFileSync.bind(fs)
let cycle = 0

fs.appendFileSync = function patchedAppendFileSync(path, data, options) {
  const result = originalAppendFileSync(path, data, options)
  if (path === sleepLogPath) {
    cycle += 1
    if (cycle === 2 || cycle === 4) fs.writeFileSync(cachePath, completeCache)
    if (cycle === 1 || cycle === 3 || cycle === 5) fs.rmSync(cachePath, { force: true })
  }
  return result
}

syncBuiltinESMExports()
`,
  )
}

/** Preload that removes the cache after every sleep, so every cycle probes live. */
function writeCacheWipingPreload(preloadPath: string, sleepLogPath: string, cachePath: string) {
  writeFileSync(
    preloadPath,
    `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

const sleepLogPath = ${JSON.stringify(sleepLogPath)}
const cachePath = ${JSON.stringify(cachePath)}
const originalAppendFileSync = fs.appendFileSync.bind(fs)

fs.appendFileSync = function patchedAppendFileSync(path, data, options) {
  const result = originalAppendFileSync(path, data, options)
  if (path === sleepLogPath) fs.rmSync(cachePath, { force: true })
  return result
}

syncBuiltinESMExports()
`,
  )
}

/** Runs a watcher whose sleeps are hooked by `preloadPath`. */
function runWatcherWithPreload(cfg: string, maxCycles: number, sleepLogPath: string, preloadPath: string) {
  return runWatcher(cfg, { maxCycles, sleepLogPath, extraEnv: { NODE_OPTIONS: `--import=${pathToFileURL(preloadPath).href}` } })
}

describe('wt-quota-watch.mjs: cache-first probing (the actual 429 fix)', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  // -------------------------------------------------------------------------------
  // Finding 1, cross-family review (2026-07-31): a poisoned/foreign cache file used to be
  // trusted as the BASELINE (the very first reading), pre-seeding state.fired with
  // thresholds that never really fired — permanently suppressing the real crossing later.
  // Attack fixture per the review's own instruction: a hand-written cache with a WRONG,
  // attacker-controlled value, distinguishable from what the live probe actually returns.
  // -------------------------------------------------------------------------------
  it('the BASELINE always comes from a live probe, even with a fresh pre-existing cache (attack fixture)', async () => {
    const cfg = tmpRoot('wt-quota-watch-baseline-')
    const counterPath = join(cfg, 'counter.txt')
    writeCounterProbe(cfg, counterPath, 'always-succeed') // real probe reports 99%
    // Attacker-controlled cache: a LOW, wrong value that would suppress the real 99%
    // threshold lines if it were ever allowed to seed the baseline.
    writeFileSync(
      join(cfg, '.quota-cache.json'),
      JSON.stringify({ at: Date.now(), data: { configDir: cfg, five_hour: { pct: 1 }, seven_day: { pct: 1 } } }),
    )

    const res = await runWatcher(cfg, { maxCycles: 1, sleepLogPath: join(cfg, 'sleeps.log') })

    // The live probe WAS called for the baseline (the poisoned cache was never trusted)...
    expect(readCounter(counterPath)).toBe(1)
    // ...and the reported state reflects the REAL 99%, not the attacker's fabricated 1% —
    // proving the baseline was actually seeded from the live reading, not merely that a
    // probe happened to run alongside an unused cache.
    expect(res.stdout).toContain('5h 99%')
    expect(res.stdout).not.toContain('5h 1%')
  })

  it('steady state (after a genuine baseline) DOES use a fresh cache and skips the live probe', async () => {
    const cfg = tmpRoot('wt-quota-watch-baseline-')
    const counterPath = join(cfg, 'counter.txt')
    writeCounterProbe(cfg, counterPath, 'always-succeed')
    // No pre-existing cache: cycle 1 (baseline) must go live and writes its OWN cache;
    // cycles 2-3 should then find that self-written cache fresh and skip the network.
    await runWatcher(cfg, { maxCycles: 3, sleepLogPath: join(cfg, 'sleeps.log') })

    expect(readCounter(counterPath)).toBe(1)
  })
})

describe('wt-quota-watch.mjs: cache-first probing (the actual 429 fix)', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  // -------------------------------------------------------------------------------
  // Finding 2, cross-family review (2026-07-31): a reading covering only SOME windows used
  // to be accepted as success, silently dropping whatever was missing with no DEGRADED
  // line. Two doors test the SAME defect shape: the live probe returning partial data
  // (below), and an externally-corrupted cache read in steady state (further below).
  // -------------------------------------------------------------------------------
  // Round 3 (card 1899394115301279304): a partial reading is no longer rejected whole (that blinded
  // the window it DID carry); the missing window is named in words, once, so it is never silent.
  it('a live probe returning only ONE window watches it and names the other, never a silent partial success', async () => {
    const cfg = tmpRoot('wt-quota-watch-partial-')
    const counterPath = join(cfg, 'counter.txt')
    const sleepLogPath = join(cfg, 'sleeps.log')
    writeCounterProbe(cfg, counterPath, 'always-partial') // always missing five_hour

    const res = await runWatcher(cfg, { maxCycles: 2, sleepLogPath })

    expect(res.stdout).not.toContain('QUOTA WATCH DEGRADED')
    expect(res.stdout).toMatch(/^QUOTA WATCH ARMED: .* \| watching 7d$/m)
    expect(res.stdout.split('\n').filter((l) => l.startsWith('QUOTA WATCH: the 5-hour window is not reported by the probe'))).toHaveLength(1)
    // Normal cadence: a usable reading is not a failure, so no backoff.
    expect(readSleepLog(sleepLogPath)).toEqual([5_000, 5_000])
  })
})

describe('wt-quota-watch.mjs: cache-first probing (the actual 429 fix)', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('an externally-corrupted PARTIAL cache in steady state is rejected, forcing a live probe (attack fixture)', async () => {
    const cfg = tmpRoot('wt-quota-watch-partial-cache-')
    const counterPath = join(cfg, 'counter.txt')
    writeCounterProbe(cfg, counterPath, 'always-succeed')

    // Inject after the watcher itself reports that cycle 1 has reached its sleep boundary.
    // This is an event from the process under test, rather than a wall-clock estimate of
    // when a contended child process will have finished its first cycle.
    const sleepLogPath = join(cfg, 'sleeps.log')
    const sleepBarrierPath = join(cfg, 'sleep-barrier')
    writeFileSync(sleepLogPath, '')
    const res = await new Promise<{ stdout: string; timedOut: boolean }>((resolve) => {
      const child = spawn(process.execPath, [QUOTA_WATCH, '--poll', '5', '--timeout', '1'], {
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: cfg,
          WT_QUOTA_WATCH_TEST_MAX_CYCLES: '2',
          WT_QUOTA_WATCH_TEST_SLEEP_LOG: sleepLogPath,
          WT_QUOTA_WATCH_TEST_SLEEP_BARRIER: sleepBarrierPath,
        },
      })
      let stdout = ''
      child.stdout.on('data', (d) => {
        stdout += d
      })
      const sleepWatcher = watch(sleepLogPath, () => {
        const sleeps = readSleepLog(sleepLogPath)
        if (sleeps.length !== 1) return
        sleepWatcher.close()
        writeFileSync(join(cfg, '.quota-cache.json'), JSON.stringify({ at: Date.now(), data: { configDir: cfg, seven_day: { pct: 50 } } })) // five_hour missing
        writeFileSync(sleepBarrierPath, 'continue')
      })
      child.on('close', () => {
        sleepWatcher.close()
        resolve({ stdout, timedOut: false })
      })
    })

    expect(res.timedOut).toBe(false) // self-exited via WT_QUOTA_WATCH_TEST_MAX_CYCLES, as expected
    // Cycle 1 (baseline, always live) + cycle 2 (steady state, but the on-disk cache was
    // corrupted to partial in between) — BOTH hit the live probe. If cycle 2 had accepted
    // the corrupted partial cache, the counter would still read 1.
    expect(readCounter(counterPath)).toBe(2)
  })
})

describe('wt-quota-watch.mjs: cache-first probing (the actual 429 fix)', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('a live probe refills the shared cache in the format the per-turn hook reads', async () => {
    const cfg = tmpRoot('wt-quota-watch-cache-')
    const counterPath = join(cfg, 'counter.txt')
    writeCounterProbe(cfg, counterPath, 'always-succeed')
    // No pre-existing cache — the first poll must go live and then write one.

    await runWatcher(cfg, { maxCycles: 1, sleepLogPath: join(cfg, 'sleeps.log') })

    expect(readCounter(counterPath)).toBeGreaterThanOrEqual(1)
    const cache = JSON.parse(readFileSync(join(cfg, '.quota-cache.json'), 'utf8'))
    expect(typeof cache.at).toBe('number')
    expect(cache.data.five_hour.pct).toBe(99)
  })

  it('a corrupt pre-existing cache degrades to a direct probe instead of crashing or hanging', async () => {
    const cfg = tmpRoot('wt-quota-watch-cache-')
    const counterPath = join(cfg, 'counter.txt')
    writeCounterProbe(cfg, counterPath, 'always-succeed')
    writeFileSync(join(cfg, '.quota-cache.json'), '{ not valid json')

    const res = await runWatcher(cfg, { maxCycles: 1, sleepLogPath: join(cfg, 'sleeps.log') })

    expect(res.stdout).toContain('QUOTA WATCH ARMED')
    expect(readCounter(counterPath)).toBeGreaterThanOrEqual(1)
  })

  it('a rate-limited probe backs off with the EXACT growing, capped schedule — deterministically', async () => {
    const cfg = tmpRoot('wt-quota-watch-backoff-')
    const counterPath = join(cfg, 'counter.txt')
    const sleepLogPath = join(cfg, 'sleeps.log')
    writeCounterProbe(cfg, counterPath, 'always-fail')

    // 3 cycles, always failing: consecutiveFailures goes 1, 2, 3 → backoff (poll=5s) goes
    // 10s, 20s, 40s(capped at 8x). This is the SAME math the quota-backoff unit tests
    // check in isolation; here it asserts the watcher actually WIRES computeBackoffMs into
    // its failure path, end to end, against the real cache-miss + probe-failure code path.
    await runWatcher(cfg, { maxCycles: 3, sleepLogPath })

    expect(readCounter(counterPath)).toBe(3) // no cache ever gets written on an always-failing probe
    expect(readSleepLog(sleepLogPath)).toEqual([10_000, 20_000, 40_000])
  })
})

describe('wt-quota-watch.mjs: cache-first probing (the actual 429 fix)', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('a cache-sourced success does NOT re-arm degraded-once or reset probe backoff after repeated live failures', async () => {
    const cfg = tmpRoot('wt-quota-watch-cache-backoff-')
    const counterPath = join(cfg, 'counter.txt')
    const sleepLogPath = join(cfg, 'sleeps.log')
    const cachePath = join(cfg, '.quota-cache.json')
    const preloadPath = join(cfg, 'sleep-hook.mjs')
    const pollMs = computeBackoffViaChildProcess(5, 0)
    const firstFailureSleepMs = computeBackoffViaChildProcess(5, 1)
    writeScheduledProbe(cfg, counterPath, [1])
    writeAlternatingCachePreload(preloadPath, cfg, sleepLogPath, cachePath)

    const res = await runWatcherWithPreload(cfg, 6, sleepLogPath, preloadPath)

    const degradedCount = (res.stdout.match(/QUOTA WATCH DEGRADED/g) || []).length
    const failureSleeps = readSleepLog(sleepLogPath).filter((ms) => ms !== pollMs)

    expect(readCounter(counterPath)).toBe(4) // cycle 1 seeds the baseline; cycles 2, 4, 6 are failed probes; cycles 3, 5 are cache hits
    expect(degradedCount).toBe(1)
    expect(failureSleeps[0]).toBe(firstFailureSleepMs)
    expect(failureSleeps).toHaveLength(3)
    // Non-decreasing AND actually grown. Both halves matter: a backoff that merely never
    // shrinks would still be satisfied by a flat curve, which is exactly the defect (the
    // counter reset kept every failure at step one). Comparing against a sorted copy states
    // the ordering property over the WHOLE series rather than enumerating index pairs.
    expect(failureSleeps).toEqual([...failureSleeps].sort((a, b) => a - b))
    expect(Math.max(...failureSleeps)).toBeGreaterThan(Math.min(...failureSleeps))
  })
})

describe('wt-quota-watch.mjs: cache-first probing (the actual 429 fix)', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('keeps a degraded watcher visible over time without regressing to per-cycle noise, and restarts that schedule after live recovery', async () => {
    const failingCfg = tmpRoot('wt-quota-watch-visible-degraded-')
    writeCounterProbe(failingCfg, join(failingCfg, 'counter.txt'), 'always-fail')

    const failingRun = await runWatcher(failingCfg, { maxCycles: 26, sleepLogPath: join(failingCfg, 'sleeps.log') })
    const failingDegradedLines = degradedLines(failingRun.stdout)
    const failingReminderLines = failingDegradedLines.filter((line) => !line.includes('(reported once)'))

    expect(failingReminderLines.length).toBeGreaterThanOrEqual(2)
    expect(failingDegradedLines.length).toBeGreaterThan(1)
    expect(failingDegradedLines.length).toBeLessThan(26)

    const healthyCfg = tmpRoot('wt-quota-watch-visible-healthy-')
    writeCounterProbe(healthyCfg, join(healthyCfg, 'counter.txt'), 'always-succeed')

    const healthyRun = await runWatcher(healthyCfg, { maxCycles: 3, sleepLogPath: join(healthyCfg, 'sleeps.log') })

    expect(degradedLines(healthyRun.stdout)).toHaveLength(0)

    const resetCfg = tmpRoot('wt-quota-watch-visible-reset-')
    const resetCounterPath = join(resetCfg, 'counter.txt')
    const resetSleepLogPath = join(resetCfg, 'sleeps.log')
    const resetCachePath = join(resetCfg, '.quota-cache.json')
    const resetPreloadPath = join(resetCfg, 'sleep-hook.mjs')
    writeScheduledProbe(resetCfg, resetCounterPath, [1, 12])
    writeCacheWipingPreload(resetPreloadPath, resetSleepLogPath, resetCachePath)

    const resetRun = await runWatcherWithPreload(resetCfg, 22, resetSleepLogPath, resetPreloadPath)
    const resetDegradedLines = degradedLines(resetRun.stdout)
    const resetReminderLines = resetDegradedLines.filter((line) => !line.includes('(reported once)'))

    expect(resetDegradedLines).toHaveLength(4)
    expect(resetDegradedLines[0]).toContain('(reported once)')
    expect(resetDegradedLines[2]).toContain('(reported once)')
    expect(resetReminderLines).toHaveLength(2)
    expect(resetReminderLines[0]).toBe(resetReminderLines[1])
  })
})

describe('wt-quota-watch.mjs: cache-first probing (the actual 429 fix)', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('recovers automatically after a transient failure, and resets to the NORMAL cadence — deterministically', async () => {
    const cfg = tmpRoot('wt-quota-watch-recover-')
    const counterPath = join(cfg, 'counter.txt')
    const sleepLogPath = join(cfg, 'sleeps.log')
    writeCounterProbe(cfg, counterPath, 'fail-once-then-succeed')

    // Cycle 1 fails → backoff (10s, logged but not waited). Cycle 2 succeeds → reset to
    // the plain poll cadence (5s, logged). The SECOND value proves the "resets to normal
    // cadence on success" half of the invariant, not just "eventually recovers".
    const res = await runWatcher(cfg, { maxCycles: 2, sleepLogPath })

    expect(res.stdout).toContain('QUOTA WATCH DEGRADED')
    expect(res.stdout).toContain('QUOTA STATUS')
    expect(res.stdout).toContain('5h 99%')
    expect(readSleepLog(sleepLogPath)).toEqual([10_000, 5_000])
  })
})

describe('wt-quota-watch.mjs: cache-first probing (the actual 429 fix)', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  // -----------------------------------------------------------------------------------
  // Concern raised at integration (2026-07-31): the test seam above (WT_QUOTA_WATCH_TEST_
  // SLEEP_LOG / WT_QUOTA_WATCH_TEST_MAX_CYCLES) makes the watcher exit(0) quietly after N
  // cycles — env vars leak (inherited by a subprocess, left in a shell profile, copied
  // from a CI config), and the day one leaks into a real deployment the watcher would
  // "succeed" and say nothing, the exact failure family this whole file exists to remove.
  // Fix: an unmissable banner on the SAME stream QUOTA WATCH ARMED uses, both at arming
  // and right before the seam's own exit(0). These tests lock that it actually fires, and
  // — just as important — that it stays SILENT during real operation.
  // -----------------------------------------------------------------------------------

  it('a leaked/active test seam announces itself loudly at arming and at self-exit', async () => {
    const cfg = tmpRoot('wt-quota-watch-seam-')
    const counterPath = join(cfg, 'counter.txt')
    const sleepLogPath = join(cfg, 'sleeps.log')
    writeCounterProbe(cfg, counterPath, 'always-succeed')

    const res = await runWatcher(cfg, { maxCycles: 1, sleepLogPath })

    expect(res.stdout).toContain('QUOTA WATCH TEST MODE')
    expect(res.stdout).toContain('WT_QUOTA_WATCH_TEST_SLEEP_LOG')
    expect(res.stdout).toContain('WT_QUOTA_WATCH_TEST_MAX_CYCLES')
    expect(res.stdout).toContain('Exiting now (cycle 1/1)')
  })

  it('the sleep barrier alone activates the banner and names the control', async () => {
    const cfg = tmpRoot('wt-quota-watch-barrier-banner-')
    const barrier = join(cfg, 'barrier')
    writeCounterProbe(cfg, join(cfg, 'counter.txt'), 'always-succeed')
    writeFileSync(barrier, 'open')

    const res = await new Promise<{ stdout: string }>((resolve) => {
      const child = spawn(process.execPath, [QUOTA_WATCH, '--poll', '5', '--timeout', '1'], {
        env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, WT_QUOTA_WATCH_TEST_SLEEP_BARRIER: barrier },
      })
      let stdout = ''
      child.stdout.on('data', (d) => {
        stdout += d
        if (stdout.includes('QUOTA WATCH ARMED')) child.kill('SIGTERM')
      })
      child.on('close', () => resolve({ stdout }))
    })

    expect(res.stdout).toContain('QUOTA WATCH TEST MODE')
    expect(res.stdout).toContain('WT_QUOTA_WATCH_TEST_SLEEP_BARRIER')
  })
})

describe('wt-quota-watch.mjs: cache-first probing (the actual 429 fix)', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('a missing sleep barrier times out and the real watcher continues', async () => {
    const cfg = tmpRoot('wt-quota-watch-barrier-bound-')
    writeCounterProbe(cfg, join(cfg, 'counter.txt'), 'always-succeed')

    const res = await runWatcher(cfg, {
      maxCycles: 2,
      sleepLogPath: join(cfg, 'sleeps.log'),
      extraEnv: { WT_QUOTA_WATCH_TEST_SLEEP_BARRIER: join(cfg, 'never-created') },
    })

    expect(res.stdout).toContain('QUOTA WATCH TEST BARRIER TIMED OUT after 1000ms')
    expect(res.stdout).toContain('continuing so this seam cannot stop the real monitor without bound')
  })

  it('normal operation (no seam vars set) never mentions TEST MODE', async () => {
    const cfg = tmpRoot('wt-quota-watch-noseam-')
    const counterPath = join(cfg, 'counter.txt')
    writeCounterProbe(cfg, counterPath, 'always-succeed')

    // Arming is the positive witness after the startup banner decision.
    const res = runQuotaUntilArmed(cfg)

    expect(res.stdout).toContain('QUOTA WATCH ARMED')
    expect(res.stdout).not.toContain('TEST MODE')
  })
})
