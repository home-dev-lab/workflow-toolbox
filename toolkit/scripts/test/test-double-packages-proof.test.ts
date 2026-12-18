// Proof that the two test doubles work here: MSW answers a fetch with no network, memfs answers a read
// with no disk, and neither falls back to the real thing when it has no answer.
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFsFromVolume, Volume } from 'memfs'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const TOOLKIT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '../..'))
const THIS_FILE = realpathSync(fileURLToPath(import.meta.url))
// MSW's own reason when the 'error' strategy refuses to let an unhandled request through to the network.
const UNHANDLED = /\[MSW\] Cannot bypass a request when using the "error" strategy for the "onUnhandledFrame" option/
const server = setupServer(http.get('https://proof.invalid/greeting', () => HttpResponse.json({ greeting: 'canned' })))

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterAll(() => server.close())

describe('test-double packages resolve from this workspace', () => {
  // Resolved from this file the way Node resolves it: a copy in a parent checkout's node_modules would
  // otherwise serve the test unnoticed.
  it('resolves msw and memfs from the toolkit node_modules', () => {
    const require = createRequire(import.meta.url)
    const modules = join(TOOLKIT, 'node_modules')
    for (const name of ['msw', 'msw/node', 'memfs']) {
      const inside = relative(modules, realpathSync(require.resolve(name)))
      expect(inside !== '' && !inside.startsWith('..') && !isAbsolute(inside), `${name} -> ${inside}`).toBe(true)
    }
  })
})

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
