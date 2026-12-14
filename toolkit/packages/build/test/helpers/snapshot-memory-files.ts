import { posix, resolve } from 'node:path'
import { memoryFiles } from './memory-files.js'
import { fixtureKey } from './fixture-path.js'
const { dirname } = posix

export function snapshotMemoryFiles() {
  const memory = memoryFiles(), base = memory.fs
  const links = new Map<string, string>()
  const descriptors = new Map<number, { path: string; position: number }>()
  let serial = 500
  const target = (file: string): string => {
    file = fixtureKey(file)
    for (const [link, value] of links) if (file === link || file.startsWith(`${link}/`)) return posix.resolve(dirname(link), /^[\\/]|^[A-Za-z]:/.test(value) ? fixtureKey(value) : value) + file.slice(link.length)
    return file
  }
  const lstatSync = (file: string) => links.has(fixtureKey(file)) ? { ...base.statSync(dirname(fixtureKey(file))), isDirectory: () => false, isFile: () => false, isSymbolicLink: () => true } : base.lstatSync(file)
  const realpath = (file: string) => {
    if (fixtureKey(file).startsWith('/proc/self/fd/')) return resolve(descriptors.get(Number(fixtureKey(file).split('/').at(-1)))!.path)
    return base.realpathSync(target(file))
  }
  const readdirSync = (file: string, options?: { withFileTypes?: boolean }) => {
    file = fixtureKey(file)
    const names = [...base.readdirSync(file) as string[], ...[...links.keys()].filter(link => dirname(link) === file).map(link => link.slice(file.length + 1))]
    return options?.withFileTypes ? names.map(name => ({ name, isDirectory: () => lstatSync(`${file}/${name}`).isDirectory(), isFile: () => lstatSync(`${file}/${name}`).isFile(), isSymbolicLink: () => links.has(`${file}/${name}`) })) : names
  }
  const fs = { ...base, lstatSync, statSync: (file: string) => base.statSync(target(file)), realpathSync: Object.assign(realpath, { native: realpath }),
    readdirSync, readlinkSync: (file: string) => links.get(fixtureKey(file))!, readFileSync: (file: string, encoding?: unknown) => base.readFileSync(target(file), encoding),
    symlinkSync: (value: string, file: string) => { base.statSync(dirname(fixtureKey(file))); links.set(fixtureKey(file), value) },
    existsSync: (file: string) => links.has(fixtureKey(file)) || base.existsSync(file),
    rmSync: (file: string, options = {}) => { links.delete(fixtureKey(file)); base.rmSync(file, options) } }
  const promises = asyncFiles(fs, open)
  function open(file: string, flags: string | number) {
    file = fixtureKey(file)
    if (flags === 'wx') base.writeFileSync(file, '', { flag: 'wx' })
    else if (links.has(file)) throw new Error('symlink open refused')
    const fd = ++serial; descriptors.set(fd, { path: file, position: 0 })
    return { fd, stat: async () => lstatSync(file), close: async () => { descriptors.delete(fd) },
      read: async (buffer: Buffer) => {
        const handle = descriptors.get(fd)!, bytes = base.readFileSync(file)
        const bytesRead = bytes.copy(buffer, 0, handle.position, handle.position + buffer.length)
        handle.position += bytesRead; return { bytesRead }
      }, write: async (buffer: Buffer, offset: number, length: number) => { base.writeFileSync(file, Buffer.concat([base.readFileSync(file), buffer.subarray(offset, offset + length)])); return { bytesWritten: length } } }
  }
  return { ...memory, fs, promises, links }
}

function asyncFiles(fs: { lstatSync: (file: string) => unknown; statSync: (file: string) => unknown; realpathSync: (file: string) => string;
  mkdirSync: (file: string) => unknown; readlinkSync: (file: string) => unknown; symlinkSync: (value: string, file: string) => unknown;
  readdirSync: (file: string, options: { withFileTypes: boolean }) => unknown[] }, open: (file: string, flags: string | number) => unknown) {
  return { lstat: async (file: string) => fs.lstatSync(file), stat: async (file: string) => fs.statSync(file), realpath: async (file: string) => fs.realpathSync(file),
    mkdir: async (file: string) => fs.mkdirSync(file), readlink: async (file: string) => fs.readlinkSync(file), symlink: async (value: string, file: string) => fs.symlinkSync(value, file),
    opendir: async (file: string) => ({ async *[Symbol.asyncIterator]() { for (const entry of fs.readdirSync(file, { withFileTypes: true })) yield entry } }),
    open: async (file: string, flags: string | number) => open(file, flags) }
}
