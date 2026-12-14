import assert from 'node:assert/strict'
import path from 'node:path'
import { fixtureKey } from './fixture-path.mjs'

export function memoryFiles(paths = path) {
  const files = new Map(), directories = new Set(['/']), handles = new Map()
  const missing = file => Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' })
  const existsSync = file => files.has(file) || directories.has(file)
  const mkdirSync = (file, options = {}) => {
    const parent = path.posix.dirname(file)
    if (!directories.has(parent)) {
      if (!options.recursive) throw missing(parent)
      mkdirSync(parent, options)
    }
    directories.add(file)
  }
  const writeFileSync = (file, text) => {
    if (!directories.has(path.posix.dirname(file))) throw missing(path.posix.dirname(file))
    files.set(file, Buffer.from(text))
  }
  const readFileSync = (file, encoding) => {
    if (!files.has(file)) throw missing(file)
    return encoding ? files.get(file).toString(encoding) : Buffer.from(files.get(file))
  }
  const statSync = file => {
    if (!existsSync(file)) throw missing(file)
    return { size: files.get(file)?.length ?? 0, isFile: () => files.has(file), isDirectory: () => directories.has(file) }
  }
  const adapter = { existsSync, mkdirSync, writeFileSync, readFileSync, statSync,
    realpathSync(file) { if (!existsSync(file)) throw missing(file); return paths.resolve(file) },
    appendFileSync(file, text) { writeFileSync(file, Buffer.concat([files.get(file) ?? Buffer.alloc(0), Buffer.from(text)])) },
    openSync(file, mode) { assert.equal(mode, 'r'); statSync(file); const fd = handles.size + 1; handles.set(fd, file); return fd },
    readSync(fd, buffer, offset, length, start) { assert.ok(handles.has(fd)); return files.get(handles.get(fd)).copy(buffer, offset, start, start + length) },
    closeSync(fd) { assert.ok(handles.delete(fd)) },
  }
  return { files, directories, ...Object.fromEntries(Object.entries(adapter).map(([name, method]) =>
    [name, (file, ...args) => method(typeof file === 'string' ? fixtureKey(file) : file, ...args)])) }
}
