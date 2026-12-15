import assert from 'node:assert/strict'
import net from 'node:net'
import { test } from 'node:test'
import { createEndpointRelay } from '../../../../plugin/bin/lib/host/lane-egress-proxy.mjs'
import { endpointRelayFixture } from './helpers/endpoint-relay-fixture.mjs'

test('omitted server and connector use the current Node transport methods', () => {
  const original = { createServer: net.createServer, connect: net.connect }, calls = []
  try {
    net.createServer = (options, listener) => { calls.push(['server', options]); return { listener } }
    net.connect = (options) => { calls.push(['connect', options]); throw new Error('default connector reached') }
    const server = createEndpointRelay({ host: 'fixture.invalid', port: 8123 })
    assert.throws(() => server.listener({}), /default connector reached/)
    assert.deepEqual(calls, [['server', { allowHalfOpen: true }], ['connect', { host: 'fixture.invalid', port: 8123, allowHalfOpen: true }]])
  } finally { Object.assign(net, original) }
})

test('omitted options still constructs a half-open server with the production default', () => {
  const original = net.createServer
  const result = { marker: 'default listener' }
  try {
    net.createServer = (options) => { assert.deepEqual(options, { allowHalfOpen: true }); return result }
    assert.equal(createEndpointRelay(), result)
  } finally { net.createServer = original }
})

test('connection bookkeeping removes every accepted side after close', () => {
  const fixture = endpointRelayFixture()
  const socket = fixture.open()
  assert.equal(fixture.connections.size, 2)
  socket.client.destroy(); assert.equal(fixture.connections.size, 1)
  socket.upstream.destroy(); assert.equal(fixture.connections.size, 0)
})

test('default server factory keeps net as the receiver of createServer', () => {
  const original = net.createServer
  try {
    net.createServer = function (options) { assert.equal(this, net); return { options } }
    assert.deepEqual(createEndpointRelay({ host: 'fixture.invalid', port: 1 }), { options: { allowHalfOpen: true } })
  } finally { net.createServer = original }
})
