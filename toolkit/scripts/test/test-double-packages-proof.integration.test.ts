// Installed-package provenance is an integration property: mocked resolution cannot prove it.
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const TOOLKIT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '../..'))

describe('test-double packages resolve from this workspace', () => {
  // Resolved from this file the way Node resolves it: a copy in a parent checkout's node_modules would
  // otherwise serve the test unnoticed.
  it('resolves msw and memfs from the toolkit node_modules', () => {
    const require = createRequire(import.meta.url)
    const modules = join(TOOLKIT, 'node_modules')
    for (const name of ['msw', 'msw/node', 'memfs']) {
      const inside = relative(modules, realpathSync(require.resolve(name)))
      expect(inside !== '' && !inside.startsWith('..') && !isAbsolute(inside), `${name} -> ${inside}`).toBe(true)
    }
  })
})
