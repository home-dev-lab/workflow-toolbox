import { expect, it } from 'vitest'
import { join, resolve, sep } from 'node:path'
import { createWalkMemory } from './helpers/walk-memory.js'

it('refuses writes and special-file creation without a parent', () => {
  const { fs, createSpecialFile } = createWalkMemory()
  const missing = resolve(sep, 'missing')
  expect(() => fs.writeFileSync(join(missing, 'file'), 'x')).toThrow(`missing: ${missing}`)
  expect(() => createSpecialFile('mkfifo', [join(missing, 'pipe')])).toThrow(`missing: ${missing}`)
  expect(() => createSpecialFile('touch', [join(missing, 'pipe')])).toThrow('expected mkfifo and exactly one path')
  expect(() => createSpecialFile('mkfifo', [])).toThrow('expected mkfifo and exactly one path')
})

it('resolves directory aliases and closes independent directory cursors', () => {
  const { fs } = createWalkMemory()
  const root = fs.mkdtempSync(resolve(sep, 'fixture', 'root-'))
  fs.mkdirSync(join(root, 'actual'))
  fs.writeFileSync(join(root, 'actual', 'agent.md'), 'contents')
  fs.symlinkSync(join(root, 'actual'), join(root, 'alias'))
  expect(fs.realpathSync(join(root, 'alias', 'agent.md'))).toBe(join(root, 'actual', 'agent.md'))
  expect(fs.statSync(join(root, 'alias')).isDirectory()).toBe(true)
  expect(fs.lstatSync(join(root, 'alias')).isSymbolicLink()).toBe(true)
  expect(fs.lstatSync(join(root, 'alias', 'agent.md')).isFile()).toBe(true)
  const dir = fs.opendirSync(join(root, 'alias'))
  expect(dir.readSync()).toEqual({ name: 'agent.md' })
  expect(dir.readSync()).toBeNull()
  dir.closeSync()
  expect(() => dir.readSync()).toThrow('closed directory')
})

it('removes only the requested subtree', () => {
  const { fs } = createWalkMemory()
  const root = fs.mkdtempSync(resolve(sep, 'fixture', 'root-'))
  fs.mkdirSync(join(root, 'a'))
  fs.mkdirSync(join(root, 'ab'))
  fs.writeFileSync(join(root, 'a', 'file'), 'first')
  fs.writeFileSync(join(root, 'ab', 'file'), 'second')
  fs.rmSync(join(root, 'a'), { recursive: true, force: true })
  expect(() => fs.lstatSync(join(root, 'a', 'file'))).toThrow('missing:')
  expect(fs.lstatSync(join(root, 'ab', 'file')).isFile()).toBe(true)
})
