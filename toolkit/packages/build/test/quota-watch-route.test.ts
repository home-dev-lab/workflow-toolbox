import * as path from 'node:path'
import { FixtureMap } from '../../../test-support/fixture-paths.mjs'
import * as url from 'node:url'
import * as crypto from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { isolatedModule } from './helpers/isolated-module.js'
import { moduleSandbox } from './helpers/module-sandbox.js'
// @ts-expect-error runtime module
import * as backoff from '../../../../plugin/bin/lib/quota-backoff.mjs'
// @ts-expect-error runtime module
import * as tolerance from '../../../../plugin/bin/lib/quota-cache-tolerance.mjs'
import * as completeness from '../../../../plugin/bin/lib/quota-window-completeness.mjs'
// @ts-expect-error runtime module
import * as drop from '../../../../plugin/bin/lib/quota-drop.mjs'
// @ts-expect-error runtime module
import * as role from '../../../../plugin/bin/lib/session-role.mjs'

const WATCH = new URL('../../../../plugin/bin/wt-quota-watch.mjs', import.meta.url)
const ROUTE = new URL('../../../../plugin/bin/lib/quota-route.mjs', import.meta.url)
const base = 'http://quota.test'
const instant = 1_800_000_000_000
type Reading = { family: string, state: string, windows: Array<{ name: string, used_percent: number, window_minutes: number, resets_at: string | null }> }
let responses: Reading[] = []
const requestTrail = () => 'scripted selected-usage requests'

class FixedDate extends Date {
  constructor(value: string | number = instant) { super(value) }
  static override now() { return instant }
  override toLocaleTimeString() { return '12:00' }
  override toLocaleDateString() { return 'fixture date' }
}

function reading(pct: number, reset: string | null = null): Reading {
  return { family: 'codex', state: 'ok', windows: [{ name: 'primary', used_percent: pct, window_minutes: 10080, resets_at: reset }] }
}

function fixture(env: Record<string, string>) {
  const config = '/fixture/config'
  const files = new FixtureMap<string | number, string>([
    [path.join(config, '.quota-cache.json'), 'untouched'],
    [path.join(config, 'projects', '-fixture-project', 'session.jsonl'), '{"type":"assistant","message":{"model":"gpt-test"}}\n'],
  ])
  const writes: Array<[string | number, string]> = []
  let stdout = ''
  const write = (file: string | number, text: string) => { writes.push([file, text]); files.set(file, text) }
  const fs = {
    existsSync: (file: string) => /[/\\]wt-quota-probe\.mjs$/.test(file),
    readFileSync: (file: string | number, encoding: string) => {
      expect(encoding).toBe('utf8')
      if (!files.has(file)) throw Object.assign(new Error('absent fixture'), { code: 'ENOENT' })
      return files.get(file)!
    },
    writeFileSync: write,
    appendFileSync: (file: string, text: string) => write(file, (files.get(file) ?? '') + text),
    writeSync: (fd: number, text: string) => { expect(fd).toBe(1); stdout += text },
  }
  const process = { env: { CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_SESSION_ID: 'session', WT_SESSION_CONFIG_DIR_SET: '1',
    WT_QUOTA_WATCH_TEST_MAX_CYCLES: '2', WT_QUOTA_WATCH_TEST_SLEEP_LOG: '/fixture/sleep.log', WT_QUOTA_WATCH_ALLOW_DUPLICATE: '1', ...env },
  argv: ['node', url.fileURLToPath(WATCH), '--poll', '5', '--timeout', '3'], pid: 123,
  cwd: () => '/fixture/project', stdout: { write: (text: string) => { stdout += text }, on() {} },
  exit: (status: number) => { throw Object.assign(new Error('exit'), { status }) } }
  return { config, files, writes, fs, process, stdout: () => stdout }
}

function transport(requests: unknown[], queue: Reading[]) {
  return async (address: string, options: RequestInit) => {
    requests.push([address, options.method, options.headers, options.body])
    expect(options.signal).toBeInstanceOf(AbortSignal)
    if (address.startsWith('http://127.0.0.1:1/')) throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })
    const body = queue.shift()
    expect(body, 'every request must have a scripted response').toBeDefined()
    return { status: 200, json: async () => body }
  }
}

async function run(env: Record<string, string>, paths = path) {
  const f = fixture(env), requests: unknown[] = [], sleeps: number[] = []
  const globals = { process: f.process, Date: FixedDate, Buffer, AbortController, URL,
    setTimeout: (callback: () => void, ms: number) => { expect(ms).toBe(0); sleeps.push(ms); queueMicrotask(callback) },
    clearTimeout() {} }
  const route = await isolatedModule(ROUTE, {}, { ...globals,
    setTimeout: (_callback: () => void, ms: number) => { expect(ms).toBe(8000); return 1 },
    fetch: transport(requests, [...responses]) })
  const imports = {
    'node:child_process': { spawn: () => { throw new Error('proxy must not spawn a probe') } },
    './lib/host/process-signal-boundary.mjs': { retainProcessOwner: () => { throw new Error('no instance fixture') } },
    'node:fs': f.fs, 'node:crypto': crypto, 'node:url': url, 'node:path': paths, 'node:os': { homedir: () => '/fixture/home' },
    './lib/quota-cache.mjs': {}, './lib/quota-backoff.mjs': backoff, './lib/quota-cache-tolerance.mjs': tolerance,
    './lib/quota-window-completeness.mjs': completeness, './lib/quota-drop.mjs': drop,
    './lib/cli-help.mjs': { handleHelpFlag: (argv: string[]) => expect(argv).toEqual(['--poll', '5', '--timeout', '3']) },
    './lib/quota-route.mjs': route, './lib/session-role.mjs': { relaySkipLine: (name: string) => role.relaySkipLine(name, f.process.env) },
    './lib/transcript-read.mjs': transcriptReader(f),
  }
  let status = 0
  try { await isolatedModule(WATCH, imports, globals) } catch (error) { status = (error as { status: number }).status; if (status === undefined) throw error }
  for (const request of requests) expect(request).toEqual([`${env.ANTHROPIC_BASE_URL}/v1/internal/selected-usage`, 'POST',
    { authorization: 'Bearer gateway', 'content-type': 'application/json' }, '{"session_id":"session","model":"gpt-test"}'])
  expect(f.writes.some(([file]) => String(file).includes('.quota-cache'))).toBe(false)
  if (env.WT_SESSION_ROLE !== 'relay') expect(f.files.get('/fixture/sleep.log')?.trim().split('\n')).toHaveLength(2)
  return { result: { stdout: f.stdout(), status }, cache: f.files.get(path.join(f.config, '.quota-cache.json')), writes: f.writes, requests, sleeps }
}

