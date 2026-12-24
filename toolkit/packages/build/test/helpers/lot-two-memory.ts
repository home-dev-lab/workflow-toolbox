import type * as Native from 'node:fs'
import { createRequire } from 'node:module'
import { createFsFromVolume, Volume } from 'memfs'
import { fileURLToPath } from 'node:url'

const volume = new Volume()
const native: typeof Native = createRequire(import.meta.url)('node:fs')
const memory = createFsFromVolume(volume)
const sourceRoot = fileURLToPath(new URL('../../../../../', import.meta.url))
let sequence = 0
memory.mkdirSync('/scratch', { recursive: true })

// Committed source is input to the VM, never application state. All fixture IO,
// including descriptors, permissions, binary contents and links, stays in memfs.
export const files: typeof Native = {
  ...memory,
  readFileSync: ((file: Native.PathOrFileDescriptor, ...args: unknown[]) => {
    if (typeof file === 'string' && file.startsWith(sourceRoot)) {
      return Reflect.apply(native.readFileSync, native, [file, ...args])
    }
    return Reflect.apply(memory.readFileSync, memory, [file, ...args])
  }) as typeof native.readFileSync,
  mkdtempSync: (prefix: string) => {
    const directory = `${prefix}${++sequence}`
    memory.mkdirSync(directory)
    return directory
  },
} as unknown as typeof Native

export const tmpdir = () => '/scratch'
