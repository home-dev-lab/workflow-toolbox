// integration: compares the real esbuild output with the committed golden artifact on every run.
//
// Commits the expected emitted hello artifact to test/golden/wt-fixture-hello.js.
// On each run, bundleWorkflow output is compared EXACTLY to the golden file.
//
// Regenerating the golden file writes into the repository, so it lives in
// golden-regeneration.integration.test.ts and runs only when UPDATE_GOLDEN=1:
//   UPDATE_GOLDEN=1 pnpm vitest run packages/build/test/golden-regeneration.integration.test.ts
//
// NOTE: esbuild upgrades may legitimately drift the golden output (e.g. changed
// helper names or IIFE wrapper format). When that happens:
//   1. Run the regeneration command above.
//   2. Review the diff carefully before committing — the meta statement must
//      still be first, var __wt must still appear, glue must still be last.

import { describe, it, expect } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundleWorkflow } from '../src/bundle.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES = path.join(__dirname, 'fixtures')
const GOLDEN_FILE = path.join(__dirname, 'golden', 'wt-fixture-hello.js')

describe('golden file — wt-fixture-hello', () => {
  it('bundled hello fixture matches golden file exactly', async () => {
    const result = await bundleWorkflow({
      entry: path.join(FIXTURES, 'hello.workflow.ts'),
    })

    // The golden file must already exist
    expect(
      fs.existsSync(GOLDEN_FILE),
      `Golden file not found: ${GOLDEN_FILE}\nRun: UPDATE_GOLDEN=1 pnpm vitest run packages/build/test/golden-regeneration.integration.test.ts to generate it`,
    ).toBe(true)

    const golden = fs.readFileSync(GOLDEN_FILE, 'utf8')
    expect(result.code).toBe(golden)
  })
})
