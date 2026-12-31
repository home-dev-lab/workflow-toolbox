// Real loopback sockets verify the default listener/connector and byte-identical HTTP streaming.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import http from 'node:http'
import { once } from 'node:events'
import { createEndpointRelay } from '../../../../plugin/bin/lib/host/lane-egress-proxy.mjs'
import { appendTo } from '../../../test-support/captured-output.mjs'

test('default relay listener and connector forward a real streamed response', async () => {
  const events = [], requests = [], connections = new Set()
  const upstream = http.createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => { body += chunk })
    request.on('end', () => {
      requests.push({ method: request.method, path: request.url, authorization: request.headers.authorization, body })
      response.writeHead(200); response.write('first'); response.write('second'); response.end('third')
    })
  })
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening')
  let bridge
  try {
    bridge = createEndpointRelay({ host: '127.0.0.1', port: upstream.address().port, connections, observe: appendTo(events) })
    bridge.listen(0, '127.0.0.1'); await once(bridge, 'listening')
    const body = await new Promise((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port: bridge.address().port, method: 'POST', path: '/v1/chat/completions',
        headers: { authorization: 'Bearer synthetic', 'content-length': '2' } }, (response) => {
        const chunks = []; response.on('data', appendTo(chunks))
        response.on('end', () => resolve(Buffer.concat(chunks).toString()))
      })
      request.on('error', reject); request.end('{}')
    })
    assert.equal(body, 'firstsecondthird')
    assert.deepEqual(requests, [{ method: 'POST', path: '/v1/chat/completions', authorization: 'Bearer synthetic', body: '{}' }])
    assert.deepEqual(events.filter((event) => event.phase === 'complete'), [{ phase: 'complete', status: 200 }])
  } finally {
    for (const socket of connections) socket.destroy()
    bridge?.close(); upstream.closeAllConnections(); upstream.close()
  }
})
