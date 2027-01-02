import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { auditPublicSurface } from '../scripts/shipped-public-surface.mjs'

const manifest = JSON.parse(readFileSync(new URL('../../plugin/.claude-plugin/plugin.json', import.meta.url), 'utf8'))
const root = mkdtempSync(join(tmpdir(), 'wt-public-surface-'))
mkdirSync(join(root, '.claude-plugin'))
mkdirSync(join(root, 'plugin/.claude-plugin'), { recursive: true })
writeFileSync(join(root, '.claude-plugin/marketplace.json'), JSON.stringify({ plugins: [{ source: './plugin' }] }))
writeFileSync(join(root, 'plugin/.claude-plugin/plugin.json'), JSON.stringify({ author: manifest.author }))
const author = { file: /plugin\.json$/, word: /./, reason: 'Author attribution', authorOnly: true }
const fixture = join(root, 'plugin/fixture.md')
try {
  for (const word of ['Atrium', 'context-mode', 'wt-suite', manifest.author.name.split(' ')[0]]) {
    writeFileSync(fixture, `fixture\n${word}\n`)
    assert.ok(auditPublicSurface(root, [author]).some((hit) => hit.includes(`fixture.md:2: forbidden ${word}`)))
    console.log(`RED confirmed: fixture.md:2: forbidden ${word === manifest.author.name.split(' ')[0] ? '<author first name>' : word}`)
  }
  rmSync(fixture)
  const testFile = join(root, 'plugin/fixture.selftest.mjs')
  writeFileSync(testFile, '')
  assert.ok(auditPublicSurface(root, [author]).includes('plugin/fixture.selftest.mjs:1: forbidden test file'))
  console.log('RED confirmed: plugin/fixture.selftest.mjs:1: forbidden test file')
  rmSync(testFile)
  const unused = { file: /never-matches/, word: /./, reason: 'Synthetic stale exception' }
  assert.ok(auditPublicSurface(root, [author, unused]).includes('exceptions:1: unused exception (Synthetic stale exception)'))
  console.log('RED confirmed: exceptions:1: unused exception (Synthetic stale exception)')
  assert.deepEqual(auditPublicSurface(root, [author]), [])
  writeFileSync(join(root, 'plugin/.claude-plugin/plugin.json'), JSON.stringify({ author: manifest.author, description: 'Atrium wt-suite' }))
  assert.equal(auditPublicSurface(root, [author]).filter((hit) => hit.includes('forbidden')).length, 2)
  console.log('PASS: five forbidden categories, unused exception, clean control')
} finally { rmSync(root, { recursive: true, force: true }) }
