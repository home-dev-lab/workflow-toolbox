import { isAbsolute, posix, sep } from 'node:path'
import { fixtureKey } from './fixture-path.js'
import { memoryFiles } from './memory-files.js'

// The key the shared double stores a path under. `posix.resolve` alone reads a Windows path (`D:\x`, `\x`) as relative.
const key = (file: string) => posix.resolve(fixtureKey(file))
const linkTarget = (link: string, target: string) => isAbsolute(target) ? key(target)
  : posix.resolve(posix.dirname(link), target.replaceAll(sep, '/'))

// Add the native filesystem details needed by lifecycle evidence without changing the shared double.
export function lotMemoryFiles() {
  const memory = memoryFiles(), base = memory.fs
  const links = new Map<string, string>()
  let serial = 0
  const canonical = (file: string): string => {
    let result = key(file)
    for (let hop = 0; hop < 40; hop++) {
      const link = [...links].find(([name]) => result === name || result.startsWith(`${name}/`))
      if (!link) return result
      result = linkTarget(link[0], link[1]) + result.slice(link[0].length)
    }
    throw Object.assign(new Error('ELOOP'), { code: 'ELOOP' })
  }
  const fs = { ...base }
  for (const method of ['readFileSync', 'writeFileSync', 'appendFileSync', 'statSync', 'mkdirSync', 'existsSync', 'readdirSync', 'openSync', 'chmodSync', 'utimesSync', 'copyFileSync'] as const) {
    Reflect.set(fs, method, (file: string | number, ...args: unknown[]) => Reflect.apply(base[method], base, [typeof file === 'string' ? canonical(file) : file, ...args]))
  }
  configureMetadata(memory, fs, canonical, links)
  configurePublication(memory, fs, canonical, links)
  fs.mkdtempSync = (prefix: string) => { const file = `${prefix}${++serial}`; fs.mkdirSync(file); return file }
  return { ...memory, fs, links, canonical }
}

type Memory = ReturnType<typeof memoryFiles>
type Files = Memory['fs']
function configureMetadata(memory: Memory, fs: Files, canonical: (file: string) => string, links: Map<string, string>) {
  const base = memory.fs
  const metadata = base.statSync
  fs.lstatSync = (file: string) => links.has(key(file))
    ? { ...metadata(posix.dirname(key(file))), isDirectory: () => false, isFile: () => false, isSymbolicLink: () => true }
    : metadata(canonical(file))
  fs.realpathSync = Object.assign((file: string) => { base.statSync(canonical(file)); return canonical(file) }, { native: (file: string) => fs.realpathSync(file) })
  fs.symlinkSync = (target: string, file: string) => { links.set(key(file), target) }
}

function configurePublication(memory: Memory, fs: Files, canonical: (file: string) => string, links: Map<string, string>) {
  const base = memory.fs
  fs.writeFileSync = (file, content, options?: unknown) => {
    const target = typeof file === 'string' ? canonical(file) : file
    const existing = memory.entries.get(typeof target === 'string' ? target : '')
    base.writeFileSync(target, content, options)
    const entry = memory.entries.get(typeof target === 'string' ? target : '')
    if (entry && existing) entry.ino = existing.ino
    if (entry && typeof options === 'object' && options !== null && 'mode' in options) entry.mode = Number(options.mode)
  }
  fs.appendFileSync = (file, content) => {
    const previous = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0)
    fs.writeFileSync(file, Buffer.concat([previous, Buffer.from(content)]))
  }
  fs.openSync = (file, flags, mode) => {
    const target = canonical(file)
    if (typeof flags === 'number' && (flags & 512)) base.writeFileSync(target, '')
    return base.openSync(target, flags, mode)
  }
  fs.renameSync = (from: string, to: string) => {
    const source = key(from), destination = key(to)
    links.delete(destination)
    const descendants = [...memory.entries].filter(([name]) => name === source || name.startsWith(source + '/'))
    for (const [name, entry] of descendants) { memory.entries.set(destination + name.slice(source.length), entry); memory.entries.delete(name) }
  }
  fs.rmSync = (file: string, options = {}) => {
    if (links.delete(key(file))) return
    base.rmSync(file, options)
  }
}
