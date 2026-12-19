import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

// Committed pack assets are inputs, resolved without the consumer's host configuration.
const packDir = fileURLToPath(new URL('../../../../plugin/packs/vue', import.meta.url))
// Filesystem inputs are committed assets, not host configuration or generated output.

describe('Vue pack', () => {
  it('ships the manifest, extension trigger, SDK-only agents, and probe fixtures', () => {
    expect(existsSync(packDir), 'plugin/packs/vue must exist').toBe(true)
    const manifest = JSON.parse(readFileSync(join(packDir, 'pack.json'), 'utf8'))
    expect(manifest).toMatchObject({
      language: 'vue',
      triggers: { extensions: ['.vue'] },
      agents: ['critic.md', 'reviewer.md'],
    })
    expect(manifest.triggers).not.toHaveProperty('files')
    for (const agent of manifest.agents) expect(readFileSync(join(packDir, 'agents', agent), 'utf8')).toContain('sdk-only: true')
    expect(readFileSync(join(packDir, 'probe/expected-diagnostic.txt'), 'utf8').trim()).not.toBe('')
    expect(existsSync(join(packDir, 'probe/nav/expected-navigation.json'))).toBe(true)
  })

  it('does not declare Volar until an available-binary probe delivers diagnostics', () => {
    expect(existsSync(join(packDir, '.lsp.json')), 'an undelivered Volar diagnostic must not be declared').toBe(false)
  })
})
