import type * as Fs from 'node:fs'
import { memoryFiles } from './memory-files.js'
import { fixtureKey } from './fixture-path.js'
import { hostDirectory } from '../../../../test-support/host-volume.mjs'

function descriptorFiles(memory: ReturnType<typeof memoryFiles>, now: number) {
  const base = memory.fs
  const descriptors = new Map<number, string>()
  const chunks = new Map<number, Buffer[]>()
  const positions = new Map<number, number>()
  const appendFileSync = (file: string, text: string) => {
    const entry = memory.entries.get(fixtureKey(file))
    if (!entry) { base.writeFileSync(file, text); return }
    entry.content = Buffer.concat([entry.content, Buffer.from(text)])
  }
  const io = descriptorState(base, memory, descriptors, chunks, positions, now)
  return { ...io, appendFileSync,
    readSync: (fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
      const start = position ?? positions.get(fd) ?? 0
      const count = base.readSync(fd, buffer, offset, length, start)
      if (position === null) positions.set(fd, start + count)
      return count
    },
    openSync: (file: string, flags: string | number, mode?: number) => {
      const fd = base.openSync(file, flags, mode)
      memory.calls.length = 0
      descriptors.set(fd, file)
      if (typeof flags === 'string' && flags.startsWith('w')) chunks.set(fd, [])
      return fd
    },
    writeSync: (fd: number, text: string) => {
      const pending = chunks.get(fd)
      if (pending) pending.push(Buffer.from(text))
      else appendFileSync(descriptors.get(fd)!, text)
      return Buffer.byteLength(text)
    },
  }
}

function descriptorState(base: ReturnType<typeof memoryFiles>['fs'], memory: ReturnType<typeof memoryFiles>,
  descriptors: Map<number, string>, chunks: Map<number, Buffer[]>, positions: Map<number, number>, now: number) {
  return {
    writeFileSync: (...args: Parameters<typeof base.writeFileSync>) => {
      base.writeFileSync(...args)
      if (typeof args[0] === 'number') chunks.delete(args[0])
      const file = typeof args[0] === 'number' ? descriptors.get(args[0])! : args[0]
      memory.entries.get(fixtureKey(file))!.mtimeMs = now
      memory.calls.length = 0
    },
    closeSync: (fd: number) => {
      const pending = chunks.get(fd)
      if (pending) memory.entries.get(fixtureKey(descriptors.get(fd)!))!.content = Buffer.concat(pending)
      chunks.delete(fd)
      positions.delete(fd)
      descriptors.delete(fd)
      base.closeSync(fd)
    },
  }
}

/** A case-owned filesystem, including descriptor writes and numeric utimes. */
export function memoryHost(now = 1_800_000_000_000) {
  const memory = memoryFiles(), base = memory.fs
  const files = { ...base, ...descriptorFiles(memory, now),
    statSync: (file: string, options?: { throwIfNoEntry?: boolean }) => {
      if (options?.throwIfNoEntry === false && !base.existsSync(file)) return undefined
      return base.statSync(file)
    },
    renameSync: (from: string, to: string) => {
      const source = fixtureKey(from), target = fixtureKey(to)
      base.renameSync(from, to)
      for (const [name, entry] of [...memory.entries]) {
        if (!name.startsWith(`${source}/`)) continue
        memory.entries.set(`${target}${name.slice(source.length)}`, entry)
        memory.entries.delete(name)
      }
    },
    utimesSync: (file: string, at: Date | number, modified: Date | number) =>
      base.utimesSync(file, new Date(Number(at) * (typeof at === 'number' ? 1000 : 1)),
        new Date(Number(modified) * (typeof modified === 'number' ? 1000 : 1))),
  }
  files.mkdirSync('/scratch', { recursive: true })
  return { files: files as unknown as typeof Fs, memory, tmpdir: () => hostDirectory('/scratch') }
}
