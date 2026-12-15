import { constants } from 'node:fs'
import { posix as path } from 'node:path'
import { fixtureKey } from './fixture-path.mjs'
import { descriptorOperations, directoryOperations } from './memory-files-ops.mjs'

export const fileError = (code) => Object.assign(new Error(code), { code })

export function memoryFiles(now) {
  const nodes = new Map(), descriptors = new Map()
  let serial = 10
  const key = (file) => fixtureKey(String(file))
  const node = (file) => {
    const found = nodes.get(key(file))
    if (!found) throw fileError('ENOENT')
    return found
  }
  const make = (kind, mode) => ({ kind, mode, uid: 1000, ino: ++serial, nlink: 1, bytes: Buffer.alloc(0), mtimeMs: now() })
  const parent = (file) => {
    if (node(path.dirname(key(file))).kind !== 'directory') throw fileError('ENOTDIR')
  }
  const state = { nodes, descriptors, key, node, make, parent, now }
  const fs = { constants, ...directoryOperations(state), ...descriptorOperations(state) }
  fs.existsSync = (file) => nodes.has(key(file))
  fs.realpathSync = Object.assign((file) => { node(file); return key(file) }, { native: (file) => fs.realpathSync(file) })
  fs.lstatSync = (file) => info(node(file))
  fs.statSync = (file, options) => {
    if (!(node(path.dirname(key(file))).mode & 0o100)) throw fileError('EACCES')
    if (options?.throwIfNoEntry === false && !fs.existsSync(file)) return undefined
    const entry = node(file)
    return info(entry.kind === 'symlink' ? node(entry.target) : entry)
  }
  fs.fstatSync = (fd) => info(descriptors.get(fd).node)
  fs.chmodSync = (file, mode) => { node(file).mode = mode }
  fs.utimesSync = (file, at, modified) => { node(file).mtimeMs = Number(modified) }
  nodes.set(path.parse(path.resolve('/')).root, make('directory', 0o755))
  return fs
}

function info(entry) {
  return { ...entry, size: entry.bytes.length, mtime: new Date(entry.mtimeMs),
    isFile: () => entry.kind === 'file', isDirectory: () => entry.kind === 'directory', isSymbolicLink: () => entry.kind === 'symlink' }
}
