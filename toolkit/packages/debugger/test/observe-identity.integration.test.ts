// Integration: verifies the real kernel's process liveness and boot/start identity probes.
import { expect, it } from 'vitest'
import { readBootId, readProcStartStamp, pidAlive, pidIdentityMatches, pidState } from '../src/observe-identity.js'

it('reads the current identity and rejects missing, stale, and unknown identities', () => {
  const bootId = readBootId()
  const start = readProcStartStamp(process.pid)
  expect(bootId).toBeTruthy()
  expect(start).toEqual(expect.any(Number))
  expect(readProcStartStamp(2_147_483_647)).toBeNull()
  expect(pidAlive(process.pid)).toBe(true)
  expect(pidAlive(2_147_483_647)).toBe(false)
  const current = {
    pid: process.pid, port: 1, configDir: '/synthetic/config', bootId, procStartTicks: start,
    startedAt: '2026-01-01T00:00:00.000Z', sources: ['/synthetic/config'],
  }
  expect(pidIdentityMatches(current)).toBe(true)
  expect(pidIdentityMatches({ ...current, bootId: null })).toBe(false)
  expect(pidIdentityMatches({ ...current, bootId: 'stale' })).toBe(false)
  expect(pidState(current)).toEqual({ alive: true, idMatch: true })
  expect(pidState(null)).toEqual({ alive: false, idMatch: false })
})
