import nativeFs from 'node:fs'
import { isAbsolute, posix, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fixtureKey } from './fixture-path.js'
import { lotFilesystem } from './lot-filesystem.js'
import { runnerHost, windowsHost, type HostModel } from './host-model.mjs'
import { hostDirectory, hostSpelling, isUnder } from '../../../../test-support/host-volume.mjs'

const checkout = fileURLToPath(new URL('../../../../../', import.meta.url))
const windowsSpelling = /^[A-Za-z]:[\\/]|^\\\\/
// A Windows spelling is relative to a POSIX runner, whose cwd is the checkout: it never names a checkout file there.
const foreign = (name: string) => windowsSpelling.test(name) && !isAbsolute(name)

function pathKey(file: unknown) {
  const name = file instanceof URL ? fileURLToPath(file) : file
  if (typeof name !== 'string' || (!foreign(name) && isUnder(checkout, name))) return name
  return fixtureKey(name)
}

function pathSpelling(asked: string, answer: string) {
  if (windowsSpelling.test(asked)) {
    const { root } = win32.parse(asked)
    return win32.resolve(root, posix.relative(fixtureKey(root), fixtureKey(answer)))
  }
  return hostSpelling(asked, answer)
}

// Reuse the toolkit's memory volume, read-only checkout inputs and in-memory descriptor IO.
export function recoveryFiles(): typeof nativeFs {
  const memory = lotFilesystem(nativeFs)
  const files = { ...memory }
  for (const name of ['readFileSync', 'writeFileSync', 'appendFileSync', 'mkdirSync',
    'statSync', 'lstatSync', 'existsSync', 'readdirSync', 'openSync', 'rmSync', 'unlinkSync',
    'chmodSync', 'utimesSync', 'accessSync'] as const) {
    Reflect.set(files, name, (file: unknown, ...args: unknown[]) =>
      Reflect.apply(memory[name], memory, [pathKey(file), ...args]))
  }
  for (const name of ['copyFileSync', 'cpSync', 'renameSync', 'linkSync', 'symlinkSync'] as const) {
    Reflect.set(files, name, (from: unknown, to: unknown, ...args: unknown[]) =>
      Reflect.apply(memory[name], memory, [pathKey(from), pathKey(to), ...args]))
  }
  files.mkdtempSync = ((prefix: string) => {
    const directory = memory.mkdtempSync(pathKey(prefix) as string)
    return pathSpelling(prefix, directory)
  }) as typeof nativeFs.mkdtempSync
  const realpath = (file: nativeFs.PathLike) => {
    const name = file instanceof URL ? fileURLToPath(file) : String(file)
    return pathSpelling(name, String(memory.realpathSync(pathKey(file) as string)))
  }
  files.realpathSync = Object.assign(realpath, { native: realpath }) as typeof nativeFs.realpathSync
  files.writeFileSync = initialWrite(files)
  return files
}

// Native open(O_CREAT) permits the creating write even when the new file's final mode is read-only.
function initialWrite(files: typeof nativeFs): typeof nativeFs.writeFileSync {
  const write = files.writeFileSync
  return (file, data, options) => {
    if (typeof file === 'number' || typeof options !== 'object' || options === null
      || options.mode === undefined || files.existsSync(file)) return write(file, data, options)
    write(file, data, { ...options, mode: Number(options.mode) | 0o600 })
    files.chmodSync(file, options.mode)
  }
}

export function recoveryHost(windows = false): HostModel {
  const fs = recoveryFiles()
  fs.mkdirSync(hostDirectory('/fixture/tmp'), { recursive: true })
  return windows ? windowsHost(fs) : { ...runnerHost(), fs }
}
