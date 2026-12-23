// Integration: these cases read the declarations the real build emitted into each package's dist, and that built
// artifact (the thing consumers install) is what they check.
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'
import { PACKAGES_DIR, publishedPackages, undeclaredImports } from './helpers/shipped-dts.js'

describe('shipped declaration dependency gate (built artifacts)', () => {
  it('passes on the built declarations when the imported types are declared as runtime dependencies', () => {
    const manifest = {
      name: '@fixture/consumer',
      dependencies: {
        '@workflow-toolbox/pipeline-spec': '1.0.0',
        '@workflow-toolbox/runtime': '1.0.0',
      },
    }
    const fixtureDist = join(PACKAGES_DIR, 'build/dist')
    const findings = undeclaredImports(manifest, fixtureDist)
    expect(findings).toEqual([])
  })

  it('requires every imported shipped type to be a runtime dependency', () => {
    const packages = publishedPackages()
    expect(packages.map(({ manifest }) => manifest.name).sort()).toEqual([
      '@workflow-toolbox/build',
      '@workflow-toolbox/patterns',
      '@workflow-toolbox/pipeline-spec',
      '@workflow-toolbox/runtime',
      '@workflow-toolbox/std',
    ])

    const findings = packages.flatMap(({ manifest, dir }) => undeclaredImports(manifest, join(dir, 'dist')))
    expect(
      findings,
      'undeclared imports in shipped declarations; add the package to dependencies or stop exposing its type',
    ).toEqual([])
  })
})
