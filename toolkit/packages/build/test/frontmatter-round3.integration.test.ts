// Integration: these rows run the real Node entry points, because the real bundler rebuild and the real CLI process are what they check.
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const repo = path.resolve(import.meta.dirname, '../../../..')

describe('frontmatter tooling through its real entry points', () => {
  // The vendored copy must be byte-identical to a fresh esbuild bundle of the installed yaml package.
  it('vendor-yaml --check rebuilds the vendored yaml byte for byte', () => {
    expect(() => execFileSync('node', ['scripts/vendor-yaml.mjs', '--check'], { cwd: path.join(repo, 'toolkit') })).not.toThrow()
  })
  it('R15 corpus CLI runs and --help exits successfully', () => {
    const script = path.join(repo, 'toolkit/scripts/frontmatter-corpus-diff.mjs')
    expect(execFileSync('node', [script, '--help'], { encoding: 'utf8' })).toContain('usage:')
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-corpus-cli-'))
    try {
      fs.writeFileSync(path.join(root, 'agent.md'), "---\ndescription: it's about: handling cases\n---\n")
      const output = execFileSync('node', [script, '--examples', '0', root], { encoding: 'utf8' })
      expect(JSON.parse(output.split('\n')[0]!)).toMatchObject({ extension: 1, readerOkYamlReject: 0 })
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })
})
