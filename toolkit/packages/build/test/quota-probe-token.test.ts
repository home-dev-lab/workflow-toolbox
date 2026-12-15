import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { quotaCli } from './helpers/private-quota-cli.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture(withCredentials = true) {
  const root = mkdtempSync(join(tmpdir(), 'wt-quota-token-'))
  roots.push(root)
  const config = join(root, 'config')
  mkdirSync(config)
  if (withCredentials) writeFileSync(join(config, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'saved credential' } }))
  return config
}

function run(config: string, mode: string, token: string | undefined = 'session credential') {
  return quotaCli('wt-quota-probe.mjs', { home: config,
    env: { CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_OAUTH_TOKEN: token },
    fetch: (endpoint, options) => {
      expect(endpoint).toBe('https://api.anthropic.com/api/oauth/usage')
      const session = options.headers.Authorization === 'Bearer session credential'
      expect(options.headers).toEqual({ Authorization: session ? 'Bearer session credential' : 'Bearer saved credential',
        'anthropic-beta': 'oauth-2025-04-20', 'Content-Type': 'application/json' })
      return { ok: !(mode === 'refuse-session' && session), status: mode === 'refuse-session' && session ? 401 : 200,
        json: () => ({ five_hour: { utilization: session ? 7 : 42 }, seven_day: { utilization: session ? 9 : 84 } }) }
    },
  })
}

describe('quota probe session token', () => {
  it('emits the hashed session account key without exposing the token', () => {
    const result = run(fixture(false), 'accept-session')
    expect(JSON.parse(result.stdout).accountKey).toBe('token-679711faa3bf')
    expect(result.stdout).not.toContain('session credential')
  })
  it('emits login for saved credentials', () => {
    const result = run(fixture(), 'accept-session', '')
    expect(JSON.parse(result.stdout).accountKey).toBe('login')
  })
  it('uses CLAUDE_CODE_OAUTH_TOKEN even when no credentials file exists', () => {
    const result = run(fixture(false), 'accept-session')
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ five_hour: { pct: 7 }, seven_day: { pct: 9 } })
  })
  it('reports a refused session token instead of falling back to another account', () => {
    const result = run(fixture(), 'refuse-session')
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('usage endpoint failed: HTTP 401')
    expect(result.stdout).toBe('')
    expect(`${result.stdout}${result.stderr}`).not.toContain('session credential')
  })
})

describe('quota probe private-home defaults', () => {
  it.each([undefined, ''])('uses its original HOME fallback for config=%s and an absent token', (config) => {
    const home = fixture(false)
    const dir = join(home, '.claude')
    mkdirSync(dir)
    writeFileSync(join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'home credential' } }))
    const result = quotaCli('wt-quota-probe.mjs', { home,
      env: { CLAUDE_CONFIG_DIR: config },
      fetch: (_endpoint, options) => {
        expect(options.headers.Authorization).toBe('Bearer home credential')
        return { ok: true, json: () => ({ seven_day: { utilization: 31 } }) }
      },
    })
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ configDir: dir, accountKey: 'login', quota_model: 'subscription',
      five_hour: { pct: null, resets_at: null }, seven_day: { pct: 31, resets_at: null, severity: null }, weekly_scoped: [] })
  })
})
