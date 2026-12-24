import * as native from 'node:fs'
import { expect, it, vi } from 'vitest'
import { lotFilesystem } from './lot-filesystem.js'

it('keeps runtime reads, writes and inode replacement inside memory', () => {
  const readFileSync = vi.fn(() => { throw new Error('host runtime read') })
  const fs = lotFilesystem({ ...native, readFileSync } as unknown as typeof native)
  const root = fs.mkdtempSync('/fixture/tmp/unit-')
  fs.writeFileSync(`${root}/one`, 'before')
  const first = fs.statSync(`${root}/one`).ino
  fs.writeFileSync(`${root}/two`, 'after')
  fs.renameSync(`${root}/two`, `${root}/one`)
  expect(fs.readFileSync(`${root}/one`, 'utf8')).toBe('after')
  expect(fs.statSync(`${root}/one`).ino).not.toBe(first)
  expect(fs.statSync(`${root}/one`).mtimeMs).toBe(1768478400000)
  expect(readFileSync).not.toHaveBeenCalled()
})

it('allows source URLs as read-only inputs and rejects missing runtime paths', () => {
  const readFileSync = vi.fn(() => 'source')
  const fs = lotFilesystem({ ...native, readFileSync } as unknown as typeof native)
  const source = new URL('./lot-filesystem.ts', import.meta.url)
  expect(fs.readFileSync(source, 'utf8')).toBe('source')
  expect(readFileSync).toHaveBeenCalledExactlyOnceWith(source, 'utf8')
  expect(() => fs.readFileSync('/fixture/absent', 'utf8')).toThrow('ENOENT')
  expect(readFileSync).toHaveBeenCalledTimes(1)
})
