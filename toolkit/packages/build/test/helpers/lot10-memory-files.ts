import * as fs from 'node:fs'
import { memoryFiles } from './memory-files.js'
import { join } from 'node:path'

// A fresh fixture volume per test module. Source loading remains the loader's job.
export function lotMemoryFiles(repository?: string) {
  const memory = memoryFiles()
  memory.fs.mkdirSync('/fixture/tmp', { recursive: true })
  memory.fs.mkdirSync('/tmp', { recursive: true })
  const files = memory.fs as unknown as typeof fs
  const mkdir = files.mkdirSync
  files.mkdirSync = ((file: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
    const existed = files.existsSync(file)
    mkdir(file, options)
    return options?.recursive && !existed ? String(file) : undefined
  }) as typeof mkdir
  files.rmdirSync = file => files.rmSync(file)
  files.accessSync = file => { files.statSync(file) }
  const write = files.writeFileSync
  files.writeFileSync = ((file: fs.PathOrFileDescriptor, data: string | Uint8Array, options?: fs.WriteFileOptions) => {
    write(file, data, options)
    if (typeof file !== 'number' && typeof options === 'object' && options?.mode !== undefined) {
      files.chmodSync(file, Number(options.mode))
    }
  }) as typeof write
  const stat = files.statSync
  ;(files as { statSync: unknown }).statSync = ((file: fs.PathLike) => {
    const info = stat(file)
    const mtimeMs = info.mtimeMs < 1_000_000 ? 1_800_000_000_000 : info.mtimeMs
    return { ...info, mtimeMs, mtime: new Date(mtimeMs) }
  }) as typeof stat
  if (repository) repositoryReads(files, repository)
  files.cpSync = (from, to) => copyTree(files, String(from), String(to))
  return files
}

function copyTree(files: typeof fs, from: string, to: string) {
  if (!files.statSync(from).isDirectory()) { files.writeFileSync(to, files.readFileSync(from)); return }
  files.mkdirSync(to, { recursive: true })
  for (const name of files.readdirSync(from)) copyTree(files, join(from, name), join(to, name))
}

function repositoryReads(files: typeof fs, root: string) {
  const read = files.readFileSync
  files.readFileSync = ((file: fs.PathOrFileDescriptor, ...args: []) =>
    String(file).startsWith(root) ? fs.readFileSync(file, ...args) : read(file, ...args)) as typeof read
  const exists = files.existsSync
  files.existsSync = file => String(file).startsWith(root) ? fs.existsSync(file) : exists(file)
  const stat = files.statSync
  ;(files as { statSync: unknown }).statSync = ((file: fs.PathLike, ...args: []) =>
    String(file).startsWith(root) ? fs.statSync(file, ...args) : stat(file, ...args)) as typeof stat
  const entries = files.readdirSync
  files.readdirSync = ((file: fs.PathLike, ...args: []) =>
    String(file).startsWith(root) ? fs.readdirSync(file, ...args) : entries(file, ...args)) as typeof entries
  const realpath = files.realpathSync
  const canonical = (file: fs.PathLike) => String(file).startsWith(root) ? fs.realpathSync(file) : realpath(file)
  files.realpathSync = Object.assign(canonical, { native: canonical }) as typeof realpath
}
