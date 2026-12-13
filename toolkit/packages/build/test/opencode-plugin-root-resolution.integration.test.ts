// Real Bash parameter expansion and its Node command substitution are the contract embedded in agent definitions.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { definitions, expressions, pluginRootFixture } from './helpers/plugin-root-fixture.js'

const fixtures: ReturnType<typeof pluginRootFixture>[] = []
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.dispose() })
function fixture() { const value = pluginRootFixture(); fixtures.push(value); return value }
function resolve(expression: string, env: NodeJS.ProcessEnv) {
  return spawnSync('/bin/bash', ['-c', `RESOLVED="${expression}"\nprintf '%s' "$RESOLVED"`], { env, encoding: 'utf8' })
}
for (const definition of definitions) {
  const expression = expressions(definition)[0]!
  it.skipIf(process.platform === 'win32')(`${definition}: resolves with both plugin variables unset`, () => {
    const f = fixture(), result = resolve(expression, f.env())
    expect(result.status).toBe(0); expect(result.stdout).toBe(f.content)
  })
  it.skipIf(process.platform === 'win32')(`${definition}: resolves the legacy flat registry too`, () => {
    const f = fixture(), result = resolve(expression, { ...f.env(), CLAUDE_CONFIG_DIR: f.legacy })
    expect(result.status).toBe(0); expect(result.stdout).toBe(f.content)
  })
  it.skipIf(process.platform === 'win32')(`${definition}: the resolved root contains the wrapper script`, () => {
    const f = fixture(), result = resolve(expression, f.env())
    expect(existsSync(join(result.stdout, 'bin/wt-opencode-envelope.mjs'))).toBe(true)
  })
  it.skipIf(process.platform === 'win32')(`${definition}: prefers CLAUDE_PLUGIN_ROOT without reading the registry`, () => {
    const f = fixture(), result = resolve(expression, { ...f.env(), CLAUDE_PLUGIN_ROOT: '/interactive/session/plugin/root', CLAUDE_CONFIG_DIR: join(f.directory, 'missing') })
    expect(result.status).toBe(0); expect(result.stdout).toBe('/interactive/session/plugin/root')
  })
  it.skipIf(process.platform === 'win32')(`${definition}: prefers WT_PLUGIN_ROOT without reading the registry`, () => {
    const f = fixture(), result = resolve(expression, { ...f.env(), WT_PLUGIN_ROOT: '/path-b/server/plugin/root', CLAUDE_CONFIG_DIR: join(f.directory, 'missing') })
    expect(result.status).toBe(0); expect(result.stdout).toBe('/path-b/server/plugin/root')
  })
}
