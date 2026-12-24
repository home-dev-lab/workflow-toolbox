import path from 'node:path'

// Fixture data lives on one POSIX volume; source files still live on the host.
export const portablePath = (file) => file.replace(/\\/g, '/').replace(/^[A-Za-z]:\//, '/')

export function virtualPath(cwd = () => '/virtual', sourceRoot = '', hostPath = path) {
  const root = sourceRoot && hostPath.normalize(sourceRoot).replace(/[\\/]$/, '')
  const repository = (file) => typeof file === 'string' && root &&
    (hostPath.normalize(file) === root || hostPath.normalize(file).startsWith(`${root}${hostPath.sep}`))
  const api = { ...path.posix }
  for (const name of ['basename', 'dirname', 'extname', 'isAbsolute', 'normalize', 'parse', 'join', 'relative']) {
    api[name] = (...args) => repository(args[0])
      ? hostPath[name](...args) : path.posix[name](...args.map(portablePath))
  }
  // The double answers with its own separator, as one host does: product code splits a relative path on `path.sep`.
  const relative = api.relative
  api.relative = (...args) => relative(...args).replaceAll(hostPath.sep, api.sep)
  api.resolve = (...args) => args.some(repository)
    ? hostPath.resolve(...args) : path.posix.resolve(portablePath(cwd()), ...args.map(portablePath))
  return api
}
