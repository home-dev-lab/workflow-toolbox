// Integration: a cold SessionStart must snapshot the real manifest; scheduling latency is not its contract.

import { readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { mkdtempSync, privateRuntime } from './helpers/private-fs-cli.js'

const REAL_HOOK = fileURLToPath(new URL('../../../../plugin/bin/wt-hook-registration-drift-hook.mjs', import.meta.url))

function runHook(hookPath: string, payload: unknown, stateDir: string) {
  return privateRuntime(stateDir, {
    HOME: join(stateDir, 'home'), WT_HOOK_DRIFT_DIR: stateDir,
  }, `${JSON.stringify(payload)}\n`, [hookPath]).execute(hookPath)
}

describe('hook registration drift detector', () => {
  it('SessionStart snapshots the real manifest on a cold cache', () => {
    // Runs the REAL hook against the REAL plugin manifest (not the sandboxed fixture manifest
    // the other tests write) with a fresh empty state dir, proving a genuine cache miss.
    const stateDir = mkdtempSync(join(tmpdir(), 'wt-hook-drift-timing-'))
    try {
      const result = runHook(
        REAL_HOOK,
        { hook_event_name: 'SessionStart', session_id: 'timing-real' },
        stateDir,
      )
      expect(result.status).toBe(0)
      const snapshot = JSON.parse(readFileSync(join(stateDir, 'timing-real.json'), 'utf8'))
      const cached = JSON.parse(readFileSync(join(stateDir, 'manifest-cache.json'), 'utf8'))
      expect(snapshot.reportedAt).toBeNull()
      expect(snapshot.hooks.length).toBeGreaterThan(0)
      expect(snapshot.hooks).toEqual(cached.hooks)
      for (const entry of snapshot.hooks) expect(entry.abs).toBe(fileURLToPath(new URL(`../../../../plugin${entry.rel}`, import.meta.url)))
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})
