import { posix, resolve } from 'node:path'

// Virtual fixtures share one volume; drive letters and separators are host spellings.
export function fixtureKey(file: string): string {
  const portable = /^[A-Za-z]:[\\/]|^\\/.test(file) ? file.replace(/\\/g, '/').replace(/^[A-Za-z]:\//, '/') : file
  return posix.normalize(portable.startsWith('/') ? portable : resolve(file).replace(/\\/g, '/').replace(/^[A-Za-z]:\//, '/'))
}

export const fixtureRoot = resolve('/fixture')
