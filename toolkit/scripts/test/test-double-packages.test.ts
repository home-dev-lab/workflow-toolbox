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

// Every (manifest, field, package) triple where a test double is declared as a runtime dependency.
export function runtimeDeclarations(manifests: Record<string, Manifest>): string[] {
  const found: string[] = []
  for (const [path, manifest] of Object.entries(manifests)) {
    for (const field of RUNTIME_FIELDS) {
      const declared = manifest[field]
      if (!declared || typeof declared !== 'object') continue
      for (const name of TEST_DOUBLES) if (name in declared) found.push(`${path} ${field} ${name}`)
    }
  }
  return found
}

// Package names under `importers: '.': devDependencies:` of a pnpm lockfile, read by indentation.
export function rootImporterDevDependencies(lockfile: string): string[] {
  const lines = lockfile.split('\n')
  const importers = lines.indexOf('importers:')
  const root = lines.indexOf('  .:', importers)
  const dev = lines.indexOf('    devDependencies:', root)
  if (importers < 0 || root < 0 || dev < 0) return []
  const names: string[] = []
  for (const line of lines.slice(dev + 1)) {
    if (line !== '' && !line.startsWith('      ')) break
    const match = /^ {6}'?([^':\s][^':]*)'?:$/.exec(line)
    if (match?.[1]) names.push(match[1])
  }
  return names
}

function trackedManifests(): Record<string, Manifest> {
  const listed = spawnSync('git', ['-C', REPO, 'ls-files', '-z', '--', '*package.json'], { encoding: 'utf8' })
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`)
  const paths = listed.stdout.split('\0').filter(Boolean)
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
