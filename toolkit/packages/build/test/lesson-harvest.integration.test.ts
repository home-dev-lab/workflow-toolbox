// integration: proves Node resolves the real harvester entry through a native filesystem symlink.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const SCRIPT = fileURLToPath(new URL('../../../../plugin/skills/lesson-harvest/scripts/harvest-lessons.mjs', import.meta.url))

it.skipIf(process.platform === 'win32')('prints the same manifest and exit status as the real path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wt-harvest-entry-'))
  try {
    const report = join(dir, 'report.md'), link = join(dir, 'harvest-lessons.mjs')
    writeFileSync(report, '# Report\n\n## Lessons for the memory\n\n- one lesson\n')
    symlinkSync(SCRIPT, link)
    const real = spawnSync(process.execPath, [SCRIPT, report, '--json'], { encoding: 'utf8' })
    const viaLink = spawnSync(process.execPath, [link, report, '--json'], { encoding: 'utf8' })
    expect(viaLink.stdout).toContain('"sectionFound":true')
    expect(viaLink.status).toBe(real.status)
    expect(viaLink.stdout).toBe(real.stdout)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