function transcriptReader(f: ReturnType<typeof fixture>) {
  let bytes = Buffer.alloc(0)
  const fs = { ...f.fs,
    openSync: (file: string) => { bytes = Buffer.from(f.files.get(file)!); return 1 },
    fstatSync: () => ({ size: bytes.length }), closeSync: () => {},
    readSync: (_fd: number, target: Buffer, offset: number, length: number, position: number) => {
      expect(length).toBeLessThanOrEqual(4 * 64 * 1024)
      return bytes.copy(target, offset, position, position + length)
    },
  }
  return moduleSandbox({ 'node:fs': fs }, {}).load(new URL('../../../../plugin/bin/lib/transcript-read.mjs', import.meta.url))
}

describe.sequential.each([['native', path], ['win32', path.win32]] as const)('wt-quota-watch proxy route (%s)', (_name, paths) => {
  it('relay sessions print the skip line and leave the config state untouched', async () => {
    const { result, writes, requests } = await run({ WT_SESSION_ROLE: 'relay' }, paths)
    expect(result.status).toBe(0)
    expect(result.stdout).toBe("QUOTA WATCH NOT ARMED: relay session (WT_SESSION_ROLE=relay) — this session only relays; it cannot act on this watcher's events\n")
    expect(writes).toEqual([])
    expect(requests).toEqual([])
  })

  it('names the proxy family and emits only its 7d threshold crossing', async () => {
    responses = [reading(10), reading(80)]
    const { result, requests } = await run({ ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: 'gateway', WT_QUOTA_PROXY_ORIGINS: base }, paths)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(`route=proxy ${base} family=codex`)
    expect(result.stdout, requestTrail()).toContain('QUOTA codex 7d: 80%')
    expect(result.stdout).not.toMatch(/^QUOTA \S+ 5h:/m)
    expect(requests).toHaveLength(2)
  })

  registerDropCases(paths)
  registerDegradedCases(paths)
})

function registerDropCases(paths = path) {
  it('a drop before the previously reported reset time is a DROP with the reset unverified', async () => {
    responses = [reading(42, new Date(instant + 5 * 86400000).toISOString()), reading(32, new Date(instant + 7 * 86400000).toISOString())]
    const { result } = await run({ ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: 'gateway', WT_QUOTA_PROXY_ORIGINS: base }, paths)
    expect(result.status).toBe(0)
    expect(result.stdout, requestTrail()).toContain('QUOTA DROP codex 7d: 32% (was 42%) — reset unverified')
    expect(result.stdout).toContain('capacity not asserted')
    expect(result.stdout).not.toContain('QUOTA RESET')
  })
}

function registerDegradedCases(paths = path) {
  it('a drop once the previously reported reset time has passed is still a DROP on the proxy route (no identity signal)', async () => {
    responses = [reading(90, new Date(instant - 60000).toISOString()), reading(3, new Date(instant + 7 * 86400000).toISOString())]
    const { result } = await run({ ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: 'gateway', WT_QUOTA_PROXY_ORIGINS: base }, paths)
    expect(result.status).toBe(0)
    expect(result.stdout, requestTrail()).toContain('QUOTA DROP codex 7d: 3% (was 90%) — reset likely but unverified: past the reported reset time')
    expect(result.stdout).toContain('source continuity not verified on this route')
    expect(result.stdout).not.toContain('QUOTA RESET')
  })

  it('stays alive and explicitly degraded for an unknown route', async () => {
    const { result, requests } = await run({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000', ANTHROPIC_AUTH_TOKEN: 'other' }, paths)
    expect(result.stdout).toContain('QUOTA WATCH DEGRADED: route http://127.0.0.1:4000 has no quota source')
    expect(result.stdout).not.toMatch(/QUOTA (claude|codex) /)
    expect(requests).toEqual([])
  })

  it('degrades when the proxy is down and does not write the Claude cache', async () => {
    const { result, cache, requests } = await run({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', ANTHROPIC_AUTH_TOKEN: 'gateway', WT_QUOTA_PROXY_ORIGINS: 'http://127.0.0.1:1' }, paths)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('QUOTA WATCH DEGRADED: http://127.0.0.1:1 unreachable')
    expect(result.stdout).not.toContain('probe returned')
    expect(cache).toBe('untouched')
    expect(requests).toHaveLength(2)
  })
}
