import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'

const reader = fileURLToPath(new URL('../../../../plugin/bin/lib/transcript-read.mjs', import.meta.url))

function memoryReader(text: string, shortRead = Infinity) {
  const bytes = Buffer.from(text)
  const requests: number[] = []
  let closed = 0
  const fs = {
    readFileSync: () => { throw new Error('whole transcript read refused') },
    openSync: () => 7,
    fstatSync: () => ({ size: bytes.length }),
    closeSync: () => { closed++ },
    readSync: (_fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
      requests.push(length)
      return bytes.copy(buffer, offset, position, position + Math.min(length, shortRead))
    },
  }
  const api = moduleSandbox({ 'node:fs': fs }, {}).load(reader) as {
    readTranscriptTail: (path: string, characters: number) => string
    transcriptLines: (path: string, chunkSize?: number) => Iterable<string>
  }
  return { api, requests, closed: () => closed }
}

it('reads at most four bytes per requested UTF-16 character and preserves the old slice', () => {
  for (const text of ['', 'a'.repeat(1000), 'é😀漢'.repeat(1000), '\ufffd'.repeat(1000)]) {
    const host = memoryReader(text)
    expect(host.api.readTranscriptTail('/transcript', 71)).toBe(text.slice(-71))
    expect(host.requests.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(4 * 71)
    expect(host.closed()).toBe(1)
  }
})

it('streams records across chunk and UTF-8 boundaries, including an unterminated last line', () => {
  const text = '\n' + 'é😀漢'.repeat(400) + '\r\n{"type":"assistant"}\nlast'
  const host = memoryReader(text, 3)
  expect([...host.api.transcriptLines('/transcript', 17)]).toEqual(text.split('\n'))
  expect(Math.max(...host.requests)).toBeLessThanOrEqual(17)
  expect(host.closed()).toBe(1)
})

it('closes the descriptor when a streaming consumer stops at an early match', () => {
  const host = memoryReader('match\n' + 'other\n'.repeat(1000))
  for (const line of host.api.transcriptLines('/transcript', 16)) {
    expect(line).toBe('match')
    break
  }
  expect(host.requests).toEqual([16])
  expect(host.closed()).toBe(1)
})
