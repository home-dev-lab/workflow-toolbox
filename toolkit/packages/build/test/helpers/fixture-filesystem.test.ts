import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { fixtureFilesystem as files } from './fixture-filesystem.js'

it('fresh, aged and appended writes have synthetic mtimes independent of the host clock', () => {
  const root = mkdtempSync(join(tmpdir(), 'fixture-mtime-'))
  try {
    const file = join(root, 'file.txt')
    files.writeFileSync(file, 'first')
    expect(files.statSync(file).mtimeMs).toBe(1_800_000_000_000)
    files.utimesSync(file, new Date(1_799_999_100_000), new Date(1_799_999_100_000))
    expect(files.statSync(file).mtimeMs).toBe(1_799_999_100_000)
    files.appendFileSync(file, 'second')
    expect(files.statSync(file).mtimeMs).toBe(1_800_000_000_000)
    expect(files.readFileSync(file, 'utf8')).toBe('firstsecond')
    expect(() => files.writeFileSync(join(root, 'missing', 'file'), 'refused')).toThrow()
  } finally { rmSync(root, { recursive: true, force: true }) }
})
