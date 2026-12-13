import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { definitions, expressions, root, verifierDefinitions } from './helpers/plugin-root-fixture.js'

for (const definition of definitions) {
  it(`${definition} carries at least one CLAUDE_PLUGIN_ROOT-fallback expression`, () => {
    expect(expressions(definition).length).toBeGreaterThanOrEqual(1)
  })
}
for (const definition of verifierDefinitions) {
  it(`${definition} uses the stable shipped verifier entrypoint`, () => {
    expect(readFileSync(join(root, definition), 'utf8')).toContain('node "${CLAUDE_PLUGIN_ROOT}/bin/wt-opencode-verify.mjs"')
  })
  it(`${definition} does not retain the prompt-owned JSON extractor invocation`, () => {
    expect(readFileSync(join(root, definition), 'utf8')).not.toContain('wt-opencode-json-extractor.mjs')
  })
}
