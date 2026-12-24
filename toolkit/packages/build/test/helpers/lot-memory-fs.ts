import * as native from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
// @ts-expect-error shared repository adapter has no declarations
import { repositoryReads } from './unit-host-files.mjs'
// @ts-expect-error shared memory filesystem has no declarations
import { memoryFiles } from './unit-memory-files.mjs'
import { replaceSource } from './unit-host.mjs'
import { hostTmpdir } from '../../../../test-support/host-volume.mjs'

/** In-memory fixture filesystem; checkout reads are limited to committed inputs. */
export function fixtureFilesystem(now = () => 1_700_000_000_000): typeof native {
  const base = memoryFiles(now)
  base.mkdirSync('/tmp', { recursive: true })
  const links = new Map<string, string>()
  const canonical = (file: string): string => {
    const { root } = path.parse(file)
    let cursor = path.resolve(root)
    for (const part of file.slice(root.length).split(/[\\/]/).filter(Boolean)) {
      cursor = path.resolve(cursor, part)
      if (links.has(cursor)) cursor = canonical(links.get(cursor)!)
    }
    return cursor
  }
  const fs = { ...base }
  fs.readSync = descriptorReader(base)
  fs.renameSync = (from: string, to: string) => { if (from !== to) base.renameSync(from, to); else base.lstatSync(from) }
  for (const method of ['existsSync', 'readFileSync', 'writeFileSync', 'appendFileSync', 'mkdirSync', 'statSync', 'readdirSync', 'openSync']) {
    fs[method] = (file: string | number, ...args: unknown[]) => base[method](typeof file === 'string' ? canonical(file) : file, ...args)
  }
  fs.symlinkSync = (target: string, file: string) => { base.symlinkSync(target, file); links.set(path.resolve(file), target) }
  fs.rmSync = (file: string, options: object) => { links.delete(path.resolve(file)); return base.rmSync(file, options) }
  fs.realpathSync = Object.assign((file: string) => { const result = canonical(file); base.lstatSync(result); return result },
    { native: (file: string) => fs.realpathSync(file) })
  fs.readlinkSync = (file: string) => { const link = links.get(path.resolve(file)); if (link === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return link }
  fs.copyFileSync = (from: string, to: string) => fs.writeFileSync(to, fs.readFileSync(from))
  fs.accessSync = (file: string, mode = 0) => {
    const info = fs.statSync(file)
    if (mode & native.constants.X_OK && !(info.mode & 0o111)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
  }
  fs.cpSync = (from: string, to: string) => copyCheckout(fs, from, to)
  const readSync = fs.readSync
  const result = repositoryReads(fs, fileURLToPath(new URL('../../../../../', import.meta.url)).replace(/[\\/]$/, ''))
  result.readSync = readSync
  return result
}

function descriptorReader(base: typeof native) {
  const offsets = new Map<number, number>()
  return (fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
    const bytes = base.readFileSync(fd)
    const at = position ?? offsets.get(fd) ?? 0
    const count = bytes.copy(buffer, offset, at, at + length)
    if (position === null) offsets.set(fd, at + count)
    return count
  }
}

function copyCheckout(fs: typeof native, from: string, to: string) {
  fs.mkdirSync(to, { recursive: true })
  for (const entry of native.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name), target = path.join(to, entry.name)
    if (entry.isDirectory()) copyCheckout(fs, source, target)
    else {
      const bytes = native.readFileSync(source)
      fs.writeFileSync(target, bytes)
      if (entry.name.endsWith('.mjs')) replaceSource(target, bytes.toString('utf8'))
    }
  }
}

export const fixtureFs = fixtureFilesystem()
export const fixtureTmpdir = hostTmpdir
