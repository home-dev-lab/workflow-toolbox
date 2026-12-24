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
// The wt-service-watch.mjs cases run the COMPLETE real script in-process (isolatedModule):
// its argv parsing, top-level await and exit codes, with a private process object, a fixed
// injected clock, the real filesystem under a private temp dir, and no network — payloads are
// injected via `--fixture <path>` (wt-service-watch.mjs reads a local JSON file instead of
// fetching). The libs are called in-process too. The arc-watch and quota-watch watcher cases
// below still drive their scripts as child processes (see the lane report: seam to route). `--once` runs a single poll
// iteration and exits, so transitions are tested by chaining several `--once`
// invocations against the same `--flag` path, exactly the way the real
// process would see them across successive polls.

import { HOOK_SPAWN_TIMEOUT_MS } from '../../../test-support/bounded-hook-spawn.mjs'
import * as crypto from 'node:crypto'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, readdirSync, existsSync, utimesSync, lstatSync, renameSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path, { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as url from 'node:url'
import { afterEach, describe, it, expect } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'
import { isolatedModule } from './helpers/isolated-module.js'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { computeBackoffMs } from '../../../../plugin/bin/lib/quota-backoff.mjs'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { computeWatcherCacheToleranceMs, MAX_TOLERANCE_MS, SHORTEST_WATCHED_WINDOW_MS } from '../../../../plugin/bin/lib/quota-cache-tolerance.mjs'
import { isUsableReading } from '../../../../plugin/bin/lib/quota-window-completeness.mjs'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const SERVICE_WATCH = join(REPO_ROOT, 'plugin/bin/wt-service-watch.mjs')
const ARC_WATCH = join(REPO_ROOT, 'plugin/bin/wt-arc-watch.mjs')
const MONITORS_JSON = join(REPO_ROOT, 'plugin/monitors/monitors.json')
const QUOTA_WATCH = join(REPO_ROOT, 'plugin/bin/wt-quota-watch.mjs')
const CONTAINMENT_CEILING_MS = HOOK_SPAWN_TIMEOUT_MS
// Five chained probe processes, plus teardown after containment.
const CONTAINMENT_TEST_BUDGET_MS = CONTAINMENT_CEILING_MS * 5 + 5000

// A fixed instant every clocked case below is written against.
const NOW = Date.parse('2026-02-03T04:05:06.000Z')
const SANDBOX_PID = 4242

/** A Date whose argument-less constructor and Date.now() read the injected clock. */
function clockedDate(clock: () => number): DateConstructor {
  class ClockedDate extends Date {
    constructor(...args: unknown[]) { super(...((args.length ? args : [clock()]) as [number])) }
    static override now() { return clock() }
  }
  return ClockedDate as unknown as DateConstructor
}

const refuseHome = (): string => { throw new Error('the real home directory was read') }
type LibHost = { clock?: (() => number) | undefined; env?: Record<string, string> | undefined; home?: string | undefined; process?: Record<string, unknown> | undefined }
/** The real plugin libs, loaded from source with a private process, clock and home; the real fs. */
function libsFor(host: LibHost = {}) {
  const proc = host.process ?? { env: host.env ?? {}, pid: SANDBOX_PID, platform: 'linux' }
  const home = host.home
  const sandbox = moduleSandbox({ 'node:fs/promises': fsp, 'node:os': { homedir: home ? () => home : refuseHome } },
    { process: proc, Date: clockedDate(host.clock ?? (() => NOW)) })
  return (name: string) => sandbox.load(join(REPO_ROOT, 'plugin/bin/lib', name)) as Record<string, (...args: unknown[]) => unknown>
}

async function readDegraded(flagPath: string, clock?: () => number): Promise<unknown> {
  const r = await libsFor({ clock })('service-flag.mjs').isServiceDegraded!(flagPath)
  return JSON.parse(JSON.stringify(r === false ? false : r))
}

// A stand-in "own config dir" for every test in this file's quota-cache describe block —
// not a real path, just a stable string every read/write in a given test agrees on, the
// way a real caller's CLAUDE_CONFIG_DIR would be one value for the whole process.
const TEST_OWN_CONFIG_DIR = '/test/own-config-dir'

// `expectedConfigDir` is REQUIRED (mirrors the production signature — see
// plugin/bin/lib/quota-cache.mjs) so a test cannot silently exercise a path that skips the
// provenance check by omission.
async function readQuotaCache(cachePath: string, ttlMs?: number, expectedConfigDir: string = TEST_OWN_CONFIG_DIR, clock?: () => number): Promise<unknown> {
  const r = await libsFor({ clock })('quota-cache.mjs').readQuotaCache!(cachePath, ttlMs, expectedConfigDir)
  return JSON.parse(JSON.stringify(r))
}

async function writeQuotaCache(cachePath: string, data: unknown, expectedConfigDir: string = TEST_OWN_CONFIG_DIR, clock?: () => number): Promise<void> {
  await libsFor({ clock })('quota-cache.mjs').writeQuotaCacheAtomic!(cachePath, data, expectedConfigDir)
}

// Quota-watch child processes below still compare against these libs' own numbers.
const computeBackoff = (pollSeconds: number, consecutiveFailures: number): number => computeBackoffMs(pollSeconds, consecutiveFailures)
const computeWatcherCacheTolerance = (pollSeconds: number): number => computeWatcherCacheToleranceMs(pollSeconds)
const readDefaultCacheTtlMs = (): number => libsFor()('quota-cache.mjs').DEFAULT_CACHE_TTL_MS as unknown as number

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

// The scripts' asynchronous file calls, answered synchronously on the private fixture directories: no request is
// left in flight, so no virtual timer can overtake a real read on a loaded machine.
const promised = <A extends unknown[], R>(call: (...args: A) => R) => async (...args: A): Promise<R> => call(...args)
const fsp = { lstat: promised(lstatSync), readdir: promised(readdirSync), readFile: promised(readFileSync),
  writeFile: promised(writeFileSync), rename: promised(renameSync), unlink: promised(unlinkSync) }

class WatchExit extends Error {}

// ---- wt-arc-watch.mjs, in-process -------------------------------------------------------------
type ArcRun = EntryRun & { stderr: string; witness: string[]; stopped: boolean }

function arcProcess(args: string[], env: Record<string, string>, cwd: string, out: ArcRun) {
  return {
    argv: ['node', ARC_WATCH, ...args], env, pid: SANDBOX_PID, platform: 'linux', cwd: () => cwd,
    stdout: { on: () => {}, write: (text: string) => { out.stdout += text; return true } },
    stderr: { write: (text: string) => { out.stderr += text; return true } },
    exit: (code: number) => { out.status = code; throw new WatchExit() },
  }
}

function arcImports(home: string, globals: Record<string, unknown>, out: ArcRun) {
  const files = { ...fs, writeSync: (fd: number, text: string) => { if (fd === 1) out.stdout += text; else out.stderr += text } }
  const refuse = { execFileSync: () => { throw new Error('wt-arc-watch reached a child process') } }
  const modules = { 'node:fs': files, 'node:fs/promises': fsp, 'node:os': { homedir: () => home }, 'node:child_process': refuse }
  const libs = moduleSandbox(modules, globals)
  const fixed: Record<string, unknown> = { ...modules, 'node:path': path, 'node:crypto': crypto, 'node:url': url }
  return new Proxy(fixed, { has: () => true, get: (target, name: string) => (name in target ? target[name] : libs.load(join(REPO_ROOT, 'plugin/bin', name))) })
}

/** The same boundary the child-process preload used: the poll wait (5000 ms) is counted; the second one ends the run. */
function arcPollTimers(clock: VirtualClock, out: ArcRun, delegate: ((at: Date) => void) | null) {
  let delegated = false
  let polls = 0
  return (callback: () => void, ms?: number) => {
    if (ms === 5000 && delegate && !delegated) {
      delegated = true
      delegate(new Date(clock.now()))
      out.witness.push('DELEGATION GATE WITNESS')
    } else if (ms === 5000 && ++polls >= 2) {
      out.witness.push('ARC POLL WITNESS')
      out.stopped = true
    }
    return clock.schedule(callback, ms)
  }
}

async function runArcWatch(args: string[], env: Record<string, string>, cwd: string, delegate: ((at: Date) => void) | null = null): Promise<ArcRun> {
  const clock = virtualClock(NOW)
  const out: ArcRun = { stdout: '', stderr: '', status: null, done: false, witness: [], stopped: false }
  const proc = arcProcess(args, env, cwd, out)
  const globals = { process: proc, Date: clockedDate(clock.now), setTimeout: arcPollTimers(clock, out, delegate), clearTimeout: clock.cancel, Buffer, URL }
  await runEntryOnVirtualClock(ARC_WATCH, arcImports(join(cwd, '.fixture-home'), globals, out), globals, clock, out, () => out.stopped)
  return out
}

// Ends at the real watcher's second poll wait, after all output for that poll.
// A delegation fixture creates its transcript only after the gate's first check (`delegate`).
function runArcPoll(project: string, env: Record<string, string>, delegate: ((at: Date) => void) | null = null): Promise<ArcRun> {
  return runArcWatch(['--project', project, '--poll', '5', '--stale', '1'], env, project, delegate).then((res) => {
    expect(res.stopped, res.stderr).toBe(true)
    expect(res.witness).toContain('ARC POLL WITNESS')
    if (delegate) expect(res.witness).toContain('DELEGATION GATE WITNESS')
    return res
  })
}

type WatchRun = { stdout: string; stderr: string; status: number; timers: number[] }
type WatchHost = { env?: Record<string, string> | undefined; clock?: (() => number) | undefined; home?: string | undefined }

function watchProcess(args: string[], env: Record<string, string>, out: WatchRun) {
  return {
    argv: ['node', SERVICE_WATCH, ...args], env, pid: SANDBOX_PID, platform: 'linux',
    stdout: { on: () => {}, write: (text: string) => { out.stdout += text; return true } },
    stderr: { write: (text: string) => { out.stderr += text; return true } },
    exit: (code: number) => { out.status = code; throw new WatchExit() },
  }
}

/** The complete real wt-service-watch.mjs, in-process; a wait ends the run and is recorded. */
async function runServiceWatch(args: string[], host: WatchHost = {}): Promise<WatchRun> {
  const out: WatchRun = { stdout: '', stderr: '', status: 0, timers: [] }
  const proc = watchProcess(args, host.env ?? {}, out)
  const clock = host.clock ?? (() => NOW)
  // The flag path default is computed at startup, so every run gets a private home.
  const lib = libsFor({ clock, home: host.home ?? tmpRoot('wt-service-watch-home-'), process: proc })
  const imports = {
    'node:fs/promises': fsp, 'node:crypto': crypto, 'node:path': path,
    'node:fs': { writeSync: (fd: number, text: string) => { if (fd === 2) out.stderr += text; else out.stdout += text } },
    './lib/service-flag.mjs': lib('service-flag.mjs'), './lib/session-role.mjs': lib('session-role.mjs'), './lib/cli-help.mjs': lib('cli-help.mjs'),
  }
  const globals = { process: proc, Date: clockedDate(clock), AbortController, clearTimeout: () => {},
    setTimeout: (_callback: unknown, ms: number) => { out.timers.push(ms); throw new WatchExit() },
    fetch: () => { throw new Error('the network was reached') } }
  try { await isolatedModule(pathToFileURL(SERVICE_WATCH), imports, globals) } catch (error) { if (!(error instanceof WatchExit)) throw error }
  return out
}

function runOnce(args: string[], env: Record<string, string> = {}, host: Omit<WatchHost, 'env'> = {}) {
  return runServiceWatch(['--once', ...args], { ...host, env })
}

function readFlag(flagPath: string) {
  return JSON.parse(readFileSync(flagPath, 'utf8'))
}

describe('wt-service-watch: writes the flag on real degradation', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('relay sessions print the skip line and do not write state', async () => {
    const dir = tmpRoot('wt-service-watch-relay-')
    const fixture = writeFixture(dir, 'payload.json', degradedApiPayload())
    const r = await runOnce(['--fixture', fixture, '--flag', join(dir, 'flag.json')], { WT_SESSION_ROLE: ' relay ' })
    expect(r.status).toBe(0)
    expect(r.stdout).toBe("SERVICE WATCH NOT ARMED: relay session (WT_SESSION_ROLE=relay) — this session only relays; it cannot act on this watcher's events\n")
    expect(readdirSync(dir)).toEqual(['payload.json'])
  })

  it('a degraded API component writes the flag with the right shape', async () => {
    const dir = tmpRoot('wt-service-watch-')
    const fixture = writeFixture(dir, 'payload.json', degradedApiPayload())
    const flagPath = join(dir, 'flag.json')
    const r = await runOnce(['--fixture', fixture, '--flag', flagPath])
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

  it('an operational payload does not write a flag', async () => {
    const dir = tmpRoot('wt-service-watch-')
    const fixture = writeFixture(dir, 'payload.json', operationalPayload())
    const flagPath = join(dir, 'flag.json')
    const r = await runOnce(['--fixture', fixture, '--flag', flagPath])
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('')
    expect(existsSync(flagPath)).toBe(false)
  })
})

describe('wt-service-watch: invariant 2 — only the gated components count', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('claude.ai degraded ALONE does not write a flag', async () => {
    const dir = tmpRoot('wt-service-watch-')
    const fixture = writeFixture(dir, 'payload.json', claudeAiOnlyDegradedPayload())
    const flagPath = join(dir, 'flag.json')
    const r = await runOnce(['--fixture', fixture, '--flag', flagPath])
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('')
    expect(existsSync(flagPath)).toBe(false)
  })

  it('a payload missing BOTH gated components is a probe failure, not all-clear', async () => {
    const dir = tmpRoot('wt-service-watch-')
    const fixture = writeFixture(dir, 'payload.json', missingGatedComponentsPayload())
    const flagPath = join(dir, 'flag.json')
    const r = await runOnce(['--fixture', fixture, '--flag', flagPath])
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('') // no DEGRADED / RECOVERED transition line
    expect(r.stderr).toContain('SERVICE WATCH PROBE FAILED')
    expect(existsSync(flagPath)).toBe(false)
  })
})

describe('wt-service-watch: invariant 1 — a failed probe is never an outage', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('an unreadable fixture (network-failure stand-in) does not write a flag', async () => {
    const dir = tmpRoot('wt-service-watch-')
    const flagPath = join(dir, 'flag.json')
    const r = await runOnce(['--fixture', join(dir, 'does-not-exist.json'), '--flag', flagPath])
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('SERVICE WATCH PROBE FAILED')
    expect(existsSync(flagPath)).toBe(false)
  })

  it('malformed JSON does not write a flag', async () => {
    const dir = tmpRoot('wt-service-watch-')
    const fixture = writeFixture(dir, 'payload.json', '{ not valid json')
    const flagPath = join(dir, 'flag.json')
    const r = await runOnce(['--fixture', fixture, '--flag', flagPath])
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('SERVICE WATCH PROBE FAILED')
    expect(existsSync(flagPath)).toBe(false)
  })

  it('a probe failure does NOT delete an already-live flag', async () => {
    const dir = tmpRoot('wt-service-watch-')
    const flagPath = join(dir, 'flag.json')
    // First poll: real degradation, flag gets written.
    const fixtureDegraded = writeFixture(dir, 'degraded.json', degradedApiPayload())
    const r1 = await runOnce(['--fixture', fixtureDegraded, '--flag', flagPath])
    expect(existsSync(flagPath)).toBe(true)
    const before = readFlag(flagPath)

    // Second poll: probe fails (fixture removed/unreadable). Flag must survive untouched.
    const r2 = await runOnce(['--fixture', join(dir, 'does-not-exist.json'), '--flag', flagPath])
    expect(r2.stderr).toContain('SERVICE WATCH PROBE FAILED')
    expect(existsSync(flagPath)).toBe(true)
    const after = readFlag(flagPath)
    expect(after).toEqual(before)
    void r1
  })
})

