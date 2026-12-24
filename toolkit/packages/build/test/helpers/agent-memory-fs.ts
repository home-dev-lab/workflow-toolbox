import { posix as path } from 'node:path'
import assert from 'node:assert/strict'
import { fixtureKey } from './fixture-path.js'
import { hostSpelling } from '../../../../test-support/host-volume.mjs'

type Entry = { kind: 'dir' | 'file' | 'link' | 'pipe'; text: string }
const entries = new Map<string, Entry>()
const handles = new Map<number, Entry>()
let sequence = 0
const key = (file: string) => fixtureKey(file)
const failure = (code: string, file: string) => Object.assign(new Error(`${code}: ${file}`), { code })

function canonical(file: string, followLast = true, hops = 0): string {
  if (hops > 40) throw failure('ELOOP', file)
  const absolute = key(file)
  const parsed = path.parse(absolute)
  let cursor = parsed.root
  const parts = absolute.slice(cursor.length).split(path.sep).filter(Boolean)
  for (const [index, part] of parts.entries()) {
    cursor = path.join(cursor, part)
    const entry = entries.get(cursor)
    if (entry?.kind === 'link' && (followLast || index < parts.length - 1)) {
      const target = /^[\\/]|^[A-Za-z]:/.test(entry.text) ? key(entry.text) : entry.text
      return canonical(path.join(path.resolve(path.dirname(cursor), target), ...parts.slice(index + 1)), followLast, hops + 1)
    }
  }
  return cursor
}

function lookup(file: string, followLast = true): Entry {
  const entry = entries.get(canonical(file, followLast))
  if (!entry) throw failure('ENOENT', file)
  return entry
}

function metadata(entry: Entry) {
  return { size: Buffer.byteLength(entry.text), isDirectory: () => entry.kind === 'dir',
    isFile: () => entry.kind === 'file', isSymbolicLink: () => entry.kind === 'link' }
}

function mkdirSync(file: string, options?: { recursive?: boolean }): void {
  const absolute = key(file)
  if (absolute === path.dirname(absolute)) { entries.set(absolute, { kind: 'dir', text: '' }); return }
  if (options?.recursive && !existsSync(path.dirname(absolute))) mkdirSync(path.dirname(absolute), options)
  assert.equal(lookup(path.dirname(absolute)).kind, 'dir', 'mkdir requires an existing parent')
  entries.set(canonical(absolute), { kind: 'dir', text: '' })
}

function existsSync(file: string): boolean {
  try { lookup(file); return true } catch { return false }
}

function writeFileSync(file: string, text: string): void {
  assert.equal(lookup(path.dirname(key(file))).kind, 'dir', 'writes require an existing parent')
  entries.set(canonical(file), { kind: 'file', text })
}

function unlinkSync(file: string): void {
  const resolved = canonical(file, false)
  if (!entries.delete(resolved)) throw failure('ENOENT', file)
}

function readdirSync(file: string): string[] {
  assert.equal(lookup(file).kind, 'dir')
  const resolved = canonical(file)
  return [...entries.keys()].filter((name) => path.dirname(name) === resolved && name !== resolved).map((name) => path.basename(name))
}

function rmSync(file: string): void {
  const resolved = canonical(file, false)
  for (const name of entries.keys()) if (name === resolved || name.startsWith(`${resolved}${path.sep}`)) entries.delete(name)
}

function renameSync(from: string, to: string): void {
  assert.equal(lookup(path.dirname(key(to))).kind, 'dir', 'rename requires an existing parent')
  const entry = lookup(from, false)
  entries.set(canonical(to, false), entry)
  unlinkSync(from)
}

function opendirSync(file: string) {
  const names = readdirSync(file)
  let index = 0
  return { readSync: () => index < names.length ? { name: names[index++]! } : null, closeSync() {} }
}

function openSync(file: string, flags: number) {
  assert.equal(flags, 2048, 'bounded readers use O_RDONLY | O_NONBLOCK')
  const fd = ++sequence
  handles.set(fd, lookup(file))
  return fd
}

function readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number) {
  const entry = handles.get(fd)
  assert(entry, 'read requires an open descriptor')
  assert.equal(entry.kind, 'file', 'special files must be rejected before read')
  return Buffer.from(entry.text).copy(buffer, offset, position, position + length)
}

export function createAgentSpecialEntry(command: string, args: string[]): void {
  assert.equal(command, 'mkfifo')
  assert.equal(args.length, 1)
  assert.equal(lookup(path.dirname(key(args[0]!))).kind, 'dir')
  entries.set(canonical(args[0]!, false), { kind: 'pipe', text: '' })
}

export const agentMemoryFs = {
  constants: { O_RDONLY: 0, O_NONBLOCK: 2048 },
  mkdirSync, existsSync, writeFileSync, unlinkSync, readdirSync, rmSync, renameSync, opendirSync, openSync, readSync,
  rmdirSync: unlinkSync,
  mkdtempSync(prefix: string) { const root = `${prefix}${++sequence}`; mkdirSync(root, { recursive: true }); return root },
  readFileSync(file: string, encoding: string) { assert.equal(encoding, 'utf8'); return lookup(file).text },
  symlinkSync(target: string, file: string) {
    assert.equal(lookup(path.dirname(key(file))).kind, 'dir')
    entries.set(canonical(file, false), { kind: 'link', text: target })
  },
  readlinkSync: (file: string) => lookup(file, false).text,
  lstatSync: (file: string) => metadata(lookup(file, false)),
  statSync: (file: string) => metadata(lookup(file)),
  realpathSync(file: string) { lookup(file); return hostSpelling(file, canonical(file)) },
  fstatSync(fd: number) { const entry = handles.get(fd); assert(entry); return metadata(entry) },
  closeSync(fd: number) { assert(handles.delete(fd), 'close requires an open descriptor') },
}
