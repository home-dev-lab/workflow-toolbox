import { expect, it } from 'vitest'
import { join } from 'node:path'
import { isolatedMemoryFs } from '../../../test-support/isolated-memory-fs.js'

it('keeps bytes, directory entries, aliases and mtimes inside the memory model', () => {
  const fs = isolatedMemoryFs()
  const root = fs.mkdtempSync(join(fs.tmpdir(), 'memory-contract-'))
  try {
    const file = join(root, 'data')
    fs.writeFileSync(file, Buffer.from('fixture'))
    fs.symlinkSync(file, join(root, 'alias'))
    expect(fs.readFileSync(file)).toEqual(Buffer.from('fixture'))
    expect(fs.readFileSync(file, 'utf8')).toBe('fixture')
    expect(fs.realpathSync(join(root, 'alias'))).toBe(file)
    expect(fs.readdirSync(root)).toEqual(['alias', 'data'])
    expect(fs.readdirSync(root, { withFileTypes: true })).toEqual([
      expect.objectContaining({ name: 'alias' }), expect.objectContaining({ name: 'data' }),
    ])
    expect(fs.statSync(file).mtimeMs).toBe(1_800_000_000_000)
    fs.utimesSync(file, 123, 456)
    expect(fs.statSync(file).mtimeMs).toBe(456_000)
    expect(() => fs.readFileSync(join(root, 'absent'), 'utf8')).toThrow(/ENOENT/)
  } finally { fs.rmSync(root) }
  expect(fs.existsSync(root)).toBe(false)
})
