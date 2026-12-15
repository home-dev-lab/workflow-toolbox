import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isolatedModule } from './helpers/isolated-module.js'

type ProxyResult = { windows: Array<{ name: string }> }
type QuotaModule = {
  fetchProxyUsage: (options: Record<string, unknown>) => Promise<ProxyResult>,
  normalizeLegacyUsage: (input: unknown) => { windows: unknown[] },
  normalizeProxyUsage: (input: unknown) => { windows: unknown[] },
  resolveRoute: (env: Record<string, string>) => { route: string, reason?: string },
  windowLabel: (window: { name: string, minutes: number }) => string,
}
const timers = new Map<number, { callback: () => void, ms: number }>()
let timerId = 0
const { fetchProxyUsage, normalizeLegacyUsage, normalizeProxyUsage, resolveRoute, windowLabel } = await isolatedModule(
  new URL('../../../../plugin/bin/lib/quota-route.mjs', import.meta.url), {}, {
    URL, AbortController,
    setTimeout: (callback: () => void, ms: number) => { timers.set(++timerId, { callback, ms }); return timerId },
    clearTimeout: (id: number) => timers.delete(id),
  }) as QuotaModule

let status = 200
let body: unknown = {}
const base = 'http://quota.test'
const requests: Array<{ url: string, options: RequestInit }> = []
const CONTAINMENT_CEILING_MS = 30_000

beforeEach(() => {
  requests.length = 0
  expect(timers.size).toBe(0)
})
afterEach(() => {
  for (const request of requests) {
    expect(request.url).toBe(`${base}/v1/internal/selected-usage`)
    expect(request.options).toEqual({
      method: 'POST',
      headers: { authorization: 'Bearer gateway', 'content-type': 'application/json' },
      body: '{"session_id":"session","model":"gpt"}',
      signal: expect.any(AbortSignal),
    })
  }
  expect(timers.size).toBe(0)
})

async function fetchFixture(url: string, options: RequestInit) {
  requests.push({ url, options })
  return { status, json: async () => JSON.parse(JSON.stringify(body)) }
}

function usage(fetchImpl = fetchFixture, timeoutMs = CONTAINMENT_CEILING_MS) {
  return fetchProxyUsage({ base, token: 'gateway', sessionId: 'session', model: 'gpt', fetchImpl, timeoutMs })
}

describe('quota route resolution', () => {
  it('recognizes only direct Anthropic and explicitly configured proxy routes', () => {
    expect(resolveRoute({}).route).toBe('direct')
    expect(resolveRoute({ ANTHROPIC_BASE_URL: 'https://api.anthropic.com' }).route).toBe('direct')
    expect(resolveRoute({ ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: 'gateway', WT_QUOTA_PROXY_ORIGINS: base })).toMatchObject({ route: 'proxy', adapter: 'cli-proxy', base })
    expect(resolveRoute({ ANTHROPIC_BASE_URL: base, WT_QUOTA_PROXY_ORIGINS: base }).reason).toMatch(/no gateway key/)
    expect(resolveRoute({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000', ANTHROPIC_AUTH_TOKEN: 'other' }).route).toBe('unknown')
    expect(resolveRoute({ ANTHROPIC_BASE_URL: 'not a url' }).reason).toMatch(/not a URL/)
  })
})

function registerProxyWindowCases() {
  it('normalizes returned windows without inventing Claude windows', async () => {
    status = 200
    body = { family: 'codex', state: 'ok', windows: [{ name: 'primary', used_percent: 80, window_minutes: 10080, resets_at: null }] }
    const result = await usage()
    expect(normalizeProxyUsage(result).windows).toMatchObject([{ key: 'primary', label: '7d', pct: 80, minutes: 10080 }])
    expect(normalizeProxyUsage(result).windows).toHaveLength(1)
  })

  it('accepts zero or multiple returned windows exactly as supplied', async () => {
    status = 200
    body = { family: 'codex', state: 'ok', windows: [] }
    await expect(usage()).resolves.toMatchObject({ ok: true, windows: [] })
    body = { family: 'codex', state: 'ok', windows: [{ name: 'hourly', used_percent: 1, window_minutes: 60 }, { name: 'daily', used_percent: 2, window_minutes: 1440 }] }
    await expect(usage()).resolves.toMatchObject({ windows: [{ name: 'hourly' }, { name: 'daily' }] })
  })

  it('never renders a malformed used_percent as a figure (null, empty, numeric string, out of range)', async () => {
    // LOCK — measured by claude-mem-cc-1 on the private twin, 2026-09-09: Number(null) === 0 rendered as 0 %.
    status = 200
    for (const bad of [null, '', '15', -1, 101, undefined]) {
      body = { family: 'codex', state: 'ok', windows: [{ name: 'primary', used_percent: bad, window_minutes: 10080 }] }
      await expect(usage()).resolves.toMatchObject({ ok: false, reason: expect.stringMatching(/malformed used_percent/) })
    }
    body = { family: 'codex', state: 'ok', windows: [{ name: 'primary', used_percent: null, window_minutes: 300 }, { name: 'secondary', used_percent: 42, window_minutes: 10080 }] }
    await expect(usage()).resolves.toMatchObject({ ok: true, windows: [{ name: 'secondary', pct: 42 }] })
  })

}
function registerProxyFailureCases() {
  it.each([
    [200, { family: 'codex', state: 'unavailable' }, /provider usage unavailable/],
    [404, { state: 'unbound' }, /session not bound/],
    [409, { state: 'ambiguous' }, /several accounts/],
    [401, {}, /gateway key refused/],
    [400, {}, /bad request/],
  ])('fails closed for proxy result %s', async (nextStatus, nextBody, reason) => {
    status = nextStatus
    body = nextBody
    await expect(usage()).resolves.toMatchObject({ ok: false, reason: expect.stringMatching(reason) })
  })

  it('fails closed when the proxy is unreachable or times out', async () => {
    await expect(usage(async (url, options) => {
      requests.push({ url, options })
      throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })
    })).resolves.toEqual({ ok: false, family: null, reason: `${base} unreachable (ECONNREFUSED)` })
    const result = usage((url, options) => {
      requests.push({ url, options })
      return new Promise((_resolve, reject) => options.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))))
    }, 10)
    expect(requests.at(-1)?.options.signal?.aborted).toBe(false)
    expect([...timers.values()].map((timer) => timer.ms)).toEqual([10])
    for (const timer of timers.values()) timer.callback()
    await expect(result).resolves.toEqual({ ok: false, family: null, reason: `${base} no answer in 10 ms` })
    expect(requests.at(-1)?.options.signal?.aborted).toBe(true)
  })
}

describe('CLI Proxy selected usage', () => {
  registerProxyWindowCases()
  registerProxyFailureCases()
})

describe('window normalization', () => {
  it('converts legacy windows and derives labels from duration', () => {
    expect(normalizeLegacyUsage({ five_hour: { pct: 1, resets_at: null }, seven_day: { pct: 2, resets_at: null } }).windows).toMatchObject([{ key: 'five_hour', label: '5h' }, { key: 'seven_day', label: '7d' }])
    expect([windowLabel({ name: 'x', minutes: 300 }), windowLabel({ name: 'x', minutes: 10080 }), windowLabel({ name: 'x', minutes: 1440 }), windowLabel({ name: 'x', minutes: 90 })]).toEqual(['5h', '7d', '24h', '90min'])
  })
})
