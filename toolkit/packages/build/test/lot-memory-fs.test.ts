import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { fixtureFilesystem } from './helpers/lot-memory-fs.js'

it('advances implicit descriptor positions without advancing explicit reads', () => {
  const fs = fixtureFilesystem()
  fs.writeFileSync('/tmp/data', 'abcdef')
  const fd = fs.openSync('/tmp/data', 'r'), buffer = Buffer.alloc(2)
  expect(fs.readSync(fd, buffer, 0, 2, null)).toBe(2)
  expect(buffer.toString()).toBe('ab')
  expect(fs.readSync(fd, buffer, 0, 2, 4)).toBe(2)
  expect(buffer.toString()).toBe('ef')
  expect(fs.readSync(fd, buffer, 0, 2, null)).toBe(2)
  expect(buffer.toString()).toBe('cd')
  expect(fs.readSync(fd, buffer, 0, 2, null)).toBe(2)
  expect(fs.readSync(fd, buffer, 0, 2, null)).toBe(0)
  fs.closeSync(fd)
})

it('preserves create-once writes, executable access, and same-path directory rename', () => {
  const fs = fixtureFilesystem()
  fs.mkdirSync('/tmp/work')
  fs.writeFileSync('/tmp/work/data', 'original', { flag: 'wx', mode: 0o600 })
  expect(() => fs.writeFileSync('/tmp/work/data', 'replacement', { flag: 'wx' })).toThrow('EEXIST')
  expect(fs.readFileSync('/tmp/work/data', 'utf8')).toBe('original')
  expect(() => fs.accessSync('/tmp/work/data', fs.constants.X_OK)).toThrow('EACCES')
  fs.chmodSync('/tmp/work/data', 0o700)
  expect(() => fs.accessSync('/tmp/work/data', fs.constants.X_OK)).not.toThrow()
  const inode = fs.statSync('/tmp/work').ino
  fs.renameSync('/tmp/work', '/tmp/work')
  expect(fs.statSync('/tmp/work').ino).toBe(inode)
})

it('resolves parent traversal after symlinks and observes retargeting', () => {
  const fs = fixtureFilesystem()
  fs.mkdirSync('/tmp/work/nested/child', { recursive: true })
  fs.symlinkSync('/tmp/work/nested/child', '/tmp/alias')
  expect(fs.realpathSync('/tmp/alias/..')).toBe(resolve('/tmp/work/nested'))
  fs.rmSync('/tmp/alias')
  fs.symlinkSync('/tmp/work', '/tmp/alias')
  expect(fs.realpathSync('/tmp/alias')).toBe(resolve('/tmp/work'))
})
