// Integration: verifies native parent canonicalization preserves the location of a real leaf symlink.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
// @ts-expect-error Plugin JavaScript has no TypeScript declarations.
import { sweepPathIdentity } from '../../../../plugin/bin/lib/host/sweep-path-identity.mjs'

it('keeps a real leaf symlink at its location', () => {
  const project = mkdtempSync(path.join(tmpdir(), 'sweep-leaf-identity-'))
  try {
    const target = path.join(project, 'target'); mkdirSync(target)
    const leaf = path.join(project, 'link'); symlinkSync(target, leaf, 'junction')
    const expected = path.join(realpathSync.native(project), 'link')
    expect(sweepPathIdentity().key(leaf)).toBe(process.platform === 'win32' || process.platform === 'darwin' ? expected.toLowerCase() : expected)
  } finally { rmSync(project, { recursive: true, force: true }) }
})
