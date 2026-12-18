import * as realFs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const inRepository = (root, file) => typeof file === 'string' && file.startsWith(`${root}${path.sep}`)

// The repository root for repositoryReads, without a trailing separator, so `${root}${sep}` prefixes every file under it.
// fileURLToPath keeps a directory URL's trailing separator: `/` on POSIX, a backslash on Windows.
export function repositoryRoot(directoryUrl, toPath = fileURLToPath) {
  return toPath(directoryUrl).replace(/[\\/]+$/, '')
}

// Only committed fixture/source reads escape memory. Every write stays in the memory filesystem.
export function repositoryReads(fs, root) {
  for (const method of ['readFileSync', 'existsSync', 'statSync', 'lstatSync', 'readdirSync']) {
    const operation = fs[method]
    fs[method] = (file, ...args) => inRepository(root, file) ? realFs[method](file, ...args) : operation(file, ...args)
  }
  const realpath = fs.realpathSync
  fs.realpathSync = Object.assign((file) => inRepository(root, file)
    ? realFs.realpathSync(file) : realpath(file), { native: (file) => fs.realpathSync(file) })
  fs.opendirSync = (file) => {
    const entries = fs.readdirSync(file, { withFileTypes: true })
    return { readSync: () => entries.shift() ?? null, closeSync: () => {} }
  }
  repositoryDescriptors(fs, root)
  return fs
}

function repositoryDescriptors(fs, root) {
  const descriptors = new Set(), open = fs.openSync, close = fs.closeSync, fstat = fs.fstatSync
  fs.openSync = (file, flags, ...args) => {
    if (!inRepository(root, file)) return open(file, flags, ...args)
    if (flags & (realFs.constants.O_WRONLY | realFs.constants.O_RDWR | realFs.constants.O_CREAT)) throw new Error('repository writes forbidden')
    const fd = realFs.openSync(file, flags, ...args); descriptors.add(fd); return fd
  }
  fs.closeSync = (fd) => descriptors.delete(fd) ? realFs.closeSync(fd) : close(fd)
  fs.fstatSync = (fd) => descriptors.has(fd) ? realFs.fstatSync(fd) : fstat(fd)
  fs.readSync = (fd, ...args) => realFs.readSync(fd, ...args)
}
