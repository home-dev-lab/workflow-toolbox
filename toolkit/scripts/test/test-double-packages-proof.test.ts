// Proof that the two test doubles work here: MSW answers a fetch with no network, memfs answers a read
// with no disk, and neither falls back to the real thing when it has no answer.
import { fileURLToPath } from 'node:url'
import { createFsFromVolume, Volume } from 'memfs'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// This path names the existing source file without reading or canonicalizing it on disk.
const THIS_FILE = fileURLToPath(import.meta.url)
// MSW's own reason when the 'error' strategy refuses to let an unhandled request through to the network.
const UNHANDLED = /\[MSW\] Cannot bypass a request when using the "error" strategy for the "onUnhandledFrame" option/
const server = setupServer(http.get('https://proof.invalid/greeting', () => HttpResponse.json({ greeting: 'canned' })))

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterAll(() => server.close())

describe('msw proof', () => {
  it('answers a handled fetch with the canned body', async () => {
    const response = await fetch('https://proof.invalid/greeting')
    expect(await response.json()).toEqual({ greeting: 'canned' })
  })

  it('fails an unhandled request with the msw error instead of reaching the network', async () => {
    const failure = await fetch('https://proof.invalid/unhandled').then(() => null, (error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect(String((failure as Error & { cause?: unknown }).cause ?? (failure as Error).message)).toMatch(UNHANDLED)
  })
})

describe('memfs proof', () => {
  it('reads the volume content, not the real file at the same path', () => {
    const fs = createFsFromVolume(Volume.fromJSON({ [THIS_FILE]: 'canned' }))
    expect(fs.readFileSync(THIS_FILE, 'utf8')).toBe('canned')
  })

  it('throws ENOENT for a path the volume lacks, even though the real disk has it', () => {
    const fs = createFsFromVolume(Volume.fromJSON({ [`${THIS_FILE}.other`]: 'x' }))
    expect(() => fs.readFileSync(THIS_FILE, 'utf8')).toThrow(expect.objectContaining({ code: 'ENOENT' }))
  })
})
