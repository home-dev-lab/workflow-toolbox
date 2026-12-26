// Integration: real symlink canonicalization must activate the shipped CLI entrypoints.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = fileURLToPath(new URL('../../..', import.meta.url))

describe('linked lint gate entrypoints', () => {
  it.each(['lint-scope.mjs', 'lint-gate.mjs', 'quality-root-gate.mjs'])('runs %s through a linked entrypoint', (script) => {
    const root = mkdtempSync(join(tmpdir(), 'wt-linked-gate-'))
    // A directory junction needs no Windows symlink privilege; argv still differs from the canonical file.
    const link = join(root, 'scripts')
    try {
      symlinkSync(join(ROOT, 'toolkit/scripts'), link, process.platform === 'win32' ? 'junction' : 'dir')
      const result = spawnSync(process.execPath, [join(link, script), '--help'], { encoding: 'utf8', timeout: 120_000 })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout, `${script}: linked entrypoint silently did nothing`).toContain(`usage: ${script}`)
    } finally {
      unlinkSync(link)
      rmSync(root, { recursive: true, force: true })
    }
  }, 120_000)
})
