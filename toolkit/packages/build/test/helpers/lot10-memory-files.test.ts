import { expect, it } from 'vitest'
import { lotMemoryFiles } from './lot10-memory-files.js'

it('keeps independent fixture volumes and deterministic temporary names', () => {
  const first = lotMemoryFiles(), second = lotMemoryFiles()
  const a = first.mkdtempSync('/fixture/tmp/case-')
  expect(second.mkdtempSync('/fixture/tmp/case-')).toBe(a)
  first.writeFileSync(`${a}/only-first`, 'private')
  expect(second.existsSync(`${a}/only-first`)).toBe(false)
})

it('returns a creation witness only for a newly created recursive directory', () => {
  const fs = lotMemoryFiles()
  expect(fs.mkdirSync('/fixture/tmp/new/child', { recursive: true })).toBe('/fixture/tmp/new/child')
  expect(fs.mkdirSync('/fixture/tmp/new/child', { recursive: true })).toBeUndefined()
  expect(() => fs.mkdirSync('/fixture/tmp/new/child')).toThrow('EEXIST')
})

it('preserves explicit write modes and exclusive-write refusal', () => {
  const fs = lotMemoryFiles(), file = '/fixture/tmp/owned'
  fs.writeFileSync(file, 'original', { mode: 0o600, flag: 'wx' })
  expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  expect(() => fs.writeFileSync(file, 'replacement', { flag: 'wx' })).toThrow('EEXIST')
  expect(fs.readFileSync(file, 'utf8')).toBe('original')
})

it('copies a complete directory tree without sharing mutable file bytes', () => {
  const fs = lotMemoryFiles()
  fs.mkdirSync('/fixture/tmp/source/nested', { recursive: true })
  fs.writeFileSync('/fixture/tmp/source/nested/value', 'before')
  fs.cpSync('/fixture/tmp/source', '/fixture/tmp/copy', { recursive: true })
  fs.writeFileSync('/fixture/tmp/copy/nested/value', 'after')
  expect(fs.readFileSync('/fixture/tmp/source/nested/value', 'utf8')).toBe('before')
  expect(fs.readFileSync('/fixture/tmp/copy/nested/value', 'utf8')).toBe('after')
})

it('uses a fixed default mtime and honors explicitly assigned timestamps', () => {
  const fs = lotMemoryFiles(), file = '/fixture/tmp/stamp'
  fs.writeFileSync(file, 'value')
  expect(fs.statSync(file).mtimeMs).toBe(1_800_000_000_000)
  const stamp = new Date('2026-01-01T00:00:00Z')
  fs.utimesSync(file, stamp, stamp)
  expect(fs.statSync(file).mtimeMs).toBe(stamp.getTime())
})
