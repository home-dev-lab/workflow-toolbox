import type fs from 'node:fs'

export function recoveryFilesystem(files: typeof fs): typeof fs {
  return { ...files, readFileSync: ((file: fs.PathOrFileDescriptor, options?: BufferEncoding) =>
    file === '/proc/self/uid_map' ? '0 0 4294967295' : files.readFileSync(file, options)) as typeof fs.readFileSync }
}
