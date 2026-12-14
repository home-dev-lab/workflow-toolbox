import path from 'node:path'

// Fixture data lives on one POSIX volume; source files still live on the host.
export const portablePath = (file) => file.replace(/\\/g, '/').replace(/^[A-Za-z]:\//, '/')

export function virtualPath(cwd = () => '/virtual', sourceRoot = '') {
  const api = { ...path.posix }
  for (const name of ['basename', 'dirname', 'extname', 'isAbsolute', 'normalize', 'parse', 'join', 'relative']) {
    api[name] = (...args) => sourceRoot && args[0]?.startsWith(sourceRoot)
      ? path[name](...args) : path.posix[name](...args.map(portablePath))
  }
  api.resolve = (...args) => sourceRoot && args.some((arg) => arg.startsWith(sourceRoot))
    ? path.resolve(...args) : path.posix.resolve(portablePath(cwd()), ...args.map(portablePath))
  return api
}
