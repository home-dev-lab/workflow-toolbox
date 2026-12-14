import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
// @ts-expect-error Standalone differential helper.
import { compareModelSelection } from '../../../test-support/model-selection-parity.mjs'

it('preserves argument and variant evaluation order through the quality extraction', () => {
  const root = mkdtempSync(join(tmpdir(), 'model-selection-parity-'))
  try { expect(compareModelSelection(root)).toEqual({ variants: 1296, arguments: 81 }) }
  finally { rmSync(root, { recursive: true, force: true }) }
})
