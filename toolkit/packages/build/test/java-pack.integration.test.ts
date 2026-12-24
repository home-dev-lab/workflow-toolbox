// Asset integration: declarations, owned assets and the rules consumer must agree with the shipped pack.
import * as fs from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { describePackContract, packPaths } from './helpers/pack-contract.js'

vi.mock('../../../../plugins/wt-rules-on-demand/hooks/hooks.js', async () => {
  const { moduleSandbox } = await import('./helpers/module-sandbox.js')
  const file = new URL('../../../../plugins/wt-rules-on-demand/hooks/hooks.js', import.meta.url)
  const { fileURLToPath } = await import('node:url')
  class Clock extends Date {
    constructor(value: string | number = 1768478400000) { super(value) }
    static override now() { return 1768478400000 }
  }
  const consumer = moduleSandbox({}, {
    Date: Clock, performance: { now: () => 0 }, process: { env: {}, platform: 'linux' },
  }).load(fileURLToPath(file))
  type Host = { env: { get: (name: string) => Promise<string | undefined> } }
  type Hook = (host: Host, ...args: unknown[]) => unknown
  const register = consumer.register as (on: (event: string, matcher: unknown, hook?: Hook) => void, options: unknown) => void
  return {
    ...consumer,
    register: (on: (event: string, matcher: unknown, hook: Hook) => void, options: unknown) => register((event, matcher, hook) => {
      const handler = hook ?? matcher as Hook
      const filter = hook ? matcher : undefined
      on(event, filter, (host, ...args) => handler({ ...host, env: {
        get: async (name) => ({ CLAUDE_CONFIG_DIR: '/pack-config', HOME: '/pack-home' })[name as 'HOME'],
      } }, ...args))
    }, options),
  }
})

describePackContract({
  pack: 'java',
  extensions: ['.java'],
  files: ['pom.xml'],
  consumerRules: ['java-lint-typecheck-build.md', 'tdd-junit.md'],
  // The plugin's own launcher starts jdtls on a JVM >= 21 whatever the session's JAVA_HOME (jdtls-launcher.test.ts).
  declaration: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/bin/wt-jdtls.mjs'], extensionToLanguage: { '.java': 'java' }, diagnostics: true, startupTimeout: 23000 },
})

describe('Java pack ownership', () => {
  it('does not retain Groovy or Gradle triggers after ownership moves to the Groovy pack', () => {
    const { lspDeclarationPath, pluginLspDeclarationPath, manifestPath } = packPaths('java')
    expect(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).triggers.extensions).not.toContain('.groovy')
    expect(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).triggers.extensions).not.toContain('.gradle')
    expect(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).triggers.files).not.toContain('build.gradle')
    expect(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).triggers.files).not.toContain('build.gradle.kts')
    expect(JSON.parse(fs.readFileSync(lspDeclarationPath, 'utf8'))).not.toHaveProperty('groovy')
    // The root's `groovy` entry is the Groovy pack's own (groovy-pack.test.ts): the Java server never claims `.groovy`.
    expect(Object.keys(JSON.parse(fs.readFileSync(pluginLspDeclarationPath, 'utf8')).java.extensionToLanguage)).toEqual(['.java'])
  })
})
