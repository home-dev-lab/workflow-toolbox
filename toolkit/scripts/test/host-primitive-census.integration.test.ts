import { readFileSync, readdirSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { checkHostPrimitives, hostPrimitiveCounts, loadHostPrimitiveAllowList } from '../host-primitive-census.mjs'

vi.mock('../git-ignored-inputs.mjs', async (original) => ({
  ...await original<typeof import('../git-ignored-inputs.mjs')>(),
  listGitIgnoredPaths: () => ({ status: 'listed', paths: [] }),
}))
const TOOLKIT_ROOT = resolve(import.meta.dirname, '../..')
const PLUGIN_ROOT = resolve(TOOLKIT_ROOT, '../plugin')

it('rejects raw argv entry guards in plugin bin modules', () => {
  const rawEntryGuard = /import\.meta\.url\s*===\s*pathToFileURL\([^)]*(?:argv|invokedPath)|path\.resolve\(process\.argv\[1\]\)\s*===\s*fileURLToPath\(import\.meta\.url\)/
  const binSources = readdirSync(join(PLUGIN_ROOT, 'bin'), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.mjs'))
    .map((entry) => ({ file: `bin/${entry.name}`, source: readFileSync(join(PLUGIN_ROOT, 'bin', entry.name), 'utf8') }))
  expect(binSources.filter(({ source }) => rawEntryGuard.test(source)).map(({ file }) => file)).toEqual([])
})

describe('shipped host primitive declarations and quality gate', () => {
  it('pins each declared file and primitive to the tree that ships', () => {
    const allowance = loadHostPrimitiveAllowList()
    const result = checkHostPrimitives(PLUGIN_ROOT, allowance)
    expect(result.violations).toEqual([])
    expect(hostPrimitiveCounts(result.findings)).toEqual(allowance)
  }, 60_000)

  it('is a distinct quality gate rather than part of ordinary lint', () => {
    const manifest = JSON.parse(readFileSync(join(TOOLKIT_ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>
    }
    expect(manifest.scripts['quality:host']).toBe('node scripts/with-suite-lease.mjs --unleased-when-disabled --static -- node scripts/host-primitive-census.mjs')
    expect(manifest.scripts.quality).toContain('script-gates.mjs quality')
    expect(readFileSync(join(TOOLKIT_ROOT, 'scripts/script-gates.mjs'), 'utf8')).toContain("'quality:host'")
    expect(manifest.scripts.lint).not.toContain('host-primitive-census')
  })
})
