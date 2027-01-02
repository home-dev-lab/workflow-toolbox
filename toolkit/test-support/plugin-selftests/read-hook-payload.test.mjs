import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { readHookPayload } from '../../../plugin/bin/lib/host/read-hook-payload.mjs'

for (const text of ['{}\n', '{\n"session_id":"synthetic"\n}\n', 'invalid\n']) {
  test(`reads one payload without waiting for EOF: ${JSON.stringify(text)}`, async () => {
    const input = new PassThrough()
    const pending = readHookPayload(input)
    for (const char of text) input.write(char)
    const value = await pending
    assert.deepEqual(value, text.startsWith('invalid') ? null : JSON.parse(text))
    assert.equal(input.destroyed, true)
  })
}

test('accepts a payload without a trailing newline at EOF', async () => {
  const input = new PassThrough()
  const pending = readHookPayload(input)
  input.end('{}')
  assert.deepEqual(await pending, {})
})
