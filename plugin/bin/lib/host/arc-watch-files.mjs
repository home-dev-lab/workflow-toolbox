// Host access of the delegated-arc watcher: what it asks the file system about one entry.
import { statSync } from 'node:fs'
import { lstat } from 'node:fs/promises'

// What changes when a file is written again. Throws when the file cannot be reached.
export function fileVersion(file) {
  const { mtimeMs, size } = statSync(file)
  return { mtimeMs, size }
}

// False only when the entry is known to be missing: any other failure leaves it possibly there.
export async function isPresent(file) {
  try {
    await lstat(file)
    return true
  } catch (error) {
    return error?.code !== 'ENOENT'
  }
}
