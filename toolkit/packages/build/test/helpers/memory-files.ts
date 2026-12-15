import { posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fixtureKey } from './fixture-path.js'
const { dirname } = posix

type Entry = { content: Buffer; directory: boolean; mode: number; mtimeMs: number; ino: number }
type Options = { recursive?: boolean; force?: boolean; mode?: number; withFileTypes?: boolean }
const failure = (code: string, path: string) => Object.assign(new Error(`${code}: ${path}`), { code })

class MemoryStorage {
  entries = new Map<string, Entry>()
  calls: Array<{ method: string; args: unknown[] }> = []
  descriptors = new Map<number, string>()
  links = new Map<string, string>()
  sequence = 0

  constructor() { this.put('/', true) }

  key = (path: unknown): string => {
    if (typeof path === 'number') return this.descriptors.get(path) ?? `/invalid-fd/${path}`
    const absolute = fixtureKey(path instanceof URL ? fileURLToPath(path) : String(path))
    for (const [from, to] of this.links) if (absolute === from || absolute.startsWith(`${from}/`)) return `${to}${absolute.slice(from.length)}`
    return absolute
  }

  entry = (path: unknown) => {
    const found = this.entries.get(this.key(path))
    if (!found) throw failure('ENOENT', String(path))
    return found
  }

  put = (path: string, directory: boolean, content = Buffer.alloc(0), mode = 0o700) => {
    this.entries.set(this.key(path), { directory, content, mode, mtimeMs: ++this.sequence, ino: this.sequence })
  }

  mkdirSync = (path: string, options: Options | number = {}) => {
    const opts = typeof options === 'number' ? { mode: options } : options
    const absolute = this.key(path)
    if (this.entries.has(absolute)) {
      if (opts.recursive && this.entry(absolute).directory) return
      throw failure('EEXIST', path)
    }
    const parent = dirname(absolute)
    if (opts.recursive && !this.entries.has(parent)) this.mkdirSync(parent, opts)
    if (!this.entry(parent).directory) throw failure('ENOTDIR', parent)
    this.put(absolute, true, Buffer.alloc(0), opts.mode)
  }

  writeFileSync = (path: string | number, content: string | Uint8Array, options?: unknown) => {
    this.calls.push({ method: 'writeFileSync', args: [path, content, options] })
    const absolute = this.key(path)
    if (!this.entry(dirname(absolute)).directory) throw failure('ENOTDIR', dirname(absolute))
    if (this.entries.get(absolute)?.directory) throw failure('EISDIR', absolute)
    if (typeof options === 'object' && options !== null && 'flag' in options && options.flag === 'wx' && this.entries.has(absolute)) throw failure('EEXIST', absolute)
    this.put(absolute, false, Buffer.from(content))
  }

  readFileSync(path: string | number, encoding: string): string
  readFileSync(path: string | number): Buffer
  readFileSync(path: string | number, encoding: unknown): string | Buffer
  readFileSync(path: string | number, encoding?: unknown): string | Buffer {
    this.calls.push({ method: 'readFileSync', args: [path, encoding] })
    const found = this.entry(path)
    if (found.directory) throw failure('EISDIR', String(path))
    return encoding ? found.content.toString() : Buffer.from(found.content)
  }

  readdirSync = (path: string, options: Options = {}) => {
    this.calls.push({ method: 'readdirSync', args: [path, options] })
    if (!this.entry(path).directory) throw failure('ENOTDIR', path)
    const names = [...this.entries.keys()].filter((name) => name !== this.key(path) && dirname(name) === this.key(path))
    return names.map((name) => options.withFileTypes ? {
      name: name.slice(this.key(path).length + (this.key(path) === '/' ? 0 : 1)),
      isDirectory: () => this.entry(name).directory, isFile: () => !this.entry(name).directory, isSymbolicLink: () => false,
    } : name.slice(this.key(path).length + (this.key(path) === '/' ? 0 : 1)))
  }

