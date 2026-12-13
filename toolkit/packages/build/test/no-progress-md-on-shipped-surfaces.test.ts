import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { repositoryFiles } from './helpers/repository-files.js'

const root = resolve(import.meta.dirname, '../../../..')
describe('retired Markdown task file stays retired on shipped surfaces', () => {
  it('scans every tracked surface, allowing only history, tests and migration implementation', () => {
    const files = repositoryFiles(root)
    expect(files.length).toBeGreaterThan(200)
    const hits = files.filter((file) => !file.includes('/test/') && file !== 'plugin/CHANGELOG.md'
      && !/^plugin\/bin\/(?:wt-work-journal\.mjs|lib\/(?:host\/)?work-journal[^/]*\.mjs)$/.test(file))
      .filter((file) => readFileSync(resolve(root, file), 'utf8').includes('progress.md'))
    expect(hits).toEqual([])
  })
})
