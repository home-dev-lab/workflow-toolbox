import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { repositoryFiles } from './helpers/repository-files.js'

// A merge whose conflict was committed unresolved leaves `<<<<<<< ` / `>>>>>>> ` lines in a
// tracked file. Measured 2026-09-13: a language-pack merge committed them into plugin/CHANGELOG.md,
// and no gate noticed — the changelog gate reads headings, not markers. This lock reads every
// tracked file in the working tree, so it fails the moment such a merge is committed.
const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))

describe('no committed merge-conflict markers', () => {
  it('no tracked file carries a line starting with a conflict marker', () => {
    const hits = repositoryFiles(REPO_ROOT, false).flatMap((file) => {
      const text = readFileSync(join(REPO_ROOT, file), 'utf8')
      if (text.includes('\0')) return [] // Same binary exclusion as git grep -I.
      return text.split('\n').flatMap((line, index) => /^(<<<<<<< |>>>>>>> )/.test(line) ? [`${file}:${index + 1}:${line}\n`] : [])
    }).join('')
    expect(hits, `unresolved conflict markers committed:\n${hits}`).toBe('')
  })
})
