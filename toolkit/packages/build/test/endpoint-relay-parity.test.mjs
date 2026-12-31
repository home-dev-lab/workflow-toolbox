import { appendTo } from '../../../test-support/captured-output.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { createEndpointRelay, createRelayVerdict, relayObserver } from '../../../../plugin/bin/lib/host/lane-egress-proxy.mjs'
import { endpointRelayFixture } from './helpers/endpoint-relay-fixture.mjs'

// Frozen before the listener seam was introduced; independent of the current factory's source.
const baseSource = readFileSync(new URL('./fixtures/endpoint-relay-base.mjs.txt', import.meta.url), 'utf8')
const base = (createServer) => new Function('net', 'createRelayVerdict', 'relayObserver', baseSource)({ createServer }, createRelayVerdict, relayObserver)

async function exercise(factory, observe, event) {
  const events = []
  const fixture = endpointRelayFixture(observe ? { observe: appendTo(events) } : {}, factory), socket = fixture.open()
  socket.send('request\u2603'); socket.upstream.emit('data', Buffer.from('response\u2603'))
  socket.client.emit('end'); socket.upstream.emit('end')
  const result = { requests: fixture.requests, sent: socket.sent(), received: socket.text(),
    ended: [socket.client.ended, socket.upstream.ended], live: fixture.connections.size }
  socket[event === 'client-error' ? 'client' : 'upstream'].emit(event === 'close' ? 'close' : 'error', new Error('synthetic connection failure'))
  await new Promise((resolve) => setImmediate(resolve))
  fixture.close()
  return { ...result, trace: fixture.trace, events, destroyed: [socket.client.destroyed, socket.upstream.destroyed], remaining: fixture.connections.size }
}

test('listener injection preserves forwarding, half-close, errors and connection tracking', async () => {
  const original = (options, createServer) => base(createServer)(options)
  for (const observe of [false, true]) {
    for (const event of ['client-error', 'upstream-error', 'close']) {
      assert.deepEqual(await exercise(createEndpointRelay, observe, event), await exercise(original, observe, event))
    }
  }
})
