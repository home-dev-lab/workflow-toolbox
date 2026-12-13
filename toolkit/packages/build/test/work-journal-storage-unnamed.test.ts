import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { repositoryFiles } from './helpers/repository-files.js'

const root = resolve(import.meta.dirname, '../../../..')
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import * as paths from '../../../../plugin/bin/lib/work-journal-paths.mjs'
describe('journal storage is unnamed on lane-readable surfaces', () => {
  it('covers existing project instructions, lane skill and agent templates, and scans future surfaces by construction', () => {
    expect(typeof paths.STORE_LEAF).toBe('string')
    expect(typeof paths.ARCHIVE_LEAF).toBe('string')
    const files = repositoryFiles(root)
    for (const surface of ['CLAUDE.md', 'plugin/skills/external-lane/SKILL.md', 'plugin/agent-templates/pilot.md', 'plugin/agent-templates/pilot-orchestrator.md']) expect(files).toContain(surface)
    const hits = files.filter((file) => !file.includes('/test/') && file !== 'plugin/bin/lib/work-journal-paths.mjs')
      .filter((file) => [paths.STORE_LEAF, paths.ARCHIVE_LEAF].some((leaf) => leaf && readFileSync(resolve(root, file), 'utf8').includes(leaf)))
    expect(hits).toEqual([])
  })
})
