// Repository-source contract: all filesystem reads are committed inputs resolved from this test, never machine state.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const PLUGIN_ROOT = join(ROOT, 'plugin')

// One accumulator through the recursion, in the same depth-first order: every path stays rooted at PLUGIN_ROOT.
function productionModules(dir: string, files: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const candidate = join(dir, name)
    if (statSync(candidate).isDirectory()) productionModules(candidate, files)
    else if (name.endsWith('.mjs')) files.push(candidate)
  }
  return files
}

describe('plugin usage manifest', () => {
  it('declares every WT_*_TEST_* production control exactly once, one name per entry', () => {
    const manifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'usage-manifest.json'), 'utf8')) as {
      env: Array<{ name: string }>
    }
    const declaredEntries = manifest.env.filter(({ name }) => /^WT_[A-Z0-9_]*_TEST_[A-Z0-9_]*$/.test(name))
    const declared = declaredEntries.map(({ name }) => name).sort()
    const modules = productionModules(join(PLUGIN_ROOT, 'bin'))
    const names = modules.flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/\bWT_[A-Z0-9_]*_TEST_[A-Z0-9_]*\b/g)].map((match) => match[0]),
    )
    const used = [...new Set(names)].sort()

    expect(new Set(declared).size).toBe(declared.length)
    expect(declared).toEqual(used)
  })
})
