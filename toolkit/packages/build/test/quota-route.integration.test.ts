// The real default fetch must serialize the authenticated request correctly over HTTP.
import { createServer } from 'node:http'
import { expect, it } from 'vitest'
// @ts-expect-error runtime helper under plugin/bin/lib/
import { fetchProxyUsage } from '../../../../plugin/bin/lib/quota-route.mjs'

it('uses the default transport for the selected-usage wire contract', async () => {
  const requests: Array<{ method: string | undefined, url: string | undefined, authorization: string | undefined, contentType: string | undefined, body: string }> = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => { body += String(chunk) })
    request.on('end', () => {
      requests.push({ method: request.method, url: request.url, authorization: request.headers.authorization,
        contentType: request.headers['content-type'], body })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{"family":"codex","state":"ok","windows":[]}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  try {
    expect(await fetchProxyUsage({ base: `http://127.0.0.1:${port}`, token: 'gateway', sessionId: 'session', model: 'gpt' }))
      .toEqual({ ok: true, family: 'codex', source: null, state: 'ok', windows: [] })
    expect(requests).toEqual([{ method: 'POST', url: '/v1/internal/selected-usage', authorization: 'Bearer gateway',
      contentType: 'application/json', body: '{"session_id":"session","model":"gpt"}' }])
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
