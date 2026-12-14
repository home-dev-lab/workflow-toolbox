// Real filesystem metadata, directory cursors, and the default host adapter are the behavior under test.
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createWalkMemory } from './helpers/walk-memory.js'
// @ts-expect-error plugin runtime modules are untyped JavaScript.
import { walkFiles } from '../../../../plugin/bin/lib/bounded-walk.mjs'

it('uses the production filesystem adapter when fs is omitted', () => {
  const root = mkdtempSync(join(tmpdir(), 'walk-default-'))
  const file = join(root, 'agent.md')
  try {
    writeFileSync(file, 'fixture')
    expect(walkFiles([root])).toEqual({
      files: [{ root, file, rel: 'agent.md' }], errors: [], exhausted: null,
    })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

function populateWalk(fs: Pick<typeof import('node:fs'), 'mkdirSync' | 'writeFileSync' | 'symlinkSync'>, root: string) {
  fs.mkdirSync(join(root, 'nested'))
  fs.writeFileSync(join(root, 'nested', 'agent.md'), 'fixture')
  fs.writeFileSync(join(root, 'ignore.txt'), 'fixture')
  fs.symlinkSync(join(root, 'missing'), join(root, 'broken'), 'file')
  fs.symlinkSync(root, join(root, 'nested', 'loop'), 'dir')
  fs.symlinkSync(join(root, 'nested'), join(root, 'alias'), 'dir')
}

function canCreateSymlinks(root: string) {
  try {
    symlinkSync(root, join(root, 'probe'), 'dir')
    rmSync(join(root, 'probe'))
    symlinkSync(join(root, 'missing'), join(root, 'probe'), 'file')
    rmSync(join(root, 'probe'))
    return true
  } catch (error) {
    // Windows runners without symlink privilege cannot exercise real-link metadata parity.
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return false
    throw error
  }
}

it('compares complete walk envelopes for real metadata and the memory fixture', async (context) => {
  const real = await import('node:fs')
  const temporary = mkdtempSync(join(tmpdir(), 'walk-parity-'))
  const root = join(temporary, 'tree1')
  const memory = createWalkMemory().fs
  real.mkdirSync(root)
  expect(memory.mkdtempSync(root.slice(0, -1))).toBe(root)
  try {
    if (!canCreateSymlinks(root)) { context.skip(); return }
    populateWalk(real, root)
    populateWalk(memory as unknown as Parameters<typeof populateWalk>[0], root)
    for (const limits of [{}, { maxDirs: 1 }, { maxEntries: 1 }, { maxDepth: 0 }]) {
      const budget = () => ({ maxDepth: 12, maxEntries: 20000, maxDirs: 2000, maxBytes: 8388608,
        entries: 0, dirs: 0, bytes: 0, exhausted: null, ...limits })
      expect(walkFiles([root], { fs: memory, budget: budget() })).toEqual(walkFiles([root], { fs: real, budget: budget() }))
    }
  } finally { rmSync(temporary, { recursive: true, force: true }) }
})