describe('wt-service-watch: invariant 3 — the flag fails open and expires', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('an EXPIRED flag reads as not-degraded via the shared reader', async () => {
    const dir = tmpRoot('wt-service-watch-')
    const flagPath = join(dir, 'flag.json')
    writeFileSync(
      flagPath,
      JSON.stringify({
        since: new Date(NOW - 60_000).toISOString(),
        expiresAt: new Date(NOW - 1_000).toISOString(),
        indicator: 'major',
        components: ['Claude API (api.anthropic.com)'],
        incident: null,
        writtenBy: 1,
        writtenAt: new Date(NOW - 60_000).toISOString(),
      }),
    )
    expect(await readDegraded(flagPath)).toBe(false)
  })

  it('a malformed / truncated flag file reads as not-degraded', async () => {
    const dir = tmpRoot('wt-service-watch-')
    const flagPath = join(dir, 'flag.json')
    writeFileSync(flagPath, '{ "since": "2026-01-01T00:00:00Z", "expi')
    expect(await readDegraded(flagPath)).toBe(false)
  })

  it('a missing flag file reads as not-degraded', async () => {
    const dir = tmpRoot('wt-service-watch-')
    expect(await readDegraded(join(dir, 'nope.json'))).toBe(false)
  })

  registerLiveServiceFlag.call(this)
})

