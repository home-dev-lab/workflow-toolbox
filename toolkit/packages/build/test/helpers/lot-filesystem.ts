import { Volume, createFsFromVolume } from 'memfs'
import type * as Native from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isUnder, onHostVolume } from '../../../../test-support/host-volume.mjs'

const checkout = fileURLToPath(new URL('../../../../../', import.meta.url))
const missing = (file: unknown) => Object.assign(new Error(`ENOENT: ${String(file)}`), { code: 'ENOENT' })

/** Runtime files are memory-only. Checked-in source and contract assets are read-only inputs. */
export function lotFilesystem(native: typeof Native) {
  const volume = new Volume()
  const memory = onHostVolume(createFsFromVolume(volume))
  memory.mkdirSync('/fixture/tmp', { recursive: true })
  let sequence = 0
  const input = (file: unknown) => {
    const name = file instanceof URL ? fileURLToPath(file) : file
    return typeof name === 'string' && isUnder(checkout, name)
  }
  const readFileSync = ((file: Native.PathOrFileDescriptor, ...args: unknown[]) => {
    if (input(file) && !memory.existsSync(file as string)) return Reflect.apply(native.readFileSync, native, [file, ...args])
    return Reflect.apply(memory.readFileSync, memory, [file, ...args])
  }) as typeof Native.readFileSync
  const files = { ...memory, constants: native.constants, readFileSync,
    realpathSync: Object.assign((file: Native.PathLike) => input(file) && !memory.existsSync(file)
      ? native.realpathSync(file) : memory.realpathSync(file), {
      native: (file: Native.PathLike) => input(file) && !memory.existsSync(file)
        ? native.realpathSync.native(file) : memory.realpathSync(file),
    }),
    mkdtempSync: (prefix: string) => { const dir = `${prefix}${++sequence}`; memory.mkdirSync(dir, { recursive: true }); return dir },
    existsSync: (file: Native.PathLike) => memory.existsSync(file) || (input(file) && native.existsSync(file)),
    readdirSync: ((file: Native.PathLike, ...args: unknown[]) => Reflect.apply(
      input(file) && !memory.existsSync(file) ? native.readdirSync : memory.readdirSync, memory, [file, ...args])) as typeof Native.readdirSync,
    statSync: ((file: Native.PathLike, ...args: unknown[]) => {
      const result = Reflect.apply(input(file) && !memory.existsSync(file) ? native.statSync : memory.statSync, memory, [file, ...args])
      if (!result) throw missing(file)
      return Object.assign(result, { mtimeMs: 1768478400000, ctimeMs: 1768478400000, mtime: new Date(1768478400000) })
    }) as typeof Native.statSync,
  }
  return files as unknown as typeof Native
}
