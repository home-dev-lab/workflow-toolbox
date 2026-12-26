// msw and memfs are test doubles: they belong in devDependencies with a committed lockfile entry,
// and in no runtime dependency field of any tracked manifest.
import { describe, expect, it } from 'vitest'
import { manifestPaths, rootImporterDevDependencies, runtimeDeclarations } from './helpers/test-double-declarations.js'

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
