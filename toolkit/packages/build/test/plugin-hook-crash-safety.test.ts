import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Starting every hook as a real process is plugin-hook-crash-safety.integration.test.ts; these cases
// only read the committed plugin/bin directory and hook sources.
const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const BIN_DIR = join(REPO_ROOT, 'plugin', 'bin')

// Discover the shipped set by reading the directory, NOT by shelling out to a glob.
function discoverHookNames(): string[] {
  return readdirSync(BIN_DIR).filter((name) => name.endsWith('-hook.mjs')).sort()
}

function sourceUsesFailOpenTrace(name: string): boolean {
  const source = readFileSync(join(BIN_DIR, name), 'utf8')
  return source.includes('runFailOpenHook(') || source.includes('runFailOpenHookAsync(') || source.includes('FAILED OPEN')
}

describe('plugin hook crash safety', () => {
  const hookNames = discoverHookNames()

  it('discovers the shipped hook set by glob, and the match set is non-empty', () => {
    expect(hookNames.length).toBeGreaterThan(0)
    for (const name of hookNames) expect(existsSync(join(BIN_DIR, name))).toBe(true)
  })
})

// The fail-open family as shipped when each hook got its own test; it may grow, never shrink.
const FAIL_OPEN_BASE_COUNT = 58
describe('fail-open hook traces', () => {
  const failOpenHooks = discoverHookNames().filter(sourceUsesFailOpenTrace)

  it('the fail-open family is non-empty and no smaller than when it was split per hook', () => {
    expect(failOpenHooks.length).toBeGreaterThanOrEqual(FAIL_OPEN_BASE_COUNT)
  })
})
