const TEST_DOUBLES = ['msw', 'memfs']
const RUNTIME_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies']
type Manifest = Record<string, unknown>

function installedDouble(key: string, spec: unknown): string | undefined {
  if (TEST_DOUBLES.includes(key)) return key
  const alias = typeof spec === 'string' ? /^npm:(@?[^@]+)@/.exec(spec)?.[1] : undefined
  return alias && TEST_DOUBLES.includes(alias) ? alias : undefined
}

export function runtimeDeclarations(manifests: Record<string, Manifest>): string[] {
  const found: string[] = []
  for (const [path, manifest] of Object.entries(manifests)) {
    for (const field of RUNTIME_FIELDS) {
      const declared = manifest[field]
      if (!declared || typeof declared !== 'object') continue
      for (const [key, spec] of Object.entries(declared)) {
        const double = installedDouble(key, spec)
        if (double) found.push(double === key ? `${path} ${field} ${key}` : `${path} ${field} ${key} (${double})`)
      }
    }
  }
  return found
}

function rootImporterBlock(lines: string[]): string[] {
  const importers = lines.indexOf('importers:')
  const root = importers < 0 ? -1 : lines.indexOf('  .:', importers)
  if (root < 0) return []
  const next = lines.findIndex((line, index) => index > root && /^ {0,2}\S/.test(line))
  return lines.slice(root + 1, next < 0 ? lines.length : next)
}

export function rootImporterDevDependencies(lockfile: string): string[] {
  const block = rootImporterBlock(lockfile.split(/\r?\n/))
  const dev = block.indexOf('    devDependencies:')
  if (dev < 0) return []
  const names: string[] = []
  for (const line of block.slice(dev + 1)) {
    if (line !== '' && !line.startsWith('      ')) break
    const match = /^ {6}'?([^':\s][^':]*)'?:$/.exec(line)
    if (match?.[1]) names.push(match[1])
  }
  return names
}

export function manifestPaths(listing: string): string[] {
  return listing.split('\0').filter(path => path === 'package.json' || path.endsWith('/package.json'))
}
