import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ESLint } from 'eslint'
import { describe, expect, it } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'

// Claude Code writes git-ignored type stubs into plugin/.claude-plugin/types/ when it loads the
// plugin from a checkout (--plugin-dir). The quality lint must not grade them: they are not ours
// and they turn the gate red on any tree that was ever loaded.

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const stub = join(repoRoot, 'plugin/.claude-plugin/types/claude-code-probe/index.d.ts')
const { default: config } = moduleSandbox({ './scripts/git-ignored-inputs.mjs': {
  eslintGitIgnores: (root: string) => {
    expect(root).toBe(repoRoot)
    return { basePath: root, ignores: [] }
  },
} }, {}).load(join(repoRoot, 'toolkit/eslint.config.mjs')) as { default: NonNullable<ConstructorParameters<typeof ESLint>[0]>['overrideConfig'] }

describe('quality lint ignores host-generated plugin type stubs', () => {
  it('ignores a generated stub the way the quality root gate invokes ESLint', async () => {
    // ESLint resolves ignores for nonexistent paths; never publish a transient repository file.
    const eslint = new ESLint({ cwd: repoRoot, overrideConfigFile: true, overrideConfig: config })
    expect(await eslint.isPathIgnored(stub)).toBe(true)
    expect(await eslint.isPathIgnored(join(repoRoot, 'plugin/hooks/hooks.js'))).toBe(false)
  })
})
