import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { guardHookEntryProblems as check } from '../../../../plugin/bin/lib/guard-hook-entry-check.mjs'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
// This integration checks actual shipped files; replacing them with fixtures would make it vacuous.
const pluginRoots = [
  join(REPO_ROOT, 'plugin'),
  join(REPO_ROOT, 'plugin', 'launch-agents'),
  ...readdirSync(join(REPO_ROOT, 'plugins'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(REPO_ROOT, 'plugins', entry.name)),
]
const shippedManifests = pluginRoots
  .flatMap((root) => [join(root, '.claude-plugin', 'plugin.json'), join(root, 'hooks', 'hooks.json')])
  .filter((file) => existsSync(file))

describe('every shipped plugin manifest carries only guard hook entries the host can use', () => {
  it('finds the manifests that register guard hooks', () => {
    const rel = shippedManifests.map((file) => relative(REPO_ROOT, file).replaceAll('\\', '/'))
    expect(rel).toEqual(
      expect.arrayContaining([
        'plugin/.claude-plugin/plugin.json',
        'plugin/launch-agents/.claude-plugin/plugin.json',
        'plugins/wt-rules-on-demand/hooks/hooks.json',
      ]),
    )
  })

  it('reads guard entries from every file that registers them, so a clean result is not a vacuous one', () => {
    for (const rel of ['plugin/.claude-plugin/plugin.json', 'plugin/launch-agents/.claude-plugin/plugin.json', 'plugins/wt-rules-on-demand/hooks/hooks.json']) {
      const hooks = JSON.parse(readFileSync(join(REPO_ROOT, rel), 'utf8')).hooks ?? {}
      expect(hooks.PreToolUse?.length ?? 0, rel).toBeGreaterThan(0)
    }
  })

  for (const file of shippedManifests) {
    it(`${relative(REPO_ROOT, file).replaceAll('\\', '/')} has no unusable PreToolUse or PermissionRequest entry`, () => {
      expect(check(JSON.parse(readFileSync(file, 'utf8')))).toEqual([])
    })
  }
})
