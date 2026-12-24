import { Volume, createFsFromVolume } from 'memfs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type * as Fs from 'node:fs'
import { isUnder, onHostVolume } from '../../../../test-support/host-volume.mjs'

const repository = resolve(import.meta.dirname, '../../../../..')
const pathOf = (file: unknown) => file instanceof URL ? fileURLToPath(file) : String(file)
const checkedIn = (file: unknown) => typeof file !== 'number' && isAbsolute(pathOf(file)) && isUnder(repository, pathOf(file))

// Each Vitest file gets its own volume. Only checked-in inputs can use native IO.
export function lotSevenFiles(real: typeof Fs, now = Date.parse('2026-09-12T12:30:00Z')): typeof Fs & { default: typeof Fs } {
  const volume = new Volume()
  const files = onHostVolume(createFsFromVolume(volume)) as unknown as typeof Fs
  files.mkdirSync('/tmp', { recursive: true })
  let sequence = 0
  files.mkdtempSync = ((prefix: string) => {
    const directory = `${prefix}${++sequence}`
    files.mkdirSync(join(String(files.realpathSync(dirname(directory))), basename(directory)), { mode: 0o700 })
    return directory
  }) as typeof Fs.mkdtempSync
  deterministicWrites(files, new Date(now))
  const remove = files.rmSync
  files.rmSync = ((file: Fs.PathLike, options?: Fs.RmOptions) => {
    if (files.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return files.unlinkSync(file)
    return remove(file, options)
  }) as typeof Fs.rmSync
  deterministicStats(files, now)
  const adapter = { ...files }
  for (const name of ['readFileSync', 'statSync', 'lstatSync', 'existsSync', 'readdirSync'] as const) {
    const memory = files[name]
    Object.assign(adapter, { [name]: (file: unknown, ...args: unknown[]) => {
      const operation = checkedIn(file) ? real[name] : memory
      return Reflect.apply(operation, files, [file, ...args])
    } })
  }
  adapter.realpathSync = Object.assign((file: Fs.PathLike) => checkedIn(file)
    ? real.realpathSync(file) : files.realpathSync(file), {
    native: (file: Fs.PathLike) => adapter.realpathSync(file),
  }) as typeof Fs.realpathSync
  return { ...adapter, default: adapter }
}

function deterministicStats(files: typeof Fs, now: number) {
  for (const name of ['statSync', 'lstatSync', 'fstatSync'] as const) {
    const operation = files[name]
    Object.assign(files, { [name]: (...args: unknown[]) => {
      const info = Reflect.apply(operation, files, args)
      if (!info) return info
      return Object.assign(info, { atimeMs: now, ctimeMs: now, birthtimeMs: now,
        atime: new Date(now), ctime: new Date(now), birthtime: new Date(now) })
    } })
  }
}

function deterministicWrites(files: typeof Fs, instant: Date) {
  for (const name of ['mkdirSync', 'writeFileSync', 'appendFileSync', 'linkSync', 'symlinkSync', 'renameSync'] as const) {
    const operation = files[name]
    Object.assign(files, { [name]: (...args: unknown[]) => {
      const result = Reflect.apply(operation, files, args)
      const file = pathOf(args[name === 'linkSync' || name === 'symlinkSync' || name === 'renameSync' ? 1 : 0])
      for (const candidate of [file, dirname(file)]) {
        try { files.lutimesSync(candidate, instant, instant) } catch { /* Missing parents are modeled by memfs. */ }
      }
      return result
    } })
  }
}
