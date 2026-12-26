import { describe, it, expect, vi } from 'vitest'

// Importing the pure policy must not start esbuild or read an entry file.
vi.mock('esbuild', () => ({ build: () => { throw new Error('unexpected compiler dependency') } }))
vi.mock('node:fs/promises', () => ({ readFile: () => { throw new Error('unexpected filesystem dependency') } }))
import { sizeWarnings } from '../src/bundle.js'

describe('sizeWarnings — size policy boundary tests', () => {
  const WARN_THRESHOLD = 400 * 1024   // 409600
  const ERROR_THRESHOLD = 524288       // MAX_WORKFLOW_BYTES

  it('returns no warning/error for normal-sized artifacts', () => {
    const result = sizeWarnings(1000)
    expect(result.warning).toBeUndefined()
    expect(result.error).toBeUndefined()
  })

  it('returns no warning at exactly WARN_THRESHOLD - 1', () => {
    const result = sizeWarnings(WARN_THRESHOLD - 1)
    expect(result.warning).toBeUndefined()
    expect(result.error).toBeUndefined()
  })

  it('returns a warning at exactly WARN_THRESHOLD', () => {
    const result = sizeWarnings(WARN_THRESHOLD)
    expect(result.warning).toBeDefined()
    expect(result.error).toBeUndefined()
  })

  it('returns a warning at WARN_THRESHOLD + 1', () => {
    const result = sizeWarnings(WARN_THRESHOLD + 1)
    expect(result.warning).toBeDefined()
    expect(result.error).toBeUndefined()
  })

  it('returns no error at exactly ERROR_THRESHOLD - 1', () => {
    const result = sizeWarnings(ERROR_THRESHOLD - 1)
    expect(result.error).toBeUndefined()
  })

  it('returns an error at exactly ERROR_THRESHOLD', () => {
    const result = sizeWarnings(ERROR_THRESHOLD)
    expect(result.error).toBeDefined()
  })

  it('returns an error at ERROR_THRESHOLD + 1', () => {
    const result = sizeWarnings(ERROR_THRESHOLD + 1)
    expect(result.error).toBeDefined()
  })

  it('error message explains why (runtime silently excludes oversized)', () => {
    const result = sizeWarnings(ERROR_THRESHOLD + 100)
    expect(result.error).toMatch(/runtime|registry|disappears|silent/i)
  })

  it('warning message names the mitigation levers', () => {
    const result = sizeWarnings(WARN_THRESHOLD + 1)
    expect(result.warning).toMatch(/args|disk|split|minify/i)
  })
})
