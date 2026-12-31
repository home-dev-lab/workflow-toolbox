// integration: real HTTP requests exercise media streaming and the existing root checks.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, test } from 'vitest'
// @ts-expect-error plugin runtime modules are untyped JavaScript.
import { ArtifactService } from '../../../../plugin/bin/wt-artifact-server.mjs'

let directory: string | undefined
let root: string
let server: Server | undefined
let origin: string
const bytes = Buffer.from('0123456789')
const types = new Map([['mp3', 'audio/mpeg'], ['wav', 'audio/wav'], ['mp4', 'video/mp4'], ['webm', 'video/webm']])

beforeAll(async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'artifact-media-')))
  directory = folder
  root = join(folder, 'reports'); mkdirSync(root)
  for (const extension of types.keys()) writeFileSync(join(root, `clip.${extension}`), bytes)
  writeFileSync(join(root, 'empty.mp4'), '')
  writeFileSync(join(root, 'image.png'), bytes)
  writeFileSync(join(folder, 'outside.mp4'), 'PRIVATE')
  symlinkSync(join(folder, 'outside.mp4'), join(root, 'escape.mp4'))
  const service = Object.create(ArtifactService.prototype)
  service.requestedPort = 0
  service.tailnetAdmission = { request: () => ({ status: 200, recovery: Promise.resolve() }) }
  service.liveRoots = () => [{ name: 'reports', canonical: root, declared: root, deny: [] }]
  const listening = createServer((request, response) => service.handler(request, response).catch((error: Error) => response.destroy(error)))
  server = listening
  listening.listen(0, '127.0.0.1'); await once(listening, 'listening')
  origin = `http://127.0.0.1:${(listening.address() as AddressInfo).port}`
})

afterAll(async () => {
  const open = server
  if (open) await new Promise((resolve) => open.close(resolve))
  if (directory) rmSync(directory, { recursive: true, force: true })
})

function request(file: string, range?: string, method = 'GET') {
  return fetch(`${origin}/reports/${file}`, { method, headers: { Connection: 'close', ...(range ? { Range: range } : {}) } })
}

test('four media types stream full responses and advertise byte ranges', async () => {
  for (const [extension, type] of types) {
    const response = await request(`clip.${extension}`)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), type, `${extension} media MIME type`)
    assert.equal(response.headers.get('accept-ranges'), 'bytes')
    assert.equal(response.headers.get('content-length'), '10')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes)
  }
})

test('single closed, open and suffix ranges return exact bytes', async () => {
  for (const [range, contentRange, body] of [
    ['bytes=0-1', 'bytes 0-1/10', '01'], ['bytes=7-', 'bytes 7-9/10', '789'],
    ['bytes=-3', 'bytes 7-9/10', '789'], ['bytes=8-99', 'bytes 8-9/10', '89'],
    ['bytes=-99', 'bytes 0-9/10', '0123456789'],
  ] as const) {
    for (const extension of types.keys()) {
      const response = await request(`clip.${extension}`, range)
      assert.equal(response.status, 206, range)
      assert.equal(response.headers.get('content-range'), contentRange)
      assert.equal(response.headers.get('content-length'), String(body.length))
      assert.equal(await response.text(), body)
    }
  }
})

test('unsatisfiable ranges return 416 and malformed or multiple ranges return the full file', async () => {
  for (const range of ['bytes=10-', 'bytes=20-30', 'bytes=-0']) {
    const response = await request('clip.mp4', range)
    assert.equal(response.status, 416, range)
    assert.equal(response.headers.get('content-range'), 'bytes */10')
    assert.equal(await response.text(), '')
  }
  for (const range of ['bytes=3-2', 'bytes=0-1,4-5', 'items=0-1', 'bytes=-', 'bytes=wat', 'bytes=1.5-2']) {
    const response = await request('clip.mp4', range)
    assert.equal(response.status, 200, range)
    assert.equal(response.headers.get('content-range'), null)
    assert.equal(await response.text(), bytes.toString())
  }
})

test('HEAD mirrors GET headers for full, partial, empty and unsatisfiable responses', async () => {
  for (const [file, range] of [['clip.mp4', undefined], ['clip.mp4', 'bytes=0-1'], ['clip.mp4', 'bytes=99-'], ['empty.mp4', 'bytes=0-1'], ['empty.mp4', undefined]] as const) {
    const get = await request(file, range), head = await request(file, range, 'HEAD')
    assert.equal(head.status, get.status)
    for (const header of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-security-policy']) {
      assert.equal(head.headers.get(header), get.headers.get(header), header)
    }
    await get.arrayBuffer()
    assert.equal(await head.text(), '')
  }
})

test('media requests retain root and symlink refusal; non-media ignores Range', async () => {
  for (const file of ['escape.mp4', '%252e%252e/outside.mp4']) {
    const response = await request(file, 'bytes=0-1')
    assert.equal(response.status, 403, file); await response.text()
  }
  const response = await request('image.png', 'bytes=0-1')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('accept-ranges'), null)
  assert.equal(response.headers.get('content-range'), null)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes)
})

test('page policy family permits only local media, with data-only rich sandbox', async () => {
  for (const mode of ['raw', 'rich', 'annotatable', 'interactive', 'generated']) {
    const file = mode === 'generated' ? 'page.md' : `${mode}.html`
    writeFileSync(join(root, file), mode === 'generated' ? '# Report' : `<!-- wt-artifact-server: ${mode} --><audio controls src="clip.wav"></audio><video controls src="clip.mp4"></video>`)
    const response = await request(file)
    const policy = response.headers.get('content-security-policy')
    assert.ok(policy?.split('; ').includes(`media-src ${mode === 'rich' ? 'data:' : "'self'"}`), `${mode} media policy`)
    await response.text()
  }
})
