// Integration: the ReDoS regression measures actual matcher execution against the real monotonic clock.
import { expect, it } from 'vitest'
import { DELEGATION_EXPECTATIONS, isExternalCliCommand } from '../src/external-delegation.js'

const OPENCODE = DELEGATION_EXPECTATIONS.find((entry) => entry.id === 'opencode')!

function matchMs(command: string): number {
  let best = Infinity
  for (let attempt = 0; attempt < 3; attempt++) {
    const start = performance.now()
    isExternalCliCommand(command, OPENCODE)
    const duration = performance.now() - start
    if (duration < best) best = duration
  }
  return best
}

it.each([
  ['200KB opencode without run', 'BIN=/home/x/.opencode/bin/opencode\n' + 'x'.repeat(200_000)],
  ['40K repeated BIN assignments', 'BIN=/x/opencode\n'.repeat(2_500)],
])('bounds actual execution below 50ms for %s', (_label, command) => {
  expect(isExternalCliCommand(command, OPENCODE)).toBe(false)
  expect(matchMs(command)).toBeLessThan(50)
})
