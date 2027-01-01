// Integration: real OS processes are the purpose here — 24 concurrent writer processes prove the quota cache's tmp+rename is never observed torn, the standalone node:test regressions run as their own processes, and one real watcher spawns a real probe child (the spawn wiring the in-process unit file replaces with a double).
import { sampleConcurrentQuotaWrites } from '../../../test-support/quota-cache-sampling.mjs'
import { HOOK_SPAWN_TIMEOUT_MS, spawnSync as boundedSpawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, it, expect } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const QUOTA_WATCH = join(REPO_ROOT, 'plugin/bin/wt-quota-watch.mjs')
const QUOTA_CACHE_LIB = join(REPO_ROOT, 'plugin/bin/lib/quota-cache.mjs')
const CONTAINMENT_CEILING_MS = HOOK_SPAWN_TIMEOUT_MS
const CONTAINMENT_TEST_BUDGET_MS = CONTAINMENT_CEILING_MS * 5 + 5000
const TEST_OWN_CONFIG_DIR = '/test/own-config-dir'

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

function tmpRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

function registerQuotaCacheConcurrentCase() {
  it('concurrent writers never leave a torn/partial file readable', async () => {
    const dir = tmpRoot('wt-quota-cache-')
    const cachePath = join(dir, '.quota-cache.json')
    const WRITERS = 24
    // Seed a complete old reading: a missing destination is not a torn-file sample.
    writeFileSync(cachePath, JSON.stringify({ at: 0, data: { writer: 0, pad: 'x'.repeat(200) } }))
    const sampler = await sampleConcurrentQuotaWrites(cachePath, QUOTA_CACHE_LIB, TEST_OWN_CONFIG_DIR, WRITERS)
    expect(sampler.during, 'cache samples taken before all writers finish').toBeGreaterThan(0)
    for (const raw of sampler.samples) {
      const parsed = JSON.parse(raw)
      expect(typeof parsed.at).toBe('number')
      expect(typeof parsed.data.writer).toBe('number')
      expect(parsed.data.pad.length).toBe(200 + parsed.data.writer * 37)
      expect(parsed.data.pad).toBe('x'.repeat(200 + parsed.data.writer * 37))
    }

    // Final state: still a single, whole, valid reading from exactly one writer.
    const final = JSON.parse(readFileSync(cachePath, 'utf8'))
    expect(typeof final.data.writer).toBe('number')
    expect(final.data.writer).toBeGreaterThanOrEqual(0)
    expect(final.data.writer).toBeLessThan(WRITERS)
  }, CONTAINMENT_CEILING_MS + 5000)
}


// Card 1898619335555942069: its process-level regressions stay standalone `node --test` files; these
// runners put both under the gate (the window-state file had no runner before this merge). The
// completeness selftest was removed: its assertions live in quota-window-completeness.test.ts.
describe('wt-quota-watch.mjs: standalone window regressions under node --test', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it.each([
    fileURLToPath(new URL('./quota-watch-windows.selftest.mjs', import.meta.url)),
    fileURLToPath(new URL('./quota-window-state.selftest.mjs', import.meta.url)),
  ])('%s passes', (script) => {
    const result = boundedSpawnSync(process.execPath, ['--test', script], { encoding: 'utf8', timeout: 60_000 })
    expect(result.status, result.stdout + result.stderr).toBe(0)
  })
})


describe('quota-cache: fail-open on anything but a fresh, structurally valid reading', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  registerQuotaCacheConcurrentCase()
})

describe('wt-quota-watch.mjs: the real watcher spawns its real probe child', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  it('a live probe child refills the shared cache in the format the per-turn hook reads', async () => {
    const cfg = tmpRoot('wt-quota-watch-wiring-')
    mkdirSync(join(cfg, 'scripts'), { recursive: true })
    writeFileSync(join(cfg, 'scripts', 'quota-usage.mjs'), "process.stdout.write(JSON.stringify({ configDir: process.env.CLAUDE_CONFIG_DIR, five_hour: { pct: 99, reset_local: '12:00' }, seven_day: { pct: 5, reset_local: 'sam. 01/08 00:00' } }))\n")
    writeFileSync(join(cfg, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'quota-fixture-account' } }))
    const env: Record<string, string | undefined> = { ...process.env, CLAUDE_CONFIG_DIR: cfg, WT_QUOTA_WATCH_TEST_MAX_CYCLES: '1', WT_QUOTA_WATCH_TEST_SLEEP_LOG: join(cfg, 'sleeps.log') }
    const res = boundedSpawnSync(process.execPath, [QUOTA_WATCH, '--poll', '5', '--timeout', '1'], { encoding: 'utf8', env })
    expect(res.status, res.stderr).toBe(0)
    expect(res.stdout).toContain('5h 99%')
    expect(JSON.parse(readFileSync(join(cfg, '.quota-cache.json'), 'utf8')).data.five_hour.pct).toBe(99)
  })
})
