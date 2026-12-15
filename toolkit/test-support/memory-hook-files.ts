import { posix } from 'node:path'
const { basename, join, sep } = posix
const resolve = (...parts: string[]) => posix.resolve(...parts.map(file => file.replace(/\\/g, '/').replace(/^[A-Za-z]:\//, '/')))
const dirname = (file: string) => posix.dirname(resolve(file))

type Inode = { bytes: Buffer; mode: number; kind: 'file' | 'dir' | 'link'; target?: string; mtimeMs: number }
const files = new Map<string, Inode>()
const descriptors = new Map<number, Inode>()
let next = 1
export const instant = 1_900_000_000_000
const missing = () => Object.assign(new Error('missing file'), { code: 'ENOENT' })
const node = (path: string, follow = true): Inode => {
  const entry = files.get(resolve(path))
  if (!entry) throw missing()
  return follow && entry.kind === 'link' ? node(entry.target!) : entry
}
const inode = (file: string | number) => typeof file === 'number' ? descriptors.get(file)! : node(file)
export function resetFiles() { files.clear(); descriptors.clear(); next = 1; mkdirSync('/', { recursive: true }) }
export function mkdirSync(path: string, options: { recursive?: boolean } = {}) {
  path = resolve(path)
  if (options.recursive && path !== dirname(path) && !files.has(dirname(path))) mkdirSync(dirname(path), options)
  if (path !== dirname(path) && !files.has(dirname(path))) throw missing()
  files.set(path, { bytes: Buffer.alloc(0), mode: 0o755, kind: 'dir', mtimeMs: instant })
}
export function mkdtempSync(prefix: string) { const path = `${prefix}${next++}`; mkdirSync(path); return path }
export function writeFileSync(file: string | number, text: string | Buffer) {
  if (typeof file === 'string' && !files.has(resolve(file))) {
    node(dirname(file))
    files.set(resolve(file), { bytes: Buffer.alloc(0), mode: 0o644, kind: 'file', mtimeMs: instant })
  }
  inode(file).bytes = Buffer.from(text)
}
export function readFileSync(file: string | number, encoding: string): string {
  return inode(file).bytes.toString(encoding as BufferEncoding)
}
export function appendFileSync(file: string, text: string) {
  if (!existsSync(file)) writeFileSync(file, '')
  const entry = node(file); entry.bytes = Buffer.concat([entry.bytes, Buffer.from(text)])
}
export function existsSync(path: string) { try { node(path); return true } catch { return false } }
export function readdirSync(path: string): string[]
export function readdirSync(path: string, options: { withFileTypes: true }): { name: string; isDirectory: () => boolean; isFile: () => boolean }[]
export function readdirSync(path: string, options?: { withFileTypes: true }) {
  node(path)
  const children = [...files.keys()].filter((file) => file !== resolve(path) && dirname(file) === resolve(path))
  if (options?.withFileTypes) return children.map((file) => ({ name: basename(file),
    isDirectory: () => node(file, false).kind === 'dir', isFile: () => node(file, false).kind === 'file' }))
  return children.map((file) => basename(file))
}
function stat(entry: Inode) {
  return { size: entry.bytes.length, mode: entry.mode, mtimeMs: entry.mtimeMs,
    isFile: () => entry.kind === 'file', isDirectory: () => entry.kind === 'dir', isSymbolicLink: () => entry.kind === 'link' }
}
export const statSync = (path: string) => stat(node(path))
export const lstatSync = (path: string) => stat(node(path, false))
export const fstatSync = (fd: number) => stat(inode(fd))
export function chmodSync(path: string, mode: number) { node(path).mode = mode }
export function fchmodSync(fd: number, mode: number) { inode(fd).mode = mode }
export function utimesSync(path: string, _atime: Date, mtime: Date) { node(path).mtimeMs = mtime.getTime() }
export function symlinkSync(target: string, path: string) {
  node(dirname(path))
  files.set(resolve(path), { bytes: Buffer.alloc(0), mode: 0o777, kind: 'link', mtimeMs: instant, target: resolve(dirname(path), target) })
}
export function rmSync(path: string, _options: unknown = {}) {
  void _options
  for (const file of files.keys()) if (file === resolve(path) || file.startsWith(`${resolve(path)}${sep}`)) files.delete(file)
}
export function realpathSync(path: string): string {
  const entry = node(path, false)
  return entry.kind === 'link' ? realpathSync(entry.target!) : resolve(path)
}
realpathSync.native = realpathSync
export function renameSync(from: string, to: string) {
  node(dirname(to)); files.set(resolve(to), node(from, false)); files.delete(resolve(from))
}
export function openSync(path: string, flags: string, mode = 0o644) {
  if (flags === 'wx') {
    if (files.has(resolve(path))) throw Object.assign(new Error('exists'), { code: 'EEXIST' })
    writeFileSync(path, ''); chmodSync(path, mode)
  }
  const fd = next++; descriptors.set(fd, node(path)); return fd
}
export function closeSync(fd: number) { descriptors.delete(fd) }
export function readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number) {
  return inode(fd).bytes.copy(buffer, offset, position, position + length)
}
export function writeSync(fd: number, text: string | Buffer, offset = 0, length?: number, position?: number) {
  const entry = inode(fd), bytes = Buffer.from(text)
  if (typeof text === 'string') { entry.bytes = Buffer.concat([entry.bytes, bytes]); return bytes.length }
  const size = length ?? bytes.length, start = position ?? entry.bytes.length
  const result = Buffer.alloc(Math.max(entry.bytes.length, start + size))
  entry.bytes.copy(result); bytes.copy(result, start, offset, offset + size); entry.bytes = result
  return size
}
export const memoryFiles = { mkdirSync, mkdtempSync, writeFileSync, appendFileSync, readFileSync, existsSync, readdirSync, statSync,
  lstatSync, fstatSync, chmodSync, fchmodSync, utimesSync, symlinkSync, rmSync, realpathSync, renameSync, openSync, closeSync, readSync, writeSync }
export function prepareFiles() { resetFiles(); mkdirSync('/fixture', { recursive: true }) }
export const tempRoot = () => join('/fixture')
