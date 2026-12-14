import { constants } from 'node:fs'
import { posix as path } from 'node:path'
import { fileError } from './unit-memory-files.mjs'

function children(s, directory) {
  if (s.node(directory).kind !== 'directory') throw fileError('ENOTDIR')
  if (!(s.node(directory).mode & 0o400)) throw fileError('EACCES')
  return [...s.nodes.keys()].filter((file) => file !== s.key(directory) && path.dirname(file) === s.key(directory))
}

export function directoryOperations(s) {
  return {
    mkdirSync: (file, options = {}) => mkdir(s, file, options),
    mkdtempSync: (prefix) => {
      const file = `${prefix}${s.make('directory', 0o700).ino}`
      s.parent(file); s.nodes.set(s.key(file), s.make('directory', 0o700)); return file
    },
    readdirSync: (file, options) => children(s, file).map((name) => options?.withFileTypes ? {
      name: path.basename(name), isFile: () => s.node(name).kind === 'file',
      isDirectory: () => s.node(name).kind === 'directory', isSymbolicLink: () => s.node(name).kind === 'symlink',
    } : path.basename(name)),
    renameSync: (from, to) => rename(s, from, to),
    linkSync: (from, to) => { s.parent(to); exclusive(s, to); const entry = s.node(from); entry.nlink++; s.nodes.set(s.key(to), entry) },
    symlinkSync: (target, file) => { s.parent(file); exclusive(s, file); s.nodes.set(s.key(file), { ...s.make('symlink', 0o777), target }) },
    unlinkSync: (file) => { const entry = s.node(file); entry.nlink--; s.nodes.delete(s.key(file)) },
    rmdirSync: (file) => { if (children(s, file).length) throw fileError('ENOTEMPTY'); s.nodes.delete(s.key(file)) },
    rmSync: (file, options) => remove(s, file, options),
  }
}

function exclusive(s, file) {
  if (s.nodes.has(s.key(file))) throw fileError('EEXIST')
}

function mkdir(s, file, options) {
  const name = s.key(file)
  if (s.nodes.has(name)) { if (!options.recursive) throw fileError('EEXIST'); return }
  if (path.dirname(name) === name) throw fileError('ENOENT')
  if (options.recursive) mkdir(s, path.dirname(name), options)
  s.parent(name); s.nodes.set(name, s.make('directory', options.mode ?? 0o755))
}

function rename(s, from, to) {
  const entry = s.node(from); s.parent(to)
  if (s.nodes.has(s.key(to)) && s.node(to).kind === 'directory' && children(s, to).length) throw fileError('ENOTEMPTY')
  const descendants = [...s.nodes.entries()].filter(([name]) => name.startsWith(`${s.key(from)}${path.sep}`))
  s.nodes.set(s.key(to), entry); s.nodes.delete(s.key(from))
  for (const [name, value] of descendants) { s.nodes.set(s.key(to) + name.slice(s.key(from).length), value); s.nodes.delete(name) }
}

function remove(s, file, options = {}) {
  if (options.force && !s.nodes.has(s.key(file))) return
  const entry = s.node(file)
  if (entry.kind === 'directory') for (const child of children(s, file)) remove(s, child, options)
  s.nodes.delete(s.key(file))
}

function open(s, file, flags, mode = 0o600) {
  const value = typeof flags === 'string' ? stringFlags(flags) : flags
  const exists = s.nodes.has(s.key(file))
  if (exists && value & constants.O_EXCL) throw fileError('EEXIST')
  if (!exists) {
    if (!(value & constants.O_CREAT)) throw fileError('ENOENT')
    s.parent(file); s.nodes.set(s.key(file), s.make('file', mode))
  }
  const entry = s.node(file)
  if (entry.kind === 'symlink' && value & constants.O_NOFOLLOW) throw fileError('ELOOP')
  if (value & constants.O_TRUNC) entry.bytes = Buffer.alloc(0)
  const fd = s.make('fd', 0).ino
  s.descriptors.set(fd, { node: entry, flags: value, offset: 0 }); return fd
}

function stringFlags(flags) {
  const values = { r: constants.O_RDONLY, w: constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC,
    wx: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, a: constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND }
  if (!(flags in values)) throw new Error(`unsupported fixture flags: ${flags}`)
  return values[flags]
}

function write(s, fd, data, offset = 0, length, position) {
  const descriptor = s.descriptors.get(fd)
  if (!descriptor) throw fileError('EBADF')
  const bytes = Buffer.isBuffer(data) ? data.subarray(offset, offset + (length ?? data.length)) : Buffer.from(data)
  const at = descriptor.flags & constants.O_APPEND ? descriptor.node.bytes.length : position ?? descriptor.offset
  const next = Buffer.alloc(Math.max(descriptor.node.bytes.length, at + bytes.length))
  descriptor.node.bytes.copy(next); bytes.copy(next, at)
  descriptor.node.bytes = next; descriptor.node.mtimeMs = s.now(); descriptor.offset = at + bytes.length
  return bytes.length
}

function read(s, file, encoding) {
  if (typeof file !== 'number' && !(s.node(path.dirname(s.key(file))).mode & 0o100)) throw fileError('EACCES')
  const entry = typeof file === 'number' ? s.descriptors.get(file)?.node : s.node(file)
  if (!entry) throw fileError('EBADF')
  if (entry.kind === 'directory') throw fileError('EISDIR')
  return encoding ? entry.bytes.toString(typeof encoding === 'string' ? encoding : encoding.encoding) : Buffer.from(entry.bytes)
}

export function descriptorOperations(s) {
  return {
    openSync: (file, flags, mode) => open(s, file, flags, mode),
    closeSync: (fd) => { s.descriptors.delete(fd) },
    fsyncSync: (fd) => { if (!s.descriptors.has(fd)) throw fileError('EBADF') },
    ftruncateSync: (fd, size) => { const d = s.descriptors.get(fd); const bytes = Buffer.alloc(size); d.node.bytes.copy(bytes); d.node.bytes = bytes },
    readFileSync: (file, encoding) => read(s, file, encoding),
    writeSync: (fd, ...args) => write(s, fd, ...args),
    writeFileSync: (file, data, options) => writeFile(s, file, data, options),
    appendFileSync: (file, data) => writeFile(s, file, data, { flag: 'a' }),
  }
}

function writeFile(s, file, data, options = {}) {
  if (typeof file === 'number') { write(s, file, data); return }
  const fd = open(s, file, options.flag ?? 'w', options.mode)
  try { write(s, fd, data) } finally { s.descriptors.delete(fd) }
}
