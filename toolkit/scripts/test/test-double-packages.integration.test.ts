// The subject is the committed repository, not a synthetic dependency manifest.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { manifestPaths, rootImporterDevDependencies, runtimeDeclarations } from './helpers/test-double-declarations.js'

const TEST_DOUBLES = ['msw', 'memfs']
const TOOLKIT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const REPO = resolve(TOOLKIT, '..')
type Manifest = Record<string, unknown>

function trackedManifests(): Record<string, Manifest> {
  const listed = spawnSync('git', ['-C', REPO, 'ls-files', '-z', '--', '*package.json'], { encoding: 'utf8' })
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`)
  const paths = manifestPaths(listed.stdout)
  return Object.fromEntries(paths.map(path => [path, JSON.parse(readFileSync(join(REPO, path), 'utf8')) as Manifest]))
}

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
