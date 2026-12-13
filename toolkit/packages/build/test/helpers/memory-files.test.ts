import { expect, it } from 'vitest'
import { memoryFiles } from './memory-files.js'

it('requires a real parent, enforces exclusive creation and preserves descriptor identity', () => {
  const { fs } = memoryFiles()
  expect(() => fs.writeFileSync('/missing/child', 'x')).toThrow('ENOENT')
  fs.mkdirSync('/owned'); fs.writeFileSync('/owned/file', 'é')
  expect(fs.statSync('/owned/file').size).toBe(2)
  expect(() => fs.writeFileSync('/owned/file', 'x', { flag: 'wx' })).toThrow('EEXIST')
  const fd = fs.openSync('/owned/file', 'r')
  expect(fs.readFileSync(fd, 'utf8')).toBe('é')
  fs.renameSync('/owned/file', '/owned/renamed')
  expect(fs.readFileSync('/owned/renamed', 'utf8')).toBe('é')
  fs.closeSync(fd)
  expect(fs.existsSync('/owned/file')).toBe(false)
})

it('keeps directory traversal and write observations ordered', () => {
  const memory = memoryFiles(), { fs } = memory
  fs.mkdirSync('/owned'); fs.writeFileSync('/owned/a', 'one'); fs.appendFileSync('/owned/a', 'two')
  const directory = fs.opendirSync('/owned')
  expect(directory.readSync()).toMatchObject({ name: 'a' }); expect(directory.readSync()).toBeNull()
  expect(fs.readFileSync('/owned/a', 'utf8')).toBe('onetwo')
  expect(memory.calls.map((call) => call.method)).toEqual(['writeFileSync', 'writeFileSync', 'readdirSync', 'readFileSync'])
})
