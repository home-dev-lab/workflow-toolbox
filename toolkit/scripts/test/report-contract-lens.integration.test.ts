// Integration: real symlink canonicalization must activate the TypeScript CLI entrypoint.
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const FIXTURES = fileURLToPath(new URL('./fixtures', import.meta.url))
const TOOLKIT_ROOT = fileURLToPath(new URL('../..', import.meta.url))

// argv[1] retains the link while import.meta.url names the canonical source.
describe('report-contract-lens - CLI entry through a symlink', () => {
  const roots: string[] = []
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  it.skipIf(process.platform === 'win32')('prints its contract when launched through a symlinked path', () => {
    const root = mkdtempSync(join(tmpdir(), 'report-lens-symlink-'))
    roots.push(root)
    const link = join(root, 'lens-link.ts')
    symlinkSync(join(TOOLKIT_ROOT, 'scripts', 'report-contract-lens.ts'), link)
    const tsx = join(TOOLKIT_ROOT, 'node_modules', '.bin', 'tsx')
    const result = spawnSync(tsx, [link, join(FIXTURES, 'sample-compliant.md')], { cwd: TOOLKIT_ROOT, encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toMatch(/^BLOCKING FINDINGS: none$/m)
    expect(result.stdout).toContain('RESULT: PASS (exit 0)')
  })
})
