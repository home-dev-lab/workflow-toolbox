import { posix as path, resolve as hostResolve } from 'node:path'
import { fixtureKey } from './fixture-path.js'

type Entry = { kind: 'directory' | 'file' | 'link' | 'fifo'; value: string }
type Lookup = (file: string) => Entry

function metadata(entry: Entry) {
  return {
    isDirectory: () => entry.kind === 'directory',
    isFile: () => entry.kind === 'file',
    isSymbolicLink: () => entry.kind === 'link',
  }
}

function linkResolver(entries: Map<string, Entry>, lookup: Lookup) {
  const resolve = (file: string): string => {
    const parts = file.split(path.sep)
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join(path.sep)
      const entry = entries.get(prefix)
      if (entry?.kind === 'link') return resolve(path.resolve(path.dirname(prefix), /^[\\/]|^[A-Za-z]:/.test(entry.value) ? fixtureKey(entry.value) : entry.value, ...parts.slice(i)))
    }
    lookup(file)
    return file
  }
  return resolve
}

function directoryReader(entries: Map<string, Entry>, lookup: Lookup, resolve: (file: string) => string) {
  return (file: string) => {
    const real = resolve(file)
    if (lookup(real).kind !== 'directory') throw new Error('not a directory')
    const names = [...entries.keys()].filter(name => name !== real && path.dirname(name) === real)
    let cursor = 0
    let closed = false
    return {
      readSync: () => {
        if (closed) throw new Error('closed directory')
        const name = names[cursor++]
        return name === undefined ? null : { name: path.basename(name) }
      },
      closeSync: () => { closed = true },
    }
  }
}

function fixtureWriters(entries: Map<string, Entry>, lookup: Lookup) {
  let sequence = 0
  const put = (file: string, entry: Entry) => {
    file = fixtureKey(file)
    if (lookup(path.dirname(file)).kind !== 'directory') throw new Error('parent is not a directory')
    entries.set(file, entry)
  }
  const mkdirSync = (file: string) => put(file, { kind: 'directory', value: '' })
  return {
    mkdirSync,
    mkdtempSync: (prefix: string) => {
      const root = `${prefix}${++sequence}`
      entries.set(path.dirname(fixtureKey(root)), { kind: 'directory', value: '' })
      mkdirSync(root)
      return root
    },
    writeFileSync: (file: string, value: string) => put(file, { kind: 'file', value }),
    symlinkSync: (target: string, file: string) => put(file, { kind: 'link', value: target }),
    createSpecialFile: (command: string, args: string[]) => {
      if (command !== 'mkfifo' || args.length !== 1) throw new Error('expected mkfifo and exactly one path')
      put(args[0]!, { kind: 'fifo', value: '' })
    },
    rmSync: (file: string, options: { recursive: boolean; force: boolean }) => {
      file = fixtureKey(file)
      if (!options.recursive || !options.force) throw new Error('fixture cleanup must be recursive and forced')
      for (const name of entries.keys()) if (name === file || name.startsWith(`${file}${path.sep}`)) entries.delete(name)
    },
  }
}

// Only the narrow filesystem surface consumed by the walker is modelled.
export function createWalkMemory() {
  const entries = new Map<string, Entry>()
  const lookup = (file: string) => {
    const entry = entries.get(fixtureKey(file))
    if (!entry) throw Object.assign(new Error(`missing: ${hostResolve(file)}`), { code: 'ENOENT' })
    return entry
  }
  const resolveLink = linkResolver(entries, lookup)
  const resolve = (file: string) => resolveLink(fixtureKey(file))
  const { createSpecialFile, ...writers } = fixtureWriters(entries, lookup)
  return {
    fs: {
      ...writers,
      opendirSync: directoryReader(entries, lookup, resolve),
      lstatSync: (file: string) => metadata(lookup(path.join(resolve(path.dirname(fixtureKey(file))), path.basename(fixtureKey(file))))),
      statSync: (file: string) => metadata(lookup(resolve(file))),
      realpathSync: (file: string) => hostResolve(resolve(file)),
    },
    createSpecialFile,
  }
}
