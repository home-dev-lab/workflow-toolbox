import { expect, it } from 'vitest'
import { lotMemoryFiles } from './lot-memory-files.js'

it('atomic publication replaces a symlink without changing its owner target', () => {
  const { fs } = lotMemoryFiles()
  fs.mkdirSync('/fixture')
  fs.writeFileSync('/fixture/owner', 'owner')
  fs.symlinkSync('owner', '/fixture/report')
  fs.writeFileSync('/fixture/report.tmp', 'report')
  fs.renameSync('/fixture/report.tmp', '/fixture/report')
  expect(fs.lstatSync('/fixture/report').isSymbolicLink()).toBe(false)
  expect(fs.readFileSync('/fixture/report', 'utf8')).toBe('report')
  expect(fs.readFileSync('/fixture/owner', 'utf8')).toBe('owner')
})

it('rewriting a gate log preserves native inode identity and updates its content', () => {
  const { fs } = lotMemoryFiles()
  fs.mkdirSync('/fixture')
  fs.writeFileSync('/fixture/test.log', 'gate')
  const before = fs.statSync('/fixture/test.log')
  fs.appendFileSync('/fixture/test.log', '\nEXIT=0')
  expect(fs.statSync('/fixture/test.log').ino).toBe(before.ino)
  expect(fs.readFileSync('/fixture/test.log', 'utf8')).toBe('gate\nEXIT=0')
})
