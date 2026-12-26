// Integration: the kernel's canonical spelling of a root behind a real directory symlink is the regression's purpose.
import { mkdirSync, mkdtempSync as realMkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { privateRuntime, mkdtempSync } from './private-fs-cli.js'

it('accepts the OS-resolved spelling of a root created behind a symlinked temp directory', () => {
  // macOS returns /private/var/folders for a root built under /var/folders; a junction reproduces that on every host.
  const real = realMkdtempSync(join(tmpdir(), 'wt-private-real-'))
  const target = join(real, 'target'), alias = join(real, 'alias')
  mkdirSync(target)
  symlinkSync(target, alias, 'junction')
  try {
    const root = mkdtempSync(join(alias, 'root-'))
    const resolved = realpathSync(root)
    expect(resolved).not.toBe(root)
    mkdirSync(join(resolved, 'store'))
    writeFileSync(join(resolved, 'store', 'probe.mjs'), "import { readFileSync } from 'node:fs'\nexport const read = (file) => readFileSync(file, 'utf8')\n")
    writeFileSync(join(resolved, 'store', 'fact.txt'), 'fact\n')
    const probe = privateRuntime(root).load(join(resolved, 'store', 'probe.mjs')) as { read: (file: string) => string }
    expect(probe.read(join(resolved, 'store', 'fact.txt'))).toBe('fact\n')
  } finally { rmSync(real, { recursive: true, force: true }) }
})
