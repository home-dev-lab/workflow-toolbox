import path from 'node:path'
import { pathToFileURL } from 'node:url'

// Memory fixtures have one volume. Canonical keys never depend on the runner's cwd or drive.
export function fixtureKey(file) {
  const portable = /^[A-Za-z]:[\\/]|^\\/.test(file) ? file.replace(/\\/g, '/').replace(/^[A-Za-z]:\//, '/') : file
  return path.posix.normalize(portable.startsWith('/') ? portable :
    path.resolve(file).replace(/\\/g, '/').replace(/^[A-Za-z]:\//, '/'))
}

// Fully qualified fixture identities and URLs use the same selected platform, even on Linux.
export function fixturePaths(paths = path, cwd = paths.resolve('/'), root = 'fixture') {
  const directory = paths.resolve(cwd, root)
  const file = (...parts) => paths.join(directory, ...parts)
  const url = (...parts) => pathToFileURL(file(...parts), { windows: paths.sep === '\\' })
  return { root: directory, file, url }
}

export const fixtureRoot = fixturePaths().root
export const virtualFixturePaths = path.posix

export class FixtureMap extends Map {
  get(file) { return super.get(typeof file === 'string' ? fixtureKey(file) : file) }
  has(file) { return super.has(typeof file === 'string' ? fixtureKey(file) : file) }
  set(file, value) { return super.set(typeof file === 'string' ? fixtureKey(file) : file, value) }
  delete(file) { return super.delete(typeof file === 'string' ? fixtureKey(file) : file) }
}
