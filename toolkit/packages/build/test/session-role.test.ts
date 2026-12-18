import { inProcessCli } from './helpers/in-process-cli.mjs'
import { describe, expect, it } from 'vitest'

const HELPER = new URL('../../../../plugin/bin/lib/session-role.mjs', import.meta.url)

function readRole(value: string | undefined): { role: string; line: string | null } {
  const env = value === undefined ? {} : { WT_SESSION_ROLE: value }
  const { exports } = inProcessCli(HELPER, { modules: {}, env })
  return { role: exports.sessionRole!(env) as string,
    line: exports.relaySkipLine!('TEST WATCH', env) as string | null }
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
})

it('uses the private process environment when either environment argument is omitted', () => {
  const { exports } = inProcessCli(HELPER, { modules: {}, env: { WT_SESSION_ROLE: 'RELAY' } })
  expect(exports.sessionRole!()).toBe('relay')
  expect(exports.relaySkipLine!('DEFAULT')).toBe("DEFAULT NOT ARMED: relay session (WT_SESSION_ROLE=relay) — this session only relays; it cannot act on this watcher's events")
})

it.each([undefined, '', 'principal'])('omitted arguments preserve the principal fallback for %j', (value) => {
  const env = value === undefined ? {} : { WT_SESSION_ROLE: value }
  const { exports } = inProcessCli(HELPER, { modules: {}, env })
  expect(exports.sessionRole!()).toBe('principal')
  expect(exports.relaySkipLine!('DEFAULT')).toBeNull()
})
