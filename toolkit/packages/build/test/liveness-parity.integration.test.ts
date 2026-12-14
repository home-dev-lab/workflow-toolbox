// Integration: compare real filesystem reads with the synthetic host at exact freshness boundaries.
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import * as memory from '../../../test-support/memory-files.js'
import { loadScriptModule, scriptContext } from '../../../test-support/async-script.js'
// @ts-expect-error Standalone plugin helper has no declaration surface.
import { worktreeRecentlyActive } from '../../../../plugin/bin/lib/liveness.mjs'

const script = fileURLToPath(new URL('../../../../plugin/bin/lib/liveness.mjs', import.meta.url))
const synthetic = loadScriptModule(script, scriptContext({}, [], () => {}, () => {})) as {
  worktreeRecentlyActive: (directory: string, since: number) => Promise<boolean | null>
}

it.each([-1, 0, 1])('preserves the real scan cutoff at mtime minus since = %i ms', async offset => {
  const root = mkdtempSync(join(tmpdir(), 'liveness-parity-'))
  const file = join(root, 'entry')
  const instant = 1_800_000_000_000
  memory.mkdirSync(root, { recursive: true })
  try {
    writeFileSync(file, 'content')
    memory.writeFileSync(file, 'content')
    utimesSync(file, instant / 1000, instant / 1000)
    memory.utimesSync(file, instant / 1000, instant / 1000)
    const real = await worktreeRecentlyActive(root, instant - offset)
    expect(real).toBe(offset >= 0)
    expect(await synthetic.worktreeRecentlyActive(root, instant - offset)).toBe(real)
  } finally { rmSync(root, { recursive: true, force: true }); memory.rmSync(root, { recursive: true, force: true }) }
})
