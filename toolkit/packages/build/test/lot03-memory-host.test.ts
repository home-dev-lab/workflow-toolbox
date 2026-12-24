import { expect, it } from 'vitest'
import { memoryHost } from './helpers/lot03-memory-host.js'

it('advances sequential descriptor reads and publishes buffered writes on close', () => {
  const { files } = memoryHost(1234)
  const fd = files.openSync('/scratch/data', 'w')
  files.writeSync(fd, 'abc')
  files.writeSync(fd, 'def')
  files.closeSync(fd)
  const read = files.openSync('/scratch/data', 'r'), buffer = Buffer.alloc(3)
  expect(files.readSync(read, buffer, 0, 3, null)).toBe(3)
  expect(buffer.toString()).toBe('abc')
  expect(files.readSync(read, buffer, 0, 3, null)).toBe(3)
  expect(buffer.toString()).toBe('def')
  expect(files.readSync(read, buffer, 0, 3, null)).toBe(0)
  files.closeSync(read)
})

it('preserves descriptor publication, directory descendants and absent-stat semantics', () => {
  const { files } = memoryHost(1234)
  files.mkdirSync('/scratch/old')
  const fd = files.openSync('/scratch/old/holder', 'wx')
  files.writeFileSync(fd, 'holder')
  files.closeSync(fd)
  files.renameSync('/scratch/old', '/scratch/new')
  expect(files.readFileSync('/scratch/new/holder', 'utf8')).toBe('holder')
  expect(files.existsSync('/scratch/old/holder')).toBe(false)
  expect(files.statSync('/scratch/new/holder').mtimeMs).toBe(1234)
  expect(files.statSync('/scratch/missing', { throwIfNoEntry: false })).toBeUndefined()
  expect(() => files.statSync('/scratch/missing')).toThrow('ENOENT')
})
