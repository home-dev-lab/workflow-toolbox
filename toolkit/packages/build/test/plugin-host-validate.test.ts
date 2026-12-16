import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it('finds the committed plugin population without invoking a host validator', () => {
  const root = fileURLToPath(new URL('../../../..', import.meta.url))
  const candidates = ['plugin', 'plugin/launch-agents', ...readdirSync(join(root, 'plugins'), { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => `plugins/${entry.name}`)]
  const plugins = candidates.filter(dir => existsSync(join(root, dir, '.claude-plugin/plugin.json')))
  expect(plugins).toEqual(expect.arrayContaining(['plugin', 'plugin/launch-agents', 'plugins/wt-secret-guard']))
})
