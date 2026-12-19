import type { spawnSync } from 'node:child_process'
import { expect } from 'vitest'

/** A node --test run passes only with exit 0, at least one pass and zero skips. */
export function requirePasses(result: ReturnType<typeof spawnSync>) {
  expect(result.error).toBeUndefined()
  expect(result.status, String(result.stdout) + result.stderr).toBe(0)
  expect(String(result.stdout)).toMatch(/(?:^|\n)[^\n]*\bpass [1-9]\d*(?:\r?\n|$)/)
  expect(String(result.stdout)).toMatch(/(?:^|\n)[^\n]*\bskipped 0(?:\r?\n|$)/)
}
