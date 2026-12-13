import * as fs from 'node:fs'
import { dirname } from 'node:path'

const modified = new Map<string, number>()
const NOW = 1_800_000_000_000
function touch(file: string) { modified.set(file, NOW) }
function writeFileSync(...args: Parameters<typeof fs.writeFileSync>) {
  fs.writeFileSync(...args)
  touch(String(args[0]))
  touch(dirname(String(args[0])))
}
function mkdirSync(...args: Parameters<typeof fs.mkdirSync>) {
  const result = fs.mkdirSync(...args)
  let current = String(args[0])
  while (!modified.has(current)) {
    touch(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return result
}
function appendFileSync(...args: Parameters<typeof fs.appendFileSync>) {
  fs.appendFileSync(...args)
  touch(String(args[0]))
}
function utimesSync(file: fs.PathLike, atime: fs.TimeLike, mtime: fs.TimeLike) {
  fs.utimesSync(file, atime, mtime)
  modified.set(String(file), typeof mtime === 'number' ? mtime * 1000 : new globalThis.Date(mtime).getTime())
}
function statSync(file: fs.PathLike) {
  const stat = fs.statSync(file)
  return { ...stat, mtimeMs: modified.get(String(file)) ?? NOW }
}
type FixtureFilesystem = Omit<typeof fs, 'mkdirSync' | 'statSync'> & { mkdirSync: typeof mkdirSync; statSync: typeof statSync }
export const fixtureFilesystem: FixtureFilesystem = { ...fs, writeFileSync, mkdirSync, appendFileSync, utimesSync, statSync }
