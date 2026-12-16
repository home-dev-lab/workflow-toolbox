import { dirname, join } from 'node:path'

/** Scoped application files only; module source loading remains in moduleSandbox. */
export function toolkitFilesystem() {
  const files = new Map<string, string>()
  const directories = new Set<string>()
  let sequence = 0
  function root(tag: string) {
    const path = join('/fixture', `${tag}-${++sequence}`)
    directories.add(path)
    return path
  }
  function mkdirSync(path: string, options: { recursive: boolean }) {
    if (!options.recursive) throw new Error('ERR_UNMODELLED_FS: mkdir options')
    directories.add(path)
    if (dirname(path) !== path) mkdirSync(dirname(path), options)
  }
  function writeFileSync(path: string, text: string, encoding?: string) {
    if (encoding !== undefined && encoding !== 'utf8') throw new Error('ERR_UNMODELLED_FS: encoding')
    if (!directories.has(dirname(path))) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
    files.set(path, text)
  }
  function readFileSync(path: string, encoding: string) {
    if (encoding !== 'utf8') throw new Error('ERR_UNMODELLED_FS: encoding')
    if (!files.has(path)) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
    return files.get(path)!
  }
  return { root, mkdirSync, writeFileSync, readFileSync,
    existsSync: (path: string) => files.has(path) || directories.has(path),
    reset: () => { files.clear(); directories.clear(); sequence = 0 },
  }
}
