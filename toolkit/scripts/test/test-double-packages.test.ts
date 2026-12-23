// msw and memfs are test doubles: they belong in devDependencies with a committed lockfile entry,
// and in no runtime dependency field of any tracked manifest.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const TEST_DOUBLES = ['msw', 'memfs']
const RUNTIME_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies']
const TOOLKIT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const REPO = resolve(TOOLKIT, '..')

type Manifest = Record<string, unknown>

// The test double a dependency entry installs: its own name, or the target of an `npm:<name>@` alias.
function installedDouble(key: string, spec: unknown): string | undefined {
  if (TEST_DOUBLES.includes(key)) return key
  const alias = typeof spec === 'string' ? /^npm:(@?[^@]+)@/.exec(spec)?.[1] : undefined
  return alias && TEST_DOUBLES.includes(alias) ? alias : undefined
}

// Every (manifest, field, entry) where a test double is declared as a runtime dependency.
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

// The lines of the root importer's own mapping: from `  .:` up to the next importer or top-level key.
function rootImporterBlock(lines: string[]): string[] {
  const importers = lines.indexOf('importers:')
  const root = importers < 0 ? -1 : lines.indexOf('  .:', importers)
  if (root < 0) return []
  const next = lines.findIndex((line, index) => index > root && /^ {0,2}\S/.test(line))
  return lines.slice(root + 1, next < 0 ? lines.length : next)
}

// Package names under `importers: '.': devDependencies:` of a pnpm lockfile, read by indentation.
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

// Paths from a NUL-separated `git ls-files` listing whose file name is exactly package.json.
export function manifestPaths(listing: string): string[] {
  return listing.split('\0').filter(path => path === 'package.json' || path.endsWith('/package.json'))
}

function trackedManifests(): Record<string, Manifest> {
  const listed = spawnSync('git', ['-C', REPO, 'ls-files', '-z', '--', '*package.json'], { encoding: 'utf8' })
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`)
  const paths = manifestPaths(listed.stdout)
  return Object.fromEntries(paths.map(path => [path, JSON.parse(readFileSync(join(REPO, path), 'utf8')) as Manifest]))
}

describe('test-double packages: runtime declaration scan', () => {
  it('flags each runtime field at the root and in a nested manifest', () => {
    const found = runtimeDeclarations({
      'package.json': { peerDependencies: { msw: '*' }, devDependencies: { memfs: '*' } },
      'packages/a/package.json': { dependencies: { memfs: '*' }, optionalDependencies: { msw: '*' } },
    })
    expect(found).toEqual(['package.json peerDependencies msw', 'packages/a/package.json dependencies memfs', 'packages/a/package.json optionalDependencies msw'])
  })

  it('accepts a test double declared only under devDependencies', () => {
    expect(runtimeDeclarations({ 'package.json': { devDependencies: { msw: '*', memfs: '*' } } })).toEqual([])
  })

  it('flags a test double installed under an npm alias in a runtime field', () => {
    const found = runtimeDeclarations({ 'packages/a/package.json': { dependencies: { 'mock-http': 'npm:msw@3.0.11', other: '^1.0.0' } } })
    expect(found).toEqual(['packages/a/package.json dependencies mock-http (msw)'])
  })

  it('credits nothing to the root when only a sibling importer has the dev block', () => {
    const lockfile = ['importers:', '', '  .:', '    dependencies:', '      x:', '', '  examples:', '    devDependencies:', '      msw:', '      memfs:'].join('\n')
    expect(rootImporterDevDependencies(lockfile)).toEqual([])
  })

  it('reads a lockfile with CRLF line endings', () => {
    expect(rootImporterDevDependencies(['importers:', '  .:', '    devDependencies:', '      msw:', ''].join('\r\n'))).toEqual(['msw'])
  })

  it('keeps only files named exactly package.json from a git listing', () => {
    expect(manifestPaths('package.json\0old-package.json\0toolkit/package.json\0docs/my-package.json\0')).toEqual(['package.json', 'toolkit/package.json'])
  })

  it('reads only the root importer devDependencies of a lockfile', () => {
    const lockfile = ['importers:', '', '  .:', '    devDependencies:', "      '@a/b':", '        specifier: 1', '      msw:', '        specifier: 1', '', '  packages/x:', '    devDependencies:', '      memfs:', 'packages:', '  memfs@1: {}'].join('\n')
    expect(rootImporterDevDependencies(lockfile)).toEqual(['@a/b', 'msw'])
  })
})

describe('test-double packages in this repository', () => {
  it('lists msw and memfs under the toolkit devDependencies and its lockfile root importer', () => {
    const manifest = JSON.parse(readFileSync(join(TOOLKIT, 'package.json'), 'utf8')) as { devDependencies?: Record<string, string> }
    const locked = rootImporterDevDependencies(readFileSync(join(TOOLKIT, 'pnpm-lock.yaml'), 'utf8'))
    for (const name of TEST_DOUBLES) {
      expect(manifest.devDependencies?.[name], `${name} in toolkit/package.json devDependencies`).toBeTypeOf('string')
      expect(locked, `${name} in toolkit/pnpm-lock.yaml root importer`).toContain(name)
    }
  })

  it('declares msw and memfs in no runtime field of any tracked manifest', () => {
    const manifests = trackedManifests()
    expect(Object.keys(manifests)).toEqual(expect.arrayContaining(['package.json', 'toolkit/package.json']))
    expect(runtimeDeclarations(manifests)).toEqual([])
  })
})
