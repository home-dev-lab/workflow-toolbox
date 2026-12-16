import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { marketplaceOutsideRoots } from './helpers/marketplace-scope.js'

it.each([
  ['plugin', false], ['plugin/child', false], ['./plugin', false],
  ['plugins/known', false], ['./plugins/known/nested', false],
  ['outside/plugin', true], ['plugins/unknown', true],
])('classifies marketplace source %s outside scanned roots: %s', (source, outside) => {
  expect(marketplaceOutsideRoots([{ name: 'synthetic', source }], ['known']))
    .toEqual(outside ? [{ name: 'synthetic', source }] : [])
})

it('every committed marketplace plugin lives inside a scanned root', () => {
  const root = fileURLToPath(new URL('../../../..', import.meta.url))
  const marketplace = JSON.parse(readFileSync(join(root, '.claude-plugin/marketplace.json'), 'utf8')) as {
    plugins: { name: string; source: string }[]
  }
  const names = readdirSync(join(root, 'plugins'), { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => entry.name)
  expect(marketplaceOutsideRoots(marketplace.plugins, names), 'marketplace plugin(s) outside the scanned roots').toEqual([])
})
