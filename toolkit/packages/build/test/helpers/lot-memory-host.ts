import { beforeEach, afterEach, vi } from 'vitest'
import { memoryFilesystem } from '../../../../test-support/lot-memory-fs.mjs'
import { isUnder } from '../../../../test-support/host-volume.mjs'
import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'

const native = createRequire(import.meta.url)('node:fs') as typeof import('node:fs')
const memory = memoryFilesystem()
const toolkit = fileURLToPath(new URL('../../../../', import.meta.url))
const pathOf = (file: string | URL) => file instanceof URL || file.startsWith('file:') ? fileURLToPath(file) : file
const checkedIn = (file: string | URL | number) => typeof file !== 'number' && isAbsolute(pathOf(file)) && isUnder(toolkit, pathOf(file))
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(1_800_000_000_000) })
afterEach(() => vi.useRealTimers())
vi.doMock('node:fs', () => {
  const readFileSync = (file: string | URL, ...args: unknown[]) => {
    if (!memory.existsSync(file) && checkedIn(file)) {
      return Reflect.apply(native.readFileSync, native, [file, ...args])
    }
    return Reflect.apply(memory.readFileSync, memory, [file, ...args])
  }
  const files = { ...memory, readFileSync }
  return { ...files, default: files }
})
vi.doMock('node:fs/promises', () => ({ ...memory.promises, default: memory.promises }))
