// Integration: the plugin's native test runner and the current account's home-path privacy scan are the contracts under test.
import { describe, expect, it } from 'vitest'
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const PLUGIN = join(ROOT, 'plugins/wt-deep-search')

function* files(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* files(path)
    else if (entry.isFile()) yield path
  }
}

describe('native shipped deep-search contracts', () => {
  it('its own test suite passes', () => {
    const run = spawnSync(process.execPath, ['--test'], { cwd: PLUGIN, encoding: 'utf8' })
    expect(run.status, `${run.stdout}\n${run.stderr}`.slice(-12_000)).toBe(0)
  })

  it('contains no machine-specific home path or private 19-digit identifier', () => {
    const home = homedir()
    const hits: string[] = []
    for (const file of files(PLUGIN)) {
      const text = readFileSync(file, 'utf8')
      if (text.includes(home) || /(?<!\d)\d{19}(?!\d)/.test(text)) hits.push(relative(ROOT, file))
    }
    expect(hits).toEqual([])
  })
})
