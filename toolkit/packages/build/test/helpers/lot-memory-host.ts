import { beforeEach, afterEach, vi } from 'vitest'
import { memoryFilesystem } from '../../../../test-support/lot-memory-fs.mjs'
import { createRequire } from 'node:module'

const native = createRequire(import.meta.url)('node:fs') as typeof import('node:fs')
const memory = memoryFilesystem()
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(1_800_000_000_000) })
afterEach(() => vi.useRealTimers())
vi.doMock('node:fs', () => {
  const readFileSync = (file: string, ...args: unknown[]) => {
    if (!memory.existsSync(file) && String(file).includes('/toolkit/')) {
      return Reflect.apply(native.readFileSync, native, [file, ...args])
    }
    return Reflect.apply(memory.readFileSync, memory, [file, ...args])
  }
  const files = { ...memory, readFileSync }
  return { ...files, default: files }
})
vi.doMock('node:fs/promises', () => ({ ...memory.promises, default: memory.promises }))
