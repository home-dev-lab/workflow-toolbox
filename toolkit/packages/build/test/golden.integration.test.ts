// Integration: regenerating the golden artifact writes the committed file in the repository tree, which is its purpose.
//
// Runs only when UPDATE_GOLDEN=1; golden.test.ts compares against the file this writes.
// Example: UPDATE_GOLDEN=1 pnpm vitest run packages/build/test/golden.integration.test.ts

import { describe, it } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundleWorkflow } from '../src/bundle.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES = path.join(__dirname, 'fixtures')
const GOLDEN_FILE = path.join(__dirname, 'golden', 'wt-fixture-hello.js')

const UPDATE_GOLDEN = process.env['UPDATE_GOLDEN'] === '1'

describe('golden file — wt-fixture-hello regeneration', () => {
  it.runIf(UPDATE_GOLDEN)('regenerates the golden file from the bundled hello fixture', async () => {
    const result = await bundleWorkflow({
      entry: path.join(FIXTURES, 'hello.workflow.ts'),
    })
    fs.mkdirSync(path.dirname(GOLDEN_FILE), { recursive: true })
    fs.writeFileSync(GOLDEN_FILE, result.code, 'utf8')
    console.log(`[golden] Updated: ${GOLDEN_FILE}`)
  })
})
