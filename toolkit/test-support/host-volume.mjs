import path from 'node:path'

// An in-memory volume has no drive letters. On Windows it drops the drive of every path it is given and answers with
// `/` separators, where the real host always answers a fully qualified path (`C:\Users\...`). A program that resolves
// a path (`path.resolve`, `realpath`) then never recognises the directory its fixture was given, and finds nothing.
// These helpers give a fixture the spelling the host itself would give. On POSIX they change nothing.

/** A fixture directory as the host would spell it: absolute, with the drive on Windows. */
export const hostDirectory = (directory, paths = path) => paths.resolve(directory)

/** `os.tmpdir()` of a fixture whose temporary directory is `/tmp` on its volume. */
export const hostTmpdir = () => hostDirectory('/tmp')

/** What a drive-less volume answered about `asked`, spelled as the host spells it, on the drive of `asked`. */
export function hostSpelling(asked, answer, paths = path) {
  if (paths.sep === '/') return answer
  if (/^[A-Za-z]:/.test(answer)) return paths.normalize(answer)
  return paths.join(paths.parse(paths.resolve(asked)).root, answer)
}

/** True for `root` itself and for every file below it, whichever separator the caller wrote. */
export function isUnder(root, file, paths = path) {
  const directory = paths.resolve(root), candidate = paths.resolve(file)
  return candidate === directory || candidate.startsWith(directory.endsWith(paths.sep) ? directory : directory + paths.sep)
}

const X_OK = 1
const volumeSpelling = (file, paths) => paths.resolve(String(file)).replace(/^[A-Za-z]:/, '').replaceAll('\\', '/')

/** Makes the memfs calls whose answer differs from the host's behave as they do on the host. Changes `files`. */
export function onHostVolume(files, paths = path) {
  if (paths.sep === '/') return files
  const { accessSync, cpSync, realpathSync } = files
  const realpath = (file, ...args) => hostSpelling(String(file), String(realpathSync(file, ...args)), paths)
  files.realpathSync = Object.assign(realpath, { native: realpath })
  // memfs creates the parents of a copy only when the destination is written with `/`.
  files.cpSync = (from, to, options) => cpSync(volumeSpelling(from, paths), volumeSpelling(to, paths), options)
  // Windows files have no execute bit: an existing file always passes X_OK.
  files.accessSync = (file, mode = 0) => accessSync(file, mode & ~X_OK)
  return files
}

/** Windows refuses a rename over a file someone holds open; a memory volume replaces it. Changes `files`. */
export function refuseRenameOverOpenFile(files, windows = process.platform === 'win32', paths = path) {
  if (!windows) return files
  const { openSync, closeSync, renameSync } = files
  const held = new Map()
  files.openSync = (file, ...args) => {
    const fd = openSync(file, ...args)
    held.set(fd, paths.resolve(String(file)))
    return fd
  }
  files.closeSync = (fd) => { held.delete(fd); return closeSync(fd) }
  files.renameSync = (from, to) => {
    if (![...held.values()].includes(paths.resolve(String(to)))) return renameSync(from, to)
    throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: 'EPERM' })
  }
  return files
}
