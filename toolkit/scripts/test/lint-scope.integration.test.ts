// Integration: checks the real Git inventory and ESLint coverage of committed source areas.
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
// @ts-expect-error -- plain .mjs script without declarations
import { classifyTrackedFiles, globToRegExp, makeIsLinted } from '../lint-scope.mjs'
// @ts-expect-error -- plain .mjs config without declarations
import { LINT_SCOPE_EXCLUSIONS } from '../../eslint.config.mjs'

const ROOT = fileURLToPath(new URL('../../..', import.meta.url))
type Exclusion = { glob: string; reason: string }

function trackedFiles(): string[] {
  const result = spawnSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
  if (result.error || result.status !== 0) throw result.error ?? new Error(result.stderr)
  return result.stdout.split('\0').filter(Boolean)
}

describe('committed lint coverage', () => {
  it('has no escaped source on the git-tracked real tree', async () => {
    const result = await classifyTrackedFiles(trackedFiles(), makeIsLinted(ROOT), LINT_SCOPE_EXCLUSIONS)
    expect(result.escaped, `Tracked sources escaped all gates:\n${result.escaped.join('\n')}`).toEqual([])
    expect(result.covered).toContain('plugin/hooks/snapshot-cli')
    expect(result.covered).toContain('toolkit/.dependency-cruiser.cjs')
  })

  it('has no dead or unjustified exclusion', () => {
    const files = trackedFiles()
    for (const entry of LINT_SCOPE_EXCLUSIONS as Exclusion[]) {
      expect(entry.reason.trim(), entry.glob).not.toBe('')
      expect(files.some((file) => globToRegExp(entry.glob).test(file)), entry.glob).toBe(true)
    }
  })
})
