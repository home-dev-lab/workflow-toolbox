import { realpathSync } from 'node:fs'

// Keep fixture identities in the same form as the snapshot collector.
export function canonical(file: string, realpath = realpathSync): string {
  try { return realpath.native(file) }
  catch { return realpath(file) }
}