function registerLiveServiceFlag() {
  it('a live (non-expired) flag reads as degraded and carries its payload', async () => {
    const dir = tmpRoot('wt-service-watch-')
    const flagPath = join(dir, 'flag.json')
    writeFileSync(
      flagPath,
      JSON.stringify({
        since: new Date(NOW).toISOString(),
        expiresAt: new Date(NOW + 60_000).toISOString(),
        indicator: 'major',
        components: ['Claude Code'],
        incident: null,
        writtenBy: 1,
        writtenAt: new Date(NOW).toISOString(),
      }),
    )
    const flag = await readDegraded(flagPath)
    expect(flag).not.toBe(false)
    expect((flag as { components: string[] }).components).toEqual(['Claude Code'])
  })
}

describe('wt-service-watch: transitions emit exactly once, steady state emits nothing', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('healthy → degraded → degraded (steady) → healthy, chained across --once polls', async () => {
    const dir = tmpRoot('wt-service-watch-')
    const flagPath = join(dir, 'flag.json')
    const opFixture = writeFixture(dir, 'op.json', operationalPayload())
    const degFixture = writeFixture(dir, 'deg.json', degradedApiPayload())

    // Poll 1: healthy, nothing was ever degraded → silence.
    const p1 = await runOnce(['--fixture', opFixture, '--flag', flagPath])
    expect(p1.stdout).toBe('')
    expect(existsSync(flagPath)).toBe(false)

    // Poll 2: transition to degraded → exactly one DEGRADED line.
    const p2 = await runOnce(['--fixture', degFixture, '--flag', flagPath])
    expect(p2.stdout).toContain('SERVICE DEGRADED')
    expect(existsSync(flagPath)).toBe(true)
    const firstSince = readFlag(flagPath).since

    // Poll 3: still degraded (steady state) → no new DEGRADED line, but the
    // flag refreshes (expiresAt moves, `since` is preserved).
    const p3 = await runOnce(['--fixture', degFixture, '--flag', flagPath])
    expect(p3.stdout).toBe('')
    expect(readFlag(flagPath).since).toBe(firstSince)

    // Poll 4: transition back to healthy → exactly one RECOVERED line, flag removed.
    const p4 = await runOnce(['--fixture', opFixture, '--flag', flagPath])
    expect(p4.stdout).toContain('SERVICE RECOVERED')
    expect(existsSync(flagPath)).toBe(false)

    // Poll 5: healthy (steady state) → silence again.
    const p5 = await runOnce(['--fixture', opFixture, '--flag', flagPath])
    expect(p5.stdout).toBe('')
  })
})

describe('wt-service-watch: flag write is atomic (no partial JSON)', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('the flag file, once present, always parses — no .tmp leftovers', async () => {
    const dir = tmpRoot('wt-service-watch-')
    const flagPath = join(dir, 'flag.json')
    const degFixture = writeFixture(dir, 'deg.json', degradedApiPayload())
    await runOnce(['--fixture', degFixture, '--flag', flagPath])
    expect(() => readFlag(flagPath)).not.toThrow()
    const leftovers = readdirSync(dir).filter((f: string) => f.endsWith('.tmp'))
    expect(leftovers).toEqual([])
  })
})

