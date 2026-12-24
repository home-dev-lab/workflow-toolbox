import * as native from 'node:fs'
import { resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { lotSevenFiles } from './lot-seven-files.js'

it('keeps fixture writes and missing reads inside memory', () => {
  const read = vi.fn(() => { throw new Error('native fixture read') })
  const files = lotSevenFiles({ ...native, readFileSync: read } as typeof native)
  files.writeFileSync('/tmp/value', 'virtual')
  expect(files.readFileSync('/tmp/value', 'utf8')).toBe('virtual')
  expect(() => files.readFileSync('/tmp/missing')).toThrow(/ENOENT/)
  expect(read).not.toHaveBeenCalled()
  expect(files.statSync('/tmp/value').mtimeMs).toBe(Date.parse('2026-09-12T12:30:00Z'))
})

it('models hard-link identity, exclusive publication, and directory renames', () => {
  const files = lotSevenFiles(native)
  files.mkdirSync('/tmp/source', { mode: 0o700 })
  files.writeFileSync('/tmp/source/value', 'original')
  files.linkSync('/tmp/source/value', '/tmp/shared')
  expect(files.statSync('/tmp/shared').ino).toBe(files.statSync('/tmp/source/value').ino)
  expect(() => files.linkSync('/tmp/source/value', '/tmp/shared')).toThrow(/EEXIST/)
  files.renameSync('/tmp/source', '/tmp/renamed')
  expect(files.readFileSync('/tmp/renamed/value', 'utf8')).toBe('original')
  expect(files.statSync('/tmp/renamed').mode & 0o777).toBe(0o700)
})

it('creates beneath aliases and removes a link without removing its target', () => {
  const files = lotSevenFiles(native)
  files.mkdirSync('/tmp/target')
  files.symlinkSync('/tmp/target', '/tmp/alias', 'dir')
  const created = files.mkdtempSync('/tmp/alias/fixture-')
  expect(files.realpathSync(created)).toBe(resolve('/tmp/target/fixture-1'))
  files.rmSync('/tmp/alias')
  expect(files.existsSync('/tmp/target/fixture-1')).toBe(true)
  expect(files.lstatSync('/tmp/alias', { throwIfNoEntry: false })).toBeUndefined()
})
