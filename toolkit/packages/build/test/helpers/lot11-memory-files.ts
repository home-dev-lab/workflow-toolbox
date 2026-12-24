import * as native from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
// @ts-expect-error shared memory filesystem has no declarations
import { memoryFiles } from './unit-memory-files.mjs'

const repository = fileURLToPath(new URL('../../../../../', import.meta.url))

/** Mutable fixtures live in memory; only committed source/contract inputs use the checkout. */
export function lotMemoryFiles() {
  const base = memoryFiles(() => 1_800_000_000_000)
  const links = new Map<string, string>()
  const canonical = (file: unknown): string => {
    const name = resolve(file instanceof URL ? fileURLToPath(file) : String(file))
    for (const [from, to] of links) {
      if (name === from || name.startsWith(`${from}${sep}`)) return canonical(to + name.slice(from.length))
    }
    return name
  }
  const files = { ...base }
  for (const method of ['readFileSync', 'writeFileSync', 'appendFileSync', 'existsSync', 'statSync', 'mkdirSync', 'readdirSync', 'openSync', 'chmodSync'] as const) {
    files[method] = (file: unknown, ...args: unknown[]) => {
      if (typeof file === 'number') return base[method](file, ...args)
      const name = canonical(file)
      if (method === 'openSync' && name.startsWith(repository) && !base.existsSync(name)) {
        base.mkdirSync(dirname(name), { recursive: true })
        base.writeFileSync(name, native.readFileSync(name))
      }
      if (name.startsWith(repository) && !base.existsSync(name)) return Reflect.apply(native[method], native, [name, ...args])
      return base[method](name, ...args)
    }
  }
  installMetadata(files, base, links, canonical)
  installDescriptors(files, base)
  files.mkdirSync('/virtual/tmp', { recursive: true })
  return files as typeof native
}

function installMetadata(files: ReturnType<typeof memoryFiles>, base: ReturnType<typeof memoryFiles>, links: Map<string, string>, canonical: (file: unknown) => string) {
  files.realpathSync = Object.assign((file: unknown) => { files.statSync(file); return canonical(file) }, { native: (file: unknown) => files.realpathSync(file) })
  files.symlinkSync = (target: string, file: string) => {
    base.symlinkSync(resolve(dirname(file), target), file)
    links.set(resolve(file), resolve(dirname(file), target))
  }
  files.readlinkSync = (file: string) => links.get(resolve(file))
  files.lstatSync = (file: string) => resolve(file).startsWith(repository) && !base.existsSync(file) ? native.lstatSync(file) : base.lstatSync(resolve(file))
  files.utimesSync = (file: string, at: native.TimeLike, modified: native.TimeLike) =>
    base.utimesSync(canonical(file), at, modified instanceof Date ? modified.getTime() : Number(modified) * 1000)
  files.rmSync = (file: string, options: object) => { links.delete(resolve(file)); base.rmSync(resolve(file), options) }
  files.unlinkSync = (file: string) => { links.delete(resolve(file)); base.unlinkSync(resolve(file)) }
  files.copyFileSync = (from: string, to: string) => files.writeFileSync(to, files.readFileSync(from))
  files.cpSync = (from: string, to: string) => copyTree(files, from, to)
}

function installDescriptors(files: ReturnType<typeof memoryFiles>, base: ReturnType<typeof memoryFiles>) {
  files.readSync = (fd: number, buffer: Buffer, offset: number, length: number, position = 0) =>
    base.readFileSync(fd).copy(buffer, offset, position, position + length)
  files.accessSync = (file: string) => { files.statSync(file) }
  files.opendirSync = (file: string) => {
    const entries = files.readdirSync(file, { withFileTypes: true })
    return { readSync: () => entries.shift() ?? null, closeSync() {} }
  }
}

function copyTree(files: typeof native, from: string, to: string): void {
  if (!files.statSync(from).isDirectory()) { files.copyFileSync(from, to); return }
  files.mkdirSync(to, { recursive: true })
  for (const name of files.readdirSync(from)) copyTree(files, resolve(from, name), resolve(to, name))
}

export const lotFiles = lotMemoryFiles()
export const { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
  readdirSync, chmodSync, linkSync, lstatSync, openSync, statSync, symlinkSync, unlinkSync, utimesSync } = lotFiles
export const tmpdir = () => resolve('/virtual/tmp')