  statSync = (path: string) => {
    this.calls.push({ method: 'statSync', args: [path] })
    const found = this.entry(path)
    return { isDirectory: () => found.directory, isFile: () => !found.directory, isSymbolicLink: () => false,
      uid: 1000, mode: found.mode, mtimeMs: found.mtimeMs, ctimeMs: found.mtimeMs,
      mtime: new Date(found.mtimeMs), size: found.content.length, ino: found.ino, dev: 1, nlink: 1 }
  }

  rmSync = (path: string, options: Options = {}) => {
    const absolute = this.key(path)
    if (!this.entries.has(absolute) && !options.force) throw failure('ENOENT', path)
    for (const name of this.entries.keys()) if (name === absolute || (options.recursive && name.startsWith(`${absolute}/`))) this.entries.delete(name)
  }

  realpath = (path: string) => { this.entry(path); return resolve(this.key(path)) }

  renameSync = (from: string, to: string) => {
    const found = this.entry(from)
    this.entry(dirname(this.key(to)))
    this.entries.set(this.key(to), found)
    this.entries.delete(this.key(from))
  }

  appendFileSync = (path: string, content: string) => {
    const previous = this.entries.get(this.key(path))?.content ?? Buffer.alloc(0)
    this.writeFileSync(path, Buffer.concat([previous, Buffer.from(content)]))
  }

  openSync = (path: string, flags: string | number, mode?: number) => {
    if (typeof flags === 'string' && /[wa]/.test(flags)) {
      if (flags.includes('x') && this.entries.has(this.key(path))) throw failure('EEXIST', path)
      if (!this.entries.has(this.key(path)) || flags.startsWith('w')) this.writeFileSync(path, '')
      if (mode !== undefined) this.entry(path).mode = mode
    }
    this.entry(path)
    const fd = ++this.sequence
    this.descriptors.set(fd, this.key(path))
    return fd
  }

  readSync = (fd: number, buffer: Buffer, offset: number, length: number, position = 0) =>
    this.entry(fd).content.copy(buffer, offset, position, position + length)
}

function fileAdapter(storage: MemoryStorage) {
  const s = storage
  return { mkdirSync: s.mkdirSync, writeFileSync: s.writeFileSync, readFileSync: s.readFileSync.bind(s),
    readdirSync: s.readdirSync, statSync: s.statSync, lstatSync: s.statSync, rmSync: s.rmSync,
    existsSync: (path: string) => s.entries.has(s.key(path)), realpathSync: Object.assign(s.realpath, { native: s.realpath }),
    renameSync: s.renameSync, appendFileSync: s.appendFileSync,
    unlinkSync: (path: string) => s.rmSync(path), chmodSync: (path: string, mode: number) => { s.entry(path).mode = mode },
    utimesSync: (path: string, _atime: Date, mtime: Date) => { s.entry(path).mtimeMs = mtime.getTime() },
    copyFileSync: (from: string, to: string) => s.writeFileSync(to, s.entry(from).content),
    mkdtempSync: (prefix: string) => { const path = `${prefix}${++s.sequence}`; s.mkdirSync(path); return path },
    openSync: s.openSync, closeSync: (fd: number) => { s.descriptors.delete(fd) }, readSync: s.readSync,
    fstatSync: (fd: number) => s.statSync(s.key(fd)),
    linkSync: (from: string, to: string) => { if (s.entries.has(s.key(to))) throw failure('EEXIST', to); s.entry(dirname(s.key(to))); s.entries.set(s.key(to), s.entry(from)) },
    constants: { COPYFILE_EXCL: 1, O_NOFOLLOW: 131072, O_NONBLOCK: 2048, O_RDONLY: 0 },
    writeSync: (_fd: number, text: string) => text.length,
    opendirSync: (path: string) => {
      const names = s.readdirSync(path, { withFileTypes: true })
      return { readSync: () => names.shift() ?? null, closeSync: () => {} }
    },
    symlinkSync: (target: string, path: string, type?: string) => {
      if (type !== undefined && type !== 'junction') throw new Error(`unsupported link type: ${type}`)
      s.entry(target); s.entry(dirname(s.key(path))); s.links.set(s.key(path), s.key(target))
    },
  }
}

export function memoryFiles() {
  const storage = new MemoryStorage()
  return { fs: fileAdapter(storage), calls: storage.calls, entries: storage.entries }
}
