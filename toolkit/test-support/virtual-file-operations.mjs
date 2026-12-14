import { posix as path } from 'node:path'
import { nodes, failure, filePath, nodeAt, parentOf, statSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from './virtual-files.mjs'

let nextFd = 100, unique = 0
const descriptors = new Map()
const existsSync = (file) => { try { nodeAt(file); return true } catch { return false } }
const realpathSync = (file) => { nodeAt(file); return filePath(file) }
realpathSync.native = realpathSync
const chmodSync = (file, mode) => { nodeAt(file).mode = mode }
const utimesSync = (file, atime, mtime) => { nodeAt(file).mtimeMs = Number(mtime instanceof Date ? mtime : mtime * 1000) }
const unlinkSync = (file) => rmSync(file)
const appendFileSync = (file, data) => writeFileSync(file, Buffer.concat([existsSync(file) ? readFileSync(file) : Buffer.alloc(0), Buffer.from(data)]))

function renameSync(from, to) {
  parentOf(to)
  const node = nodeAt(from, false)
  if (existsSync(to) && nodeAt(to).directory) throw failure('EISDIR', to)
  nodes.set(filePath(to), node); nodes.delete(filePath(from))
}

function linkSync(from, to) {
  parentOf(to)
  if (existsSync(to)) throw failure('EEXIST', to)
  nodes.set(filePath(to), nodeAt(from))
}

function symlinkSync(from, to) {
  parentOf(to)
  nodes.set(filePath(to), { ...nodeAt(from), link: filePath(from) })
}

function openSync(file, flags) {
  if (String(flags).includes('w')) writeFileSync(file, '', { flag: flags })
  nodeAt(file)
  descriptors.set(++nextFd, file)
  return nextFd
}

function readSync(fd, buffer, offset, length, position) {
  return readFileSync(descriptors.get(fd)).copy(buffer, offset, position, position + length)
}

function cpSync(from, to, options = {}) {
  const node = nodeAt(from)
  if (!node.directory) return writeFileSync(to, node.data)
  mkdirSync(to, { recursive: true })
  if (!options.recursive) return
  for (const entry of readdirSync(from)) cpSync(path.join(from, entry), path.join(to, entry), options)
}

export const files = { existsSync, realpathSync, chmodSync, utimesSync, unlinkSync, appendFileSync, renameSync, linkSync, symlinkSync,
  statSync, lstatSync: (file) => { const node = nodeAt(file, false); return { ...statSync(file), isSymbolicLink: () => Boolean(node.link) } },
  mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, cpSync, openSync, readSync,
  closeSync: (fd) => descriptors.delete(fd), fstatSync: (fd) => statSync(descriptors.get(fd)),
  mkdtempSync: (prefix) => { const dir = `${prefix}${++unique}`; mkdirSync(dir); return dir },
  accessSync: (file) => { nodeAt(file) }, constants: { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 } }
