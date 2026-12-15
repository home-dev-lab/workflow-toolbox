import { posix } from 'node:path'

type Entry = { kind: 'file' | 'directory' | 'link', text: string, mtimeMs: number, mode: number }
const entries = new Map<string, Entry>([[posix.resolve('/'), { kind: 'directory', text: '', mtimeMs: 0, mode: 0o700 }]])
let sequence = 0
const descriptors = new Map<number, Entry>()
const key = (file: string) => posix.resolve(file.replace(/\\/g, '/').replace(/^[A-Za-z]:\//, '/'))
const error = (code: string, file: string) => Object.assign(new Error(`${code}: ${file}`), { code })

function entry(file: string): Entry {
  const found = entries.get(key(file))
  if (!found) throw error('ENOENT', file)
  return found
}

function writableParent(file: string) {
  const parent = entry(posix.dirname(key(file)))
  if (parent.kind !== 'directory') throw error('ENOTDIR', file)
  if (!(parent.mode & 0o200)) throw error('EACCES', file)
}

export function mkdirSync(file: string, options?: { recursive?: boolean }) {
  const absolute = key(file)
  if (entries.has(absolute)) {
    if (entry(file).kind !== 'directory') throw error('ENOTDIR', file)
    if (!options?.recursive) throw error('EEXIST', file)
    return
  }
  const parent = posix.dirname(absolute)
  if (parent === absolute) throw error('ENOENT', file)
  if (options?.recursive) mkdirSync(parent, options)
  writableParent(file)
  entries.set(absolute, { kind: 'directory', text: '', mtimeMs: 0, mode: 0o700 })
}

export function mkdtempSync(prefix: string) {
  const file = `${prefix}${++sequence}`
  mkdirSync(file, { recursive: true })
  return key(file)
}

export const tmpdir = () => '/scratch'
export const existsSync = (file: string) => entries.has(key(file))

export function writeFileSync(file: string, text: string) {
  writableParent(file)
  const found = entries.get(key(file))
  const value = { kind: 'file' as const, text: String(text), mtimeMs: 1_800_000_000_000, mode: 0o600 }
  if (found) Object.assign(found, value)
  else entries.set(key(file), value)
}

export function readFileSync(file: string | number, _encoding: string): string {
  const found = typeof file === 'number' ? descriptors.get(file)! : entry(file)
  if (found.kind === 'link') return readFileSync(found.text, _encoding)
  if (found.kind !== 'file') throw error('EISDIR', String(file))
  return found.text
}

export function readdirSync(file: string, options?: { withFileTypes?: boolean }) {
  if (entry(file).kind !== 'directory') throw error('ENOTDIR', file)
  const names = [...entries.keys()].filter(name => name !== key(file) && posix.dirname(name) === key(file))
  if (!options?.withFileTypes) return names.map(name => posix.basename(name))
  return names.map(name => ({ name: posix.basename(name), ...lstatSync(name) }))
}

export function lstatSync(file: string) {
  const found = entry(file)
  return { mtimeMs: found.mtimeMs, size: Buffer.byteLength(found.text),
    isDirectory: () => found.kind === 'directory', isSymbolicLink: () => found.kind === 'link', isFile: () => found.kind === 'file' }
}

export const statSync = lstatSync
export function utimesSync(file: string, _at: Date | number, modified: Date | number) {
  entry(file).mtimeMs = typeof modified === 'number' ? modified * 1000 : modified.getTime()
}
export function chmodSync(file: string, mode: number) { entry(file).mode = mode }
export function symlinkSync(target: string, file: string) {
  writableParent(file)
  entries.set(key(file), { kind: 'link', text: key(target), mtimeMs: 0, mode: 0o600 })
}
export function unlinkSync(file: string) { entry(file); entries.delete(key(file)) }
export function rmSync(file: string, _options: { recursive: boolean, force: boolean, maxRetries?: number, retryDelay?: number }) {
  void _options
  for (const name of entries.keys()) if (name === key(file) || name.startsWith(`${key(file)}${posix.sep}`)) entries.delete(name)
}
export function copyFileSync(from: string, to: string) { writeFileSync(to, readFileSync(from, 'utf8')) }
export function openSync(file: string, flags: string) {
  if (flags !== 'r') throw new Error(`unsupported open flags: ${flags}`)
  const fd = ++sequence; descriptors.set(fd, entry(file)); return fd
}
export function closeSync(fd: number) { descriptors.delete(fd) }
export function fstatSync(fd: number) {
  const found = descriptors.get(fd)!
  return { mtimeMs: found.mtimeMs, size: Buffer.byteLength(found.text) }
}
export function readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number) {
  return Buffer.from(descriptors.get(fd)!.text).copy(buffer, offset, position, position + length)
}

export function renameSync(from: string, to: string) {
  writableParent(to)
  const found = entry(from)
  entries.set(key(to), found)
  entries.delete(key(from))
}
export function appendFileSync(file: string, text: string) {
  const previous = existsSync(file) ? readFileSync(file, 'utf8') : ''
  writeFileSync(file, previous + text)
}
export const realpathSync = (file: string) => key(file)
export const promises = {
  readFile: async (file: string, encoding: string) => readFileSync(file, encoding),
  readdir: async (file: string, options?: { withFileTypes?: boolean }) => readdirSync(file, options),
  lstat: async (file: string) => lstatSync(file),
  writeFile: async (file: string, text: string) => writeFileSync(file, text),
  rename: async (from: string, to: string) => renameSync(from, to),
  unlink: async (file: string) => unlinkSync(file),
}
