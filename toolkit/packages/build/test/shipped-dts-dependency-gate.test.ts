// shipped-dts-dependency-gate.test.ts — verify that consumers can resolve every
// external import left in a published declaration artifact. The built artifacts
// themselves are checked by shipped-dts-dependency-gate.integration.test.ts.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { publishedPackages, undeclaredImports } from './helpers/shipped-dts.js'

let fixture: string
beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), 'wt-shipped-dts-'))
})
afterEach(() => {
  rmSync(fixture, { recursive: true, force: true })
})

// A declaration tree with a nested directory, as the compiler emits one.
function declarationFixture(): string {
  mkdirSync(join(fixture, 'nested'))
  writeFileSync(join(fixture, 'index.d.ts'), [
    "import type { Spec } from '@workflow-toolbox/pipeline-spec'",
    "import type { Stats } from 'node:fs'",
    "export * from './nested/inner.js'",
  ].join('\n'))
  writeFileSync(join(fixture, 'nested', 'inner.d.ts'), "export type { Agent } from '@workflow-toolbox/runtime/agent'\n")
  return fixture
}

function registerShippedDeclarationDependencyGate1(): void {
  it('uses TypeScript parsing, so imports mentioned only in comments are ignored', () => {
    const text = [
      "// import type { Decoy } from 'unverifiable'",
      "/* export { Decoy } from 'also-unverifiable' */",
      "import type { Real } from '@fixture/declared'",
    ].join('\n')
    expect(ts.preProcessFile(text, true, true).importedFiles.map((file) => file.fileName)).toEqual([
      '@fixture/declared',
    ])
  })

  it('fails loudly when a published dist directory is absent', () => {
    expect(() => undeclaredImports({ name: '@fixture/missing' }, join(fixture, 'missing-dist'))).toThrow(
      'published declaration directory is missing',
    )
  })

  it('passes when the imported type is declared as a runtime dependency', () => {
    const manifest = {
      name: '@fixture/consumer',
      dependencies: {
        '@workflow-toolbox/pipeline-spec': '1.0.0',
        '@workflow-toolbox/runtime': '1.0.0',
      },
    }
    const findings = undeclaredImports(manifest, declarationFixture())
    expect(findings).toEqual([])
  })
}

function registerShippedDeclarationDependencyGate2(): void {
  it('reports an import that no dependency declares, including one in a nested declaration', () => {
    const manifest = { name: '@fixture/consumer', dependencies: { '@workflow-toolbox/pipeline-spec': '1.0.0' } }
    const dist = declarationFixture()
    expect(undeclaredImports(manifest, dist)).toEqual([
      {
        packageName: '@fixture/consumer',
        specifier: '@workflow-toolbox/runtime/agent',
        declaration: join(dist, 'nested', 'inner.d.ts'),
      },
    ])
  })

  it('gates exactly the public packages that carry a release anchor', () => {
    expect(publishedPackages().map(({ manifest }) => manifest.name).sort()).toEqual([
      '@workflow-toolbox/build',
      '@workflow-toolbox/patterns',
      '@workflow-toolbox/pipeline-spec',
      '@workflow-toolbox/runtime',
      '@workflow-toolbox/std',
    ])
  })
}

describe('shipped declaration dependency gate', () => {
  registerShippedDeclarationDependencyGate1()
  registerShippedDeclarationDependencyGate2()
})
