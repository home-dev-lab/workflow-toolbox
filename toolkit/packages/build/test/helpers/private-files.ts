import * as fs from 'node:fs'
import * as promises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fixtureKey } from './fixture-path.js'

type Entry = { content: Buffer; directory: boolean; mode: number; mtimeMs: number; ino: number }

// The Git double consumes a read-only view of real files; filesystem semantics stay native.
function entriesUnder(root: string, entries = new Map<string, Entry>()) {
  for (const name of fs.readdirSync(root)) {
    const file = join(root, name), stat = fs.lstatSync(file)
    entries.set(fixtureKey(file), { content: stat.isFile() ? fs.readFileSync(file) : stat.isSymbolicLink() ? Buffer.from(fs.readlinkSync(file)) : Buffer.alloc(0),
      directory: stat.isDirectory(), mode: stat.isSymbolicLink() ? 0o120000 : stat.mode & 0o777, mtimeMs: stat.mtimeMs, ino: stat.ino })
    if (stat.isDirectory()) entriesUnder(file, entries)
  }
  return entries
}

export function privateFiles(tag: string) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), `${tag}-`)))
  return { fs, promises, root, get entries() { return entriesUnder(root) },
    dispose: () => fs.rmSync(root, { recursive: true, force: true }) }
}
