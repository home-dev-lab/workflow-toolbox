import { posix as path } from 'node:path'
import { fileURLToPath } from 'node:url'

export const FIXED_NOW = Date.UTC(2026, 11, 1, 12)
export const nodes = new Map()
let serial = 0
export const filePath = (value) => path.resolve((value instanceof URL ? fileURLToPath(value) : String(value)).replace(/\\/g, '/').replace(/^[A-Za-z]:\//, '/'))
export const failure = (code, file) => Object.assign(new Error(`${code}: ${file}`), { code, path: file })

export function nodeAt(file, follow = true) {
  const target = filePath(file), node = nodes.get(target)
  if (!node) throw failure('ENOENT', target)
  return follow && node.link ? nodeAt(node.link) : node
}

export function newNode(directory, mode = directory ? 0o700 : 0o600) {
  return { directory, mode, uid: 1000, ino: ++serial, dev: 1, mtimeMs: FIXED_NOW, ctimeMs: FIXED_NOW, data: Buffer.alloc(0) }
}

export function parentOf(file) {
  const parent = nodeAt(path.dirname(filePath(file)))
  if (!parent.directory) throw failure('ENOTDIR', file)
  if (!(parent.mode & 0o200)) throw failure('EACCES', file)
  return parent
}

export function statSync(file) {
  const node = nodeAt(file)
  return { ...node, size: node.data.length, mtime: new Date(node.mtimeMs), ctime: new Date(node.ctimeMs),
    isFile: () => !node.directory, isDirectory: () => node.directory, isSymbolicLink: () => false }
}

export function mkdirSync(file, options = {}) {
  const target = filePath(file)
  if (nodes.has(target)) {
    if (options.recursive && nodeAt(target).directory) return
    throw failure('EEXIST', target)
  }
  const parent = path.dirname(target)
  if (parent === target) throw failure('ENOENT', target)
  if (options.recursive && !nodes.has(parent)) mkdirSync(parent, options)
  parentOf(target).mtimeMs = FIXED_NOW + ++serial
  nodes.set(target, newNode(true, options.mode))
}

export function writeFileSync(file, data, options = {}) {
  const target = filePath(file)
  if (options.flag === 'wx' && nodes.has(target)) throw failure('EEXIST', target)
  const parent = parentOf(target)
  let node = nodes.get(target)
  if (node?.directory) throw failure('EISDIR', target)
  if (node && !(node.mode & 0o200)) throw failure('EACCES', target)
  if (!node) { node = newNode(false); nodes.set(target, node); parent.mtimeMs = FIXED_NOW + ++serial }
  node.data = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(String(data))
  node.mtimeMs = FIXED_NOW + ++serial; node.ctimeMs = node.mtimeMs
}

export function readFileSync(file, encoding) {
  const node = nodeAt(file)
  if (node.directory) throw failure('EISDIR', file)
  if (!(node.mode & 0o400)) throw failure('EACCES', file)
  return encoding ? node.data.toString(typeof encoding === 'string' ? encoding : encoding.encoding) : Buffer.from(node.data)
}

export function readdirSync(file, options) {
  const target = filePath(file), node = nodeAt(target)
  if (!node.directory) throw failure('ENOTDIR', file)
  if (!(node.mode & 0o400)) throw failure('EACCES', file)
  const names = [...nodes.keys()].filter((name) => name !== target && path.dirname(name) === target)
  return names.sort().map((name) => options?.withFileTypes ? { name: path.basename(name),
    isDirectory: () => nodes.get(name).directory, isFile: () => !nodes.get(name).directory && !nodes.get(name).link,
    isSymbolicLink: () => Boolean(nodes.get(name).link) } : path.basename(name))
}

export function rmSync(file, options = {}) {
  const target = filePath(file)
  if (!nodes.has(target)) { if (options.force) return; throw failure('ENOENT', target) }
  const children = [...nodes.keys()].filter((name) => name.startsWith(`${target}${path.sep}`))
  if (children.length && !options.recursive) throw failure('ENOTEMPTY', target)
  for (const name of children) nodes.delete(name)
  nodes.delete(target)
  const parent = nodes.get(path.dirname(target)); if (parent) parent.mtimeMs++
}

export function resetFiles() {
  nodes.clear()
  nodes.set(path.parse(path.resolve('/')).root, newNode(true))
  mkdirSync('/virtual/tmp', { recursive: true })
}
resetFiles()
