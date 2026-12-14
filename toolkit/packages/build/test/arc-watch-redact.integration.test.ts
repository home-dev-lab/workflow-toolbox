// Integration: native RegExp backtracking is measured against the original wall-clock bounds.
import { expect, it } from 'vitest'
import { loadRedact } from './helpers/arc-redact.js'

const redact = loadRedact()

it('finishes a 50 000-character run with no alphanumeric in under 50 ms', () => {
  const line = '-'.repeat(50_000)
  const started = performance.now()
  const result = redact(line)
  const elapsed = performance.now() - started
  expect(result).toBe(line)
  expect(elapsed).toBeLessThan(50)
})

it('finishes a keyword followed by 50 000 blanks in under 50 ms', () => {
  const line = 'token' + ' '.repeat(49_995)
  const started = performance.now()
  const result = redact(line)
  const elapsed = performance.now() - started
  expect(result).toBe(line)
  expect(elapsed).toBeLessThan(50)
})
