import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runInNewContext } from 'node:vm'
import { afterEach, expect, it } from 'vitest'
import { definitions, expressions, verifierDefinitions } from './helpers/plugin-root-fixture.js'

const fixtures: string[] = []
afterEach(() => { for (const fixture of fixtures.splice(0)) rmSync(fixture, { recursive: true, force: true }) })

// Execute the committed registry lookup itself. Shell parameter expansion stays in its
// integration twin; this case owns every registry file it reads.
for (const definition of definitions) {
  it(`${definition}: the resolved root contains the wrapper script`, () => {
    const directory = mkdtempSync(join(tmpdir(), 'plugin-root-unit-')); fixtures.push(directory)
    const content = join(directory, 'plugin')
    mkdirSync(join(content, 'bin'), { recursive: true })
    writeFileSync(join(content, 'bin/wt-opencode-envelope.mjs'), '// fixture\n')
    mkdirSync(join(directory, 'plugins'))
    writeFileSync(join(directory, 'plugins/installed_plugins.json'), JSON.stringify({ plugins: {
      'workflow-toolbox@fixture': [{ installPath: content }],
    } }))
    const expression = expressions(definition)[0]!
    const program = /\$\(node -e '([^']+)' 2>\/dev\/null\)/.exec(expression)?.[1]
    expect(program).toBeTypeOf('string')
    const printed: string[] = []
    runInNewContext(program!, {
      require: (name: string) => { expect(name).toBe('fs'); return { readFileSync } },
      process: { env: { CLAUDE_CONFIG_DIR: directory } }, console: { log: appendTo(printed) },
    })
    expect(printed).toEqual([content])
    expect(existsSync(join(content, 'bin/wt-opencode-envelope.mjs'))).toBe(true)
  })
}

for (const definition of definitions) {
  it(`${definition} carries at least one CLAUDE_PLUGIN_ROOT-fallback expression`, () => {
    expect(expressions(definition).length).toBeGreaterThanOrEqual(1)
  })
}
for (const definition of verifierDefinitions) {
  it(`${definition} uses the stable shipped verifier entrypoint`, () => {
    expect(readFileSync(new URL(`../../../../${definition}`, import.meta.url), 'utf8')).toContain('node "${CLAUDE_PLUGIN_ROOT}/bin/wt-opencode-verify.mjs"')
  })
  it(`${definition} does not retain the prompt-owned JSON extractor invocation`, () => {
    expect(readFileSync(new URL(`../../../../${definition}`, import.meta.url), 'utf8')).not.toContain('wt-opencode-json-extractor.mjs')
  })
}
import { appendTo } from '../../../test-support/captured-output.mjs'
