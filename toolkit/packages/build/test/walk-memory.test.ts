import { expect, it } from 'vitest'
import { createWalkMemory } from './helpers/walk-memory.js'

it('refuses writes and special-file creation without a parent', () => {
  const { fs, createSpecialFile } = createWalkMemory()
  expect(() => fs.writeFileSync('/missing/file', 'x')).toThrow('missing: /missing')
  expect(() => createSpecialFile('mkfifo', ['/missing/pipe'])).toThrow('missing: /missing')
  expect(() => createSpecialFile('touch', ['/missing/pipe'])).toThrow('expected mkfifo and exactly one path')
  expect(() => createSpecialFile('mkfifo', [])).toThrow('expected mkfifo and exactly one path')
})

it('resolves directory aliases and closes independent directory cursors', () => {
  const { fs } = createWalkMemory()
  const root = fs.mkdtempSync('/fixture/root-')
  fs.mkdirSync(`${root}/actual`)
  fs.writeFileSync(`${root}/actual/agent.md`, 'contents')
  fs.symlinkSync(`${root}/actual`, `${root}/alias`)
  expect(fs.realpathSync(`${root}/alias/agent.md`)).toBe(`${root}/actual/agent.md`)
  expect(fs.statSync(`${root}/alias`).isDirectory()).toBe(true)
  expect(fs.lstatSync(`${root}/alias`).isSymbolicLink()).toBe(true)
  expect(fs.lstatSync(`${root}/alias/agent.md`).isFile()).toBe(true)
  const dir = fs.opendirSync(`${root}/alias`)
  expect(dir.readSync()).toEqual({ name: 'agent.md' })
  expect(dir.readSync()).toBeNull()
  dir.closeSync()
  expect(() => dir.readSync()).toThrow('closed directory')
})

it('removes only the requested subtree', () => {
  const { fs } = createWalkMemory()
  const root = fs.mkdtempSync('/fixture/root-')
  fs.mkdirSync(`${root}/a`)
  fs.mkdirSync(`${root}/ab`)
  fs.writeFileSync(`${root}/a/file`, 'first')
  fs.writeFileSync(`${root}/ab/file`, 'second')
  fs.rmSync(`${root}/a`, { recursive: true, force: true })
  expect(() => fs.lstatSync(`${root}/a/file`)).toThrow('missing:')
  expect(fs.lstatSync(`${root}/ab/file`).isFile()).toBe(true)
})
