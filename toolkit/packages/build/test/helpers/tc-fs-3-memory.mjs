import { createHash } from 'node:crypto'
import { memoryFiles } from './unit-memory-files.mjs'

// Application state is virtual; moduleSandbox still reads committed module sources.
export function memoryHost() {
  const fs = memoryFiles(() => 1000)
  const open = fs.openSync, close = fs.closeSync, read = fs.readFileSync
  const descriptors = new Map()
  fs.openSync = (file, ...args) => {
    const fd = open(file, ...args)
    descriptors.set(fd, file)
    return fd
  }
  fs.closeSync = (fd) => { descriptors.delete(fd); close(fd) }
  fs.readSync = (fd, buffer, offset, length, position) => {
    if (!descriptors.has(fd)) throw new Error('unknown memory descriptor')
    return read(fd).copy(buffer, offset, position, position + length)
  }
  return { platform: 'linux', fs, getuid: () => 1000 }
}

export function fixtureCrypto() {
  let serial = 0
  return { createHash,
    randomBytes: (size) => { const bytes = Buffer.alloc(size); bytes.writeUInt32BE(++serial, size - 4); return bytes },
    randomUUID: () => `11111111-2222-4333-8444-${String(++serial).padStart(12, '0')}` }
}
