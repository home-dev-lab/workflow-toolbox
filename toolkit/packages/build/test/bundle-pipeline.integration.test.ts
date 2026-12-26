// integration: proves real esbuild compilation, module evaluation, and pipeline-spec round trips.
// bundle-pipeline.test.ts — integration tests for bundlePipeline (real esbuild), modeled on
// bundle.test.ts's structure.
//
// TDD cycle: tests written first (RED), then src/bundle-pipeline.ts makes them GREEN.

import { describe, it, expect } from 'vitest'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundlePipeline } from '../src/bundle-pipeline.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES = path.join(__dirname, 'fixtures')

function fixturePath(name: string): string {
  return path.join(FIXTURES, name)
}

describe('bundlePipeline — hello fixture', () => {
  it('extracts the spec unchanged (round-tripped through parsePipelineSpec)', async () => {
    const result = await bundlePipeline({ entry: fixturePath('hello.pipeline.ts') })
    expect(result.spec.goal).toBe('minimal fixture pipeline')
    expect(result.spec.projectDir).toBe('/repo')
    expect(result.spec.stages).toHaveLength(2)
    expect(result.spec.stages[0]).toMatchObject({ name: 'plan', gateAfter: true, artifact: { extract: 'plan-artifact' } })
    expect(result.spec.stages[1]).toMatchObject({ name: 'implement', input: { artifactPath: { from: 'artifactPath' } } })
  })

})

describe('bundlePipeline — negative fixtures (actionable errors)', () => {
  // batch 5, item 5: definePipeline() now runs its OWN parsePipelineSpec round-trip, so this
  // failure surfaces at MODULE-EVALUATION time (definePipeline() throws synchronously while the
  // bundled IIFE's top-level `export default definePipeline({...})` runs) — bundlePipeline's
  // Step 2 (evaluate the IIFE) is what actually observes and re-throws it, never reaching its
  // OWN Step 3 round-trip at all for this fixture. Still a real, end-to-end proof that the
  // error propagates cleanly through the whole bundle pipeline, not just a definePipeline unit
  // test (define-pipeline.test.ts has that).
  it('rejects a spec that passes definePipeline\'s own validateStageList but fails ITS OWN parsePipelineSpec round-trip (a type-system bypass) — propagates end-to-end through the bundle', async () => {
    await expect(bundlePipeline({ entry: fixturePath('bad-roundtrip.pipeline.ts') })).rejects.toThrow(
      /round-trip/,
    )
  })

})