describe('wt-service-watch: --help documents the cadence knobs', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('prints the flags and their defaults, exit 0', async () => {
    const res = await runServiceWatch(['--help'])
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
        since: new Date(NOW).toISOString(),
        expiresAt: new Date(NOW + 60_000).toISOString(),
        indicator: 'major',
        components: ['Claude API (api.anthropic.com)'],
        incident: null,
        writtenBy: 1,
        writtenAt: new Date(NOW).toISOString(),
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
  const old = new Date(NOW - 20 * 60_000)
  utimesSync(file, old, old)
  return file
}

function registerRelayArcCase() {
  it('a relay arc watcher prints the skip line and leaves its state directory empty', async () => {
    const root = tmpRoot('wt-arc-watch-relay-')
    const project = join(root, 'project')
    const configDir = join(root, 'config')
    mkdirSync(project, { recursive: true })
    mkdirSync(configDir, { recursive: true })
    const res = await runArcWatch(['--project', project], { CLAUDE_CONFIG_DIR: configDir, WT_SESSION_ROLE: 'RELAY' }, project)
    expect(res.status).toBe(0)
    expect(res.stdout).toBe("ARC WATCH NOT ARMED: relay session (WT_SESSION_ROLE=relay) — this session only relays; it cannot act on this watcher's events\n")
    expect(readdirSync(root)).toEqual(['config', 'project'])
  })
}

// These tests exercise the SERVICE-FLAG suppression path, not arc-watch's own delegation gate (see
// the dedicated describe block below) — so their env carries no CLAUDE_CODE_SESSION_ID: with no
// session id known, the watcher arms immediately. (The child-process version had to strip the id it
// inherited from the test runner's own env; the in-process env starts empty.)
function envWithoutSessionId(configDir: string): Record<string, string> {
  return { CLAUDE_CONFIG_DIR: configDir }
}

describe('wt-arc-watch: suppresses emission while the service flag is live, resumes without backlog', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('a live flag suppresses ALL stdout (including the ARMED banner)', async () => {
    const project = tmpRoot('wt-arc-watch-project-')
    const configDir = configDirWithFlag(project, true)
    makeStaleTranscript(configDir, project, 'sess-1', 'agent-a.jsonl')

    const res = await runArcPoll(project, envWithoutSessionId(configDir))
    expect(res.stdout).toBe('')
  })

  it('once the flag clears, the watcher resumes and reports only NEW state, not a backlog', async () => {
    const project = tmpRoot('wt-arc-watch-project-')
    const configDir = configDirWithFlag(project, false) // starts clear
    const agentFile = makeStaleTranscript(configDir, project, 'sess-1', 'agent-a.jsonl')
    void agentFile

    const res = await runArcPoll(project, envWithoutSessionId(configDir))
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

function registerSilentDelegationCase(projectPrefix: string) {
  it('a session with a known id and no delegation yet stays fully silent', async () => {
    const project = tmpRoot(projectPrefix)
    const configDir = freshConfigDir(project)

    const res = await runArcPoll(project, { CLAUDE_CONFIG_DIR: configDir, CLAUDE_CODE_SESSION_ID: 'relay-session-under-test' })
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

  registerSilentDelegationCase('wt-arc-watch-gate-project-')

  it('the SAME session delegating mid-run opens the gate and arms live — coverage is never lost', async () => {
    const project = tmpRoot('wt-arc-watch-gate-project-')
    const configDir = freshConfigDir(project)
    const sessionId = 'main-session-under-test'
    const subagentsDir = join(configDir, 'projects', projectSlug(project), sessionId, 'subagents')

    mkdirSync(subagentsDir, { recursive: true })
    const delegate = (at: Date) => {
      writeFileSync(join(subagentsDir, 'agent-live.jsonl'), '{}')
      utimesSync(join(subagentsDir, 'agent-live.jsonl'), at, at)
    }
    const res = await runArcPoll(project, { CLAUDE_CONFIG_DIR: configDir, CLAUDE_CODE_SESSION_ID: sessionId }, delegate)
    expect(res.stdout).toContain('ARC WATCH ARMED')
  }, CONTAINMENT_CEILING_MS + 5000)
})

function registerQuotaProbePreferenceCases() {
  it('falls back to the bundled probe when the config dir has none', async () => {
    const emptyConfig = tmpRoot('wt-quota-empty-config-')
    probeScripts.set(BUNDLED_PROBE, () => ({ stderr: 'no credentials', code: 1 }))
    const res = await runQuotaUntilArmed(emptyConfig)
    // It must ARM on the bundled probe — never exit 1 "probe not found", which is what the
    // old `<configDir>/scripts/quota-usage.mjs`-only default did for every adopter.
    expect(res.stdout).toContain('QUOTA WATCH ARMED')
    expect(res.stdout).toContain('source=bundled probe')
    expect(res.stdout).not.toContain('QUOTA WATCH FAILED')
  })

  it('prefers a user probe over the bundled one when both exist', async () => {
    const cfg = tmpRoot('wt-quota-user-probe-')
    userProbe(cfg, () => ({ code: 2 })) // the child-process version's probe was `process.exit(2)`
    const res = await runQuotaUntilArmed(cfg)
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

  it('wt-quota-watch.mjs fails loud, not silently, when an explicit --probe is missing', async () => {
    const cfg = tmpRoot('wt-quota-watch-')
    const res = await runQuotaWatchInProcess(cfg, { args: ['--probe', join(cfg, 'does-not-exist.mjs')] })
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
  it('a missing file is a cache miss, not a crash', async () => {
    const dir = tmpRoot('wt-quota-cache-')
    expect(await readQuotaCache(join(dir, 'nope.json'))).toBeNull()
  })

  it('corrupt / truncated JSON is a cache miss', async () => {
    const dir = tmpRoot('wt-quota-cache-')
    const cachePath = join(dir, '.quota-cache.json')
    writeFileSync(cachePath, '{ "at": 123, "dat')
    expect(await readQuotaCache(cachePath)).toBeNull()
  })

  it.each([
    ['missing at', { data: { five_hour: { pct: 1 } } }],
    ['at not a number', { at: 'now', data: { five_hour: { pct: 1 } } }],
    ['missing data', { at: NOW }],
    ['data is an array', { at: NOW, data: [] }],
    ['data is null', { at: NOW, data: null }],
    ['top-level array', [1, 2, 3]],
  ])('a foreign/malformed shape (%s) is a cache miss, never a fabricated reading', async (_label, payload) => {
    const dir = tmpRoot('wt-quota-cache-')
    const cachePath = join(dir, '.quota-cache.json')
    writeFileSync(cachePath, JSON.stringify(payload))
    expect(await readQuotaCache(cachePath)).toBeNull()
  })

}
function registerQuotaCacheReadWriteCases() {
  it('a fresh, valid write is readable back with the same data — the hook/watcher share format', async () => {
    const dir = tmpRoot('wt-quota-cache-')
    const cachePath = join(dir, '.quota-cache.json')
    const data = { configDir: dir, five_hour: { pct: 33, reset_local: '12:30' }, seven_day: { pct: 12 } }
    await writeQuotaCache(cachePath, data, dir)
    const read = await readQuotaCache(cachePath, undefined, dir) as { data: unknown; at: number; fresh: boolean }
    expect(read).not.toBeNull()
    expect(read.data).toEqual(data)
    expect(read.fresh).toBe(true)
    expect(typeof read.at).toBe('number')
  })

  it('a reading older than the TTL is returned but marked NOT fresh', async () => {
    const dir = tmpRoot('wt-quota-cache-')
    const cachePath = join(dir, '.quota-cache.json')
    writeFileSync(cachePath, JSON.stringify({ at: NOW - 10_000, data: { configDir: TEST_OWN_CONFIG_DIR, five_hour: { pct: 1 } } }))
    const read = await readQuotaCache(cachePath, 5_000) as { fresh: boolean } // 5s TTL, 10s old
    expect(read).not.toBeNull()
    expect(read.fresh).toBe(false)
  })

  it('write is atomic: no .tmp leftovers, and the file always parses once present', async () => {
    const dir = tmpRoot('wt-quota-cache-')
    const cachePath = join(dir, '.quota-cache.json')
    await writeQuotaCache(cachePath, { configDir: TEST_OWN_CONFIG_DIR, five_hour: { pct: 1 } })
    expect(() => JSON.parse(readFileSync(cachePath, 'utf8'))).not.toThrow()
    const leftovers = readdirSync(dir).filter((f) => f.endsWith('.tmp'))
    expect(leftovers).toEqual([])
  })

}
describe('quota-cache: fail-open on anything but a fresh, structurally valid reading', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  registerQuotaCacheMissCases()
  registerQuotaCacheReadWriteCases()
})

describe('quota-backoff: grows on failure, capped, immediate at zero failures', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('zero (or invalid) consecutive failures means the normal poll cadence', () => {
    expect(computeBackoff(300, 0)).toBe(300_000)
    expect(computeBackoff(300, -5)).toBe(300_000)
  })

  it('doubles per failure up to the 8x cap', () => {
    expect(computeBackoff(300, 1)).toBe(600_000) // 2x
    expect(computeBackoff(300, 2)).toBe(1_200_000) // 4x
    expect(computeBackoff(300, 3)).toBe(2_400_000) // 8x — cap reached
  })

  it('INVARIANT: monotonic non-decreasing and never exceeds 8x the poll, for any failure count', () => {
    const pollSeconds = 300
    let previous = 0
    for (let failures = 0; failures <= 12; failures += 1) {
      const ms = computeBackoff(pollSeconds, failures)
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
      const tolerance = computeWatcherCacheTolerance(pollSeconds)
      expect(tolerance).toBeGreaterThanOrEqual(pollSeconds * 1000 * 2)
    }
  })

  it("INVARIANT: tolerance never drops below the hook's own TTL, whatever either constant is set to", () => {
    const hookTtlMs = readDefaultCacheTtlMs()
    for (const pollSeconds of [5, 60, 300, 600]) {
      expect(computeWatcherCacheTolerance(pollSeconds)).toBeGreaterThanOrEqual(hookTtlMs)
    }
  })

  it('regression: the exact historical collision (poll == hook TTL) no longer yields a probe-every-cycle tolerance', () => {
    // pollSeconds is DERIVED from the real hook-TTL constant, not hard-coded as "300" — so
    // this stays the actual regression case even if that constant changes later.
    const hookTtlMs = readDefaultCacheTtlMs()
    const pollSeconds = hookTtlMs / 1000
    const tolerance = computeWatcherCacheTolerance(pollSeconds)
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
    const maxToleranceMs = MAX_TOLERANCE_MS
    for (const pollSeconds of [3600, 36_000, 360_000, 3_600_000]) {
      expect(computeWatcherCacheTolerance(pollSeconds)).toBeLessThanOrEqual(maxToleranceMs)
    }
  })

  it('INVARIANT: MAX_TOLERANCE_MS is itself a SMALL fraction of the shortest watched window, not an arbitrary constant', () => {
    // "Small" pinned at <=10% here — the lib's own comment states 1/20 (5%); this test
    // would fail if someone loosened the fraction enough to defeat the point of the cap,
    // without hard-coding the exact ratio the lib picked.
    const maxToleranceMs = MAX_TOLERANCE_MS
    const shortestWindowMs = SHORTEST_WATCHED_WINDOW_MS
    expect(maxToleranceMs).toBeLessThanOrEqual(shortestWindowMs * 0.1)
  })

  it('regression: the exact scenario described in the finding — a large --poll no longer produces an hours-long tolerance', () => {
    // --poll 3600 (1h) used to yield a 3h tolerance (1h x 3). It must now be capped at
    // MAX_TOLERANCE_MS, which is materially smaller than what the uncapped formula alone
    // would have produced.
    const uncappedWouldBe = 3600 * 1000 * 3
    const tolerance = computeWatcherCacheTolerance(3600)
    expect(tolerance).toBeLessThan(uncappedWouldBe)
    expect(tolerance).toBe(MAX_TOLERANCE_MS)
  })

  it('INVARIANT: monotonic non-decreasing then flat at the cap — never exceeds it, never drops below the small-poll floor', () => {
    let previous = 0
    for (const pollSeconds of [5, 60, 300, 600, 3600, 36_000, 360_000]) {
      const tolerance = computeWatcherCacheTolerance(pollSeconds)
      expect(tolerance).toBeGreaterThanOrEqual(previous)
      expect(tolerance).toBeLessThanOrEqual(MAX_TOLERANCE_MS)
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
    expect(isUsableReading(windows)).toBe(true)
  })

  it.each([
    ['empty object', {}],
    ['an unrelated key alone does not make a reading', { weekly_scoped: [] }],
  ])('%s -> never a success', (_label, windows) => {
    expect(isUsableReading(windows)).toBe(false)
  })
})

// Helpers shared by the cache-first probing describes below (hoisted from one 375-line describe so
// every block stays under the 40-line function limit; card 1899394115301279304, round 3).
//
// The watcher runs IN-PROCESS: the complete real wt-quota-watch.mjs entry (isolatedModule) with a
// private process object, the real filesystem under each case's temp dir, a virtual clock whose
// timers fire in due order, and a spawn double standing in for the probe child. Each scripted
// probe does exactly what the generated probe scripts of the child-process version did: bump a
// counter file, then print a reading (or fail with HTTP 429 and exit 1).
type ProbeOutcome = { stdout?: string; stderr?: string; code?: number }
type ProbeEnv = Record<string, string | undefined>
const probeScripts = new Map<string, (env: ProbeEnv) => ProbeOutcome>()
afterEach(() => probeScripts.clear())
const BUNDLED_PROBE = join(REPO_ROOT, 'plugin/bin/wt-quota-probe.mjs')
const RATE_LIMITED: ProbeOutcome = { stderr: 'usage endpoint failed: HTTP 429', code: 1 }
const okReading = (env: ProbeEnv): ProbeOutcome => ({ stdout: JSON.stringify({ configDir: env.CLAUDE_CONFIG_DIR, five_hour: { pct: 99, reset_local: '12:00' }, seven_day: { pct: 5, reset_local: 'sam. 01/08 00:00' } }) })
const partialReading = (env: ProbeEnv): ProbeOutcome => ({ stdout: JSON.stringify({ configDir: env.CLAUDE_CONFIG_DIR, seven_day: { pct: 5, reset_local: 'sam. 01/08 00:00' } }) }) // five_hour deliberately missing

function userProbe(cfg: string, respond: (call: number, env: ProbeEnv) => ProbeOutcome, counterPath = join(cfg, 'counter.txt')) {
  mkdirSync(join(cfg, 'scripts'), { recursive: true })
  const probePath = join(cfg, 'scripts', 'quota-usage.mjs')
  writeFileSync(probePath, '// in-process probe: the test scripts its behaviour\n')
  probeScripts.set(probePath, (env) => {
    const call = readCounter(counterPath) + 1
    writeFileSync(counterPath, String(call))
    return respond(call, env)
  })
}

const PROBE_BEHAVIOURS = {
  'always-fail': () => RATE_LIMITED,
  'always-succeed': (_call: number, env: ProbeEnv) => okReading(env),
  'always-partial': (_call: number, env: ProbeEnv) => partialReading(env),
  'fail-once-then-succeed': (call: number, env: ProbeEnv) => (call === 1 ? RATE_LIMITED : okReading(env)),
}
function writeCounterProbe(cfg: string, counterPath: string, behavior: keyof typeof PROBE_BEHAVIOURS) {
  userProbe(cfg, PROBE_BEHAVIOURS[behavior], counterPath)
}

function readCounter(counterPath: string): number {
  if (!existsSync(counterPath)) return 0
  return Number(readFileSync(counterPath, 'utf8')) || 0
}

type VirtualTimer = { due: number; callback: () => void }
/** Timers fire one at a time in due order (insertion order on ties); firing moves the clock to the due instant. */
function virtualClock(start: number) {
  let now = start
  let serial = 0
  const timers = new Map<number, VirtualTimer>()
  const earliest = () => [...timers].reduce<[number, VirtualTimer] | null>((best, entry) => (!best || entry[1].due < best[1].due ? entry : best), null)
  return {
    now: () => now,
    schedule: (callback: () => void, ms?: number) => {
      const id = ++serial
      timers.set(id, { due: now + Math.max(0, Number(ms) || 0), callback })
      return { id, unref: () => {} }
    },
    cancel: (handle?: { id: number }) => { if (handle) timers.delete(handle.id) },
    fireNext: () => {
      const next = earliest()
      if (!next) return false
      timers.delete(next[0])
      now = next[1].due
      next[1].callback()
      return true
    },
  }
}
type VirtualClock = ReturnType<typeof virtualClock>
type SpawnCall = { command: string; args: string[]; options: { stdio?: unknown; env: ProbeEnv } }

/** The probe child: emits the scripted output, then 'close', as one due-now timer. */
function probeSpawner(clock: VirtualClock, calls: SpawnCall[]) {
  return (command: string, args: string[], options: SpawnCall['options']) => {
    calls.push({ command, args, options })
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => {} })
    clock.schedule(() => {
      const behaviour = probeScripts.get(args[0]!)
      if (!behaviour) throw new Error(`unscripted probe spawned: ${args[0]}`)
      const outcome = behaviour(options.env)
      if (outcome.stdout) child.stdout.emit('data', Buffer.from(outcome.stdout))
      if (outcome.stderr) child.stderr.emit('data', Buffer.from(outcome.stderr))
      child.emit('close', outcome.code ?? 0)
    })
    return child
  }
}

type QuotaRun = { stdout: string; stderr: string; status: number | null; probeCalls: SpawnCall[]; done: boolean }
type QuotaHost = { env?: Record<string, string>; args?: string[]; sleepCount?: (() => number) | undefined; afterSleepLogged?: ((cycle: number) => void) | undefined; stopWhen?: (stdout: string) => boolean }

function quotaProcess(cfg: string, host: QuotaHost, out: QuotaRun) {
  return {
    argv: ['node', QUOTA_WATCH, ...(host.args ?? ['--poll', '5', '--timeout', '1'])], env: { CLAUDE_CONFIG_DIR: cfg, ...host.env },
    pid: SANDBOX_PID, platform: 'linux', execPath: '/fixture/node', cwd: () => cfg,
    stdout: { on: () => {}, write: (text: string) => { out.stdout += text; return true } },
    stderr: { write: (text: string) => { out.stderr += text; return true } },
    exit: (code: number) => { out.status = code; throw new WatchExit() },
  }
}

function quotaImports(cfg: string, globals: Record<string, unknown>, clock: VirtualClock, out: QuotaRun) {
  const files = { ...fs, writeSync: (fd: number, text: string) => { if (fd === 1) out.stdout += text; else out.stderr += text } }
  const os = { homedir: () => join(cfg, 'home') }
  const libs = moduleSandbox({ 'node:fs/promises': fsp, 'node:fs': files, 'node:os': os }, globals)
  const fixed: Record<string, unknown> = {
    'node:child_process': { spawn: probeSpawner(clock, out.probeCalls) }, 'node:fs': files, 'node:fs/promises': fsp, 'node:os': os,
    'node:crypto': crypto, 'node:url': url, 'node:path': path,
    './lib/host/process-signal-boundary.mjs': { retainProcessOwner: () => false },
  }
  return new Proxy(fixed, { has: () => true, get: (target, name: string) => (name in target ? target[name] : libs.load(join(REPO_ROOT, 'plugin/bin', name))) })
}

// The program is idle once no real filesystem request (or file-handle close) is pending: only then may the next virtual timer fire.
async function settleRealIo() {
  // No turn count: how many turns a request takes depends on the machine; the test timeout bounds a hang.
  for (;;) {
    await new Promise((resolve) => setImmediate(resolve))
    if (!process.getActiveResourcesInfo().some((kind) => kind.startsWith('FSReq') || kind === 'CloseReq')) return
  }
}

async function pumpUntil(clock: VirtualClock, out: EntryRun, stopWhen?: (stdout: string) => boolean) {
  for (let turn = 0; turn < 100_000; turn += 1) {
    await settleRealIo()
    if (out.done || stopWhen?.(out.stdout)) return
    if (!clock.fireNext()) throw new Error(`wt-quota-watch idled with no pending timer (${process.getActiveResourcesInfo().join(",")}):\n${out.stdout}`)
  }
  throw new Error('wt-quota-watch did not finish within the timer budget')
}

/** The watcher's timers, noticing each new sleep-log entry first (the moment the child-process preloads hooked). */
function sleepObservingTimers(clock: VirtualClock, host: QuotaHost) {
  let seen = 0
  return (callback: () => void, ms?: number) => {
    const logged = host.sleepCount && host.afterSleepLogged ? host.sleepCount() : 0
    while (seen < logged) host.afterSleepLogged!(++seen)
    return clock.schedule(callback, ms)
  }
}

/** The complete real wt-quota-watch.mjs, in-process, until it ends or `stopWhen` sees its output. */
async function runQuotaWatchInProcess(cfg: string, host: QuotaHost = {}): Promise<QuotaRun> {
  const clock = virtualClock(NOW)
  const out: QuotaRun = { stdout: '', stderr: '', status: null, probeCalls: [], done: false }
  const proc = quotaProcess(cfg, host, out)
  const globals = { process: proc, Date: clockedDate(clock.now), setTimeout: sleepObservingTimers(clock, host), clearTimeout: clock.cancel, Buffer, URL }
  await runEntryOnVirtualClock(QUOTA_WATCH, quotaImports(cfg, globals, clock, out), globals, clock, out, host.stopWhen)
  return out
}

type EntryRun = { stdout: string; status: number | null; done: boolean }
/** Run a complete entry; pump virtual timers until it ends or `stopWhen` holds (a kill: the run is abandoned). */
async function runEntryOnVirtualClock(entry: string, imports: Record<string, unknown>, globals: Record<string, unknown>, clock: VirtualClock, out: EntryRun, stopWhen?: (stdout: string) => boolean) {
  const run = isolatedModule(pathToFileURL(entry), imports, globals)
    .then(() => { out.status ??= 0 }, (error: unknown) => { if (!(error instanceof WatchExit)) throw error })
    .finally(() => { out.done = true })
  await pumpUntil(clock, out, stopWhen)
  if (out.done) await run
}

function runQuotaUntilArmed(cfg: string) {
  return runQuotaWatchInProcess(cfg, { stopWhen: (stdout) => stdout.includes('QUOTA WATCH ARMED') })
}

// DETERMINISTIC on purpose — no wall-clock racing. The watcher's `sleep()` has a test-only seam
// (see its header comment in wt-quota-watch.mjs) — WT_QUOTA_WATCH_TEST_SLEEP_LOG makes it log the
// millisecond value it was asked to wait (the REAL backoff/poll math it computed), and
// WT_QUOTA_WATCH_TEST_MAX_CYCLES bounds the run to an exact number of loop iterations before it
// ends cleanly. Here the waiting itself runs on the virtual clock, so no real time passes.
type WatcherOptions = { maxCycles?: number; sleepLogPath?: string; extraEnv?: Record<string, string> }
type SleepHook = (cycle: number) => void
/** The logged-in account the watcher fingerprints: without it, no cached reading is ever trusted. */
function writeAccountFixture(cfg: string) {
  writeFileSync(join(cfg, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'quota-fixture-account' } }))
}
function runWatcher(cfg: string, opts: WatcherOptions, afterSleepLogged?: SleepHook) {
  writeAccountFixture(cfg)
  const env: Record<string, string> = { ...opts.extraEnv }
  if (opts.maxCycles !== undefined) env.WT_QUOTA_WATCH_TEST_MAX_CYCLES = String(opts.maxCycles)
  if (opts.sleepLogPath !== undefined) env.WT_QUOTA_WATCH_TEST_SLEEP_LOG = opts.sleepLogPath
  return runQuotaWatchInProcess(cfg, { env, sleepCount: () => readSleepLog(opts.sleepLogPath).length, afterSleepLogged }).then((res) => {
    expect(res.done, `wt-quota-watch.mjs did not self-exit (maxCycles=${opts.maxCycles})`).toBe(true)
    return { stdout: res.stdout }
  })
}

function readSleepLog(logPath: string | undefined): number[] {
  if (logPath === undefined || !existsSync(logPath)) return []
  return readFileSync(logPath, 'utf8')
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
  userProbe(cfg, (call, env) => (successCalls.includes(call) ? okReading(env) : RATE_LIMITED), counterPath)
}

/** After the sleep log is appended: write a complete cache after sleeps 2 and 4, remove it after sleeps 1, 3 and 5. */
function alternatingCacheHook(cfg: string, cachePath: string) {
  const completeCache = JSON.stringify({ at: NOW, data: { configDir: cfg,
    accountFingerprint: createHash('sha256').update('quota-fixture-account').digest('hex').slice(0, 8),
    five_hour: { pct: 99, reset_local: '12:00' }, seven_day: { pct: 5, reset_local: 'sam. 01/08 00:00' } } })
  return (cycle: number) => {
    if (cycle === 2 || cycle === 4) writeFileSync(cachePath, completeCache)
    if (cycle === 1 || cycle === 3 || cycle === 5) rmSync(cachePath, { force: true })
  }
}

/** After every sleep-log append, remove the cache, so every cycle probes live. */
function cacheWipingHook(cachePath: string) {
  return () => { rmSync(cachePath, { force: true }) }
}

/** Runs a watcher whose sleeps are hooked by `hook`. */
function runWatcherWithHook(cfg: string, maxCycles: number, sleepLogPath: string, hook: (cycle: number) => void) {
  return runWatcher(cfg, { maxCycles, sleepLogPath }, hook)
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
      JSON.stringify({ at: NOW, data: { configDir: cfg, five_hour: { pct: 1 }, seven_day: { pct: 1 } } }),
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
    writeAccountFixture(cfg) // the cache is trusted only for a fingerprinted account; without it every cycle probes live anyway

    // Inject after the watcher itself reports that cycle 1 has reached its sleep boundary.
    // This is an event from the process under test, rather than a wall-clock estimate of
    // when a contended child process will have finished its first cycle.
    const sleepLogPath = join(cfg, 'sleeps.log')
    const sleepBarrierPath = join(cfg, 'sleep-barrier')
    writeFileSync(sleepLogPath, '')
    // The same injection, made right after the watcher appends its first sleep: corrupt the cache to
    // a partial reading, then open the barrier the watcher waits on.
    const injectAfterFirstSleep = (cycle: number) => {
      if (cycle !== 1) return
      // Same account and fingerprint as the watcher's own entry, so only the missing five_hour window can make it refuse this cache.
      const accountFingerprint = createHash('sha256').update('quota-fixture-account').digest('hex').slice(0, 8)
      writeFileSync(join(cfg, '.quota-cache.json'), JSON.stringify({ at: NOW, data: { configDir: cfg, accountKey: 'login', accountFingerprint, seven_day: { pct: 50 } } })) // five_hour missing
      writeFileSync(sleepBarrierPath, 'continue')
    }
    const run = await runQuotaWatchInProcess(cfg, { sleepCount: () => readSleepLog(sleepLogPath).length, afterSleepLogged: injectAfterFirstSleep, env: {
      WT_QUOTA_WATCH_TEST_MAX_CYCLES: '2', WT_QUOTA_WATCH_TEST_SLEEP_LOG: sleepLogPath, WT_QUOTA_WATCH_TEST_SLEEP_BARRIER: sleepBarrierPath } })
    const res = { stdout: run.stdout, timedOut: !run.done }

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
    const pollMs = computeBackoff(5, 0)
    const firstFailureSleepMs = computeBackoff(5, 1)
    writeScheduledProbe(cfg, counterPath, [1])

    const res = await runWatcherWithHook(cfg, 6, sleepLogPath, alternatingCacheHook(cfg, cachePath))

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
    writeScheduledProbe(resetCfg, resetCounterPath, [1, 12])

    const resetRun = await runWatcherWithHook(resetCfg, 22, resetSleepLogPath, cacheWipingHook(resetCachePath))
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

    const res = await runQuotaWatchInProcess(cfg, { env: { WT_QUOTA_WATCH_TEST_SLEEP_BARRIER: barrier }, stopWhen: (stdout) => stdout.includes('QUOTA WATCH ARMED') })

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
    const res = await runQuotaUntilArmed(cfg)

    expect(res.stdout).toContain('QUOTA WATCH ARMED')
    expect(res.stdout).not.toContain('TEST MODE')
  })
})

describe('wt-service-watch: flag contents follow the injected clock, pid and --expiry', () => {
  const degraded = () => { const dir = tmpRoot('wt-service-watch-clock-'); return { dir, fixture: writeFixture(dir, 'deg.json', degradedApiPayload()), op: writeFixture(dir, 'op.json', operationalPayload()), flagPath: join(dir, 'flag.json') } }
  it('writes the exact since / expiresAt / writtenBy / writtenAt of the clock and pid', async () => {
    const f = degraded()
    const r = await runOnce(['--fixture', f.fixture, '--flag', f.flagPath])
    expect(r).toEqual({ stdout: 'SERVICE DEGRADED: Claude API (api.anthropic.com) — We are investigating elevated error rates.\n', stderr: '', status: 0, timers: [] })
    expect(readFlag(f.flagPath)).toEqual({ since: '2026-02-03T04:05:06.000Z', expiresAt: '2026-02-03T04:25:06.000Z', indicator: 'major',
      components: ['Claude API (api.anthropic.com)'], incident: { name: 'Elevated errors on the API', update: 'We are investigating elevated error rates.' },
      writtenBy: 4242, writtenAt: '2026-02-03T04:05:06.000Z' })
  })
  it('--expiry sets the time-to-live; an invalid value exits 2 with the named option', async () => {
    const f = degraded()
    await runOnce(['--fixture', f.fixture, '--flag', f.flagPath, '--expiry', '60'])
    expect(readFlag(f.flagPath).expiresAt).toBe('2026-02-03T04:06:06.000Z')
    expect(await runOnce(['--expiry', 'abc'])).toEqual({ stdout: '', stderr: 'SERVICE WATCH FAILED: invalid --expiry: abc\n', status: 2, timers: [] })
    expect(await runOnce(['--expiry', '0'])).toMatchObject({ stderr: 'SERVICE WATCH FAILED: invalid --expiry: 0\n', status: 2 })
    expect(await runOnce(['--bogus'])).toMatchObject({ stderr: 'SERVICE WATCH FAILED: unknown option: --bogus\n', status: 2 })
  })
  it('a later poll keeps since, moves expiresAt, and recovery reports the elapsed minutes', async () => {
    const f = degraded()
    await runOnce(['--fixture', f.fixture, '--flag', f.flagPath])
    const steady = await runOnce(['--fixture', f.fixture, '--flag', f.flagPath], {}, { clock: () => NOW + 3 * 60_000 })
    expect(steady.stdout).toBe('')
    expect(readFlag(f.flagPath)).toMatchObject({ since: '2026-02-03T04:05:06.000Z', expiresAt: '2026-02-03T04:28:06.000Z', writtenAt: '2026-02-03T04:08:06.000Z' })
    const recovered = await runOnce(['--fixture', f.op, '--flag', f.flagPath], {}, { clock: () => NOW + 7 * 60_000 })
    expect(recovered.stdout).toBe('SERVICE RECOVERED: back to operational after ~7min\n')
    expect(existsSync(f.flagPath)).toBe(false)
  })
  it('a restart seeds from a live flag but re-announces once that flag has expired', async () => {
    const f = degraded()
    await runOnce(['--fixture', f.fixture, '--flag', f.flagPath])
    expect((await runOnce(['--fixture', f.fixture, '--flag', f.flagPath], {}, { clock: () => NOW + 20 * 60_000 - 1 })).stdout).toBe('')
    const expired = await runOnce(['--fixture', f.fixture, '--flag', f.flagPath], {}, { clock: () => NOW + 40 * 60_000 })
    expect(expired.stdout).toContain('SERVICE DEGRADED')
    expect(readFlag(f.flagPath).since).toBe('2026-02-03T04:45:06.000Z')
  })
})

type FlagEnv = Record<string, string>
async function runDefaultFlag(env: FlagEnv, home: string) {
  mkdirSync(join(home, '.claude'), { recursive: true })
  await runOnce(['--fixture', writeFixture(home, 'deg.json', degradedApiPayload())], env, { home })
}

describe('wt-service-watch: the poll loop and its defaults', () => {
  it('without --once it waits the healthy cadence (default 900 s, or --poll-healthy)', async () => {
    const dir = tmpRoot('wt-service-watch-loop-')
    const op = writeFixture(dir, 'op.json', operationalPayload())
    expect((await runServiceWatch(['--fixture', op, '--flag', join(dir, 'flag.json')])).timers).toEqual([900_000])
    expect((await runServiceWatch(['--fixture', op, '--flag', join(dir, 'flag.json'), '--poll-healthy', '5'])).timers).toEqual([5_000])
  })
  it('while degraded it waits the degraded cadence (default 180 s, or --poll-degraded)', async () => {
    const dir = tmpRoot('wt-service-watch-loop-')
    const deg = writeFixture(dir, 'deg.json', degradedApiPayload())
    expect((await runServiceWatch(['--fixture', deg, '--flag', join(dir, 'a.json')])).timers).toEqual([180_000])
    expect((await runServiceWatch(['--fixture', deg, '--flag', join(dir, 'b.json'), '--poll-degraded', '7'])).timers).toEqual([7_000])
  })
  it('CLAUDE_CONFIG_DIR unset: the flag defaults to <home>/.claude', async () => {
    const home = tmpRoot('wt-service-watch-default-home-')
    await runDefaultFlag({}, home)
    expect(existsSync(join(home, '.claude', '.wt-service-degraded.json'))).toBe(true)
  })
  it('CLAUDE_CONFIG_DIR empty: same home default (||)', async () => {
    const home = tmpRoot('wt-service-watch-default-home-')
    await runDefaultFlag({ CLAUDE_CONFIG_DIR: '' }, home)
    expect(existsSync(join(home, '.claude', '.wt-service-degraded.json'))).toBe(true)
  })
  it('CLAUDE_CONFIG_DIR set: the flag goes to that directory', async () => {
    const home = tmpRoot('wt-service-watch-default-home-')
    const config = tmpRoot('wt-service-watch-config-')
    await runDefaultFlag({ CLAUDE_CONFIG_DIR: config }, home)
    expect(existsSync(join(config, '.wt-service-degraded.json'))).toBe(true)
    expect(existsSync(join(home, '.claude', '.wt-service-degraded.json'))).toBe(false)
  })
  it.each([[{}, false], [{ WT_SESSION_ROLE: '' }, false], [{ WT_SESSION_ROLE: 'principal' }, false], [{ WT_SESSION_ROLE: 'Relay' }, true]] as const)('WT_SESSION_ROLE %j → relay skip %s', async (env, relay) => {
    const dir = tmpRoot('wt-service-watch-role-')
    const r = await runOnce(['--fixture', writeFixture(dir, 'op.json', operationalPayload()), '--flag', join(dir, 'flag.json')], { ...env })
    expect(r.stdout.startsWith('SERVICE WATCH NOT ARMED')).toBe(relay)
  })
})

describe('service-flag and quota-cache: the clock boundaries', () => {
  const flagExpiringAt = (expiresAt: number) => {
    const flagPath = join(tmpRoot('wt-service-flag-edge-'), 'flag.json')
    writeFileSync(flagPath, JSON.stringify({ since: new Date(NOW).toISOString(), expiresAt: new Date(expiresAt).toISOString(), components: ['Claude Code'] }))
    return flagPath
  }
  it('a flag is live one millisecond before expiresAt and expired exactly at it', async () => {
    expect(await readDegraded(flagExpiringAt(NOW + 1))).toMatchObject({ components: ['Claude Code'] })
    expect(await readDegraded(flagExpiringAt(NOW))).toBe(false)
    expect(await readDegraded(flagExpiringAt(NOW + 1), () => NOW + 1)).toBe(false)
  })
  const cacheAged = (ageMs: number) => {
    const cachePath = join(tmpRoot('wt-quota-cache-edge-'), '.quota-cache.json')
    writeFileSync(cachePath, JSON.stringify({ at: NOW - ageMs, data: { configDir: TEST_OWN_CONFIG_DIR, five_hour: { pct: 1 } } }))
    return cachePath
  }
  it('a cache entry is fresh below the TTL, stale at it, and stale when stamped in the future', async () => {
    expect(await readQuotaCache(cacheAged(4_999), 5_000)).toMatchObject({ fresh: true, at: NOW - 4_999 })
    expect(await readQuotaCache(cacheAged(5_000), 5_000)).toMatchObject({ fresh: false })
    expect(await readQuotaCache(cacheAged(0), 5_000)).toMatchObject({ fresh: true })
    expect(await readQuotaCache(cacheAged(-1), 5_000)).toMatchObject({ fresh: false })
  })
  it('the default TTL is 300 s and a write stamps the clock', async () => {
    expect(await readQuotaCache(cacheAged(299_999))).toMatchObject({ fresh: true })
    expect(await readQuotaCache(cacheAged(300_000))).toMatchObject({ fresh: false })
    const cachePath = join(tmpRoot('wt-quota-cache-stamp-'), '.quota-cache.json')
    await writeQuotaCache(cachePath, { configDir: TEST_OWN_CONFIG_DIR, five_hour: { pct: 2 } }, TEST_OWN_CONFIG_DIR, () => NOW + 123)
    expect(JSON.parse(readFileSync(cachePath, 'utf8'))).toEqual({ at: NOW + 123, data: { configDir: TEST_OWN_CONFIG_DIR, five_hour: { pct: 2 } } })
  })
  it('the default flag path honours CLAUDE_CONFIG_DIR unset, empty and set', () => {
    const flagPathFor = (env: Record<string, string>) => libsFor({ env, home: '/fixture-home' })('service-flag.mjs').defaultFlagPath!()
    expect(flagPathFor({})).toBe(join('/fixture-home', '.claude/.wt-service-degraded.json'))
    expect(flagPathFor({ CLAUDE_CONFIG_DIR: '' })).toBe(join('/fixture-home', '.claude/.wt-service-degraded.json'))
    expect(flagPathFor({ CLAUDE_CONFIG_DIR: '/cfg' })).toBe(join('/cfg', '.wt-service-degraded.json'))
  })
})
