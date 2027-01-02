import assert from 'node:assert/strict'
import { test } from 'node:test'
import { naturalExit } from '../../../plugin/bin/lib/natural-exit.mjs'

test('naturalExit sets the code and releases an owned input in order', () => {
  const previous = process.exitCode
  const calls = []
  try {
    naturalExit(7, { pause: () => calls.push('pause'), destroy: () => calls.push('destroy') })
    assert.equal(process.exitCode, 7)
    assert.deepEqual(calls, ['pause', 'destroy'])
    naturalExit(0)
    assert.equal(process.exitCode, 0)
  } finally {
    process.exitCode = previous
  }
})
