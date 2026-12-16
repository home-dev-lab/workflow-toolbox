import { describe, expect, it } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'
import { withoutRealDeps } from './helpers/no-real-deps.js'

const HELPER = new URL('../../../../plugin/bin/lib/session-role.mjs', import.meta.url)

function roleModule(env: Record<string, string> = {}) {
  return moduleSandbox({}, { process: { env } }).load(HELPER) as {
    sessionRole: (env?: Record<string, string>) => string
    relaySkipLine: (name: string, env?: Record<string, string>) => string | null
  }
}

function readRole(value: string | undefined): { role: string; line: string | null } {
  const env = value === undefined ? {} : { WT_SESSION_ROLE: value }
  return withoutRealDeps(() => {
    const { sessionRole, relaySkipLine } = roleModule()
    return { role: sessionRole(env), line: relaySkipLine('TEST WATCH', env) }
  })
}

describe('session role', () => {
  it.each([
    [undefined, 'principal'],
    ['relay', 'relay'],
    ['RELAY', 'relay'],
    [' relay ', 'relay'],
    ['principal', 'principal'],
    ['main', 'principal'],
    ['', 'principal'],
  ])('classifies %j as %s', (value, expected) => {
    expect(readRole(value).role).toBe(expected)
  })

  it('returns the exact relay skip line only for relay sessions', () => {
    expect(readRole('relay').line).toBe("TEST WATCH NOT ARMED: relay session (WT_SESSION_ROLE=relay) — this session only relays; it cannot act on this watcher's events")
    expect(readRole('principal').line).toBeNull()
  })

  it.each([undefined, '', 'relay'])('uses the module process environment when arguments are omitted (%j)', (value) => {
    withoutRealDeps(() => {
      const env = value === undefined ? {} : { WT_SESSION_ROLE: value }
      const { sessionRole, relaySkipLine } = roleModule(env)
      expect(sessionRole()).toBe(value === 'relay' ? 'relay' : 'principal')
      expect(relaySkipLine('TEST WATCH')).toBe(value === 'relay'
        ? "TEST WATCH NOT ARMED: relay session (WT_SESSION_ROLE=relay) — this session only relays; it cannot act on this watcher's events"
        : null)
    })
  })
})
