import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createEndpointRelay } from '../../../../../plugin/bin/lib/host/lane-egress-proxy.mjs'

const turn = () => new Promise((resolve) => setImmediate(resolve))

function endpoint(trace, name) {
  const socket = new EventEmitter()
  socket.destroyed = false
  socket.writes = []
  socket.write = (bytes, done) => { trace.push([name, 'write', String(bytes)]); socket.writes.push(Buffer.from(bytes)); done?.(); return true }
  socket.end = () => { trace.push([name, 'end']); socket.ended = true }
  socket.destroy = () => { trace.push([name, 'destroy']); socket.destroyed = true; socket.emit('close') }
  socket.pause = () => { trace.push([name, 'pause']); socket.paused = true }
  socket.resume = () => { trace.push([name, 'resume']); socket.paused = false }
  socket.pipe = (destination) => {
    trace.push([name, 'pipe'])
    socket.on('data', (bytes) => destination.write(bytes))
    socket.on('end', () => destination.end())
    return destination
  }
  return socket
}

export function endpointRelayFixture(options = {}, factory = createEndpointRelay) {
  let accept
  const requests = [], connections = new Set(), upstreams = [], trace = []
  const server = new EventEmitter()
  const createServer = (received, listener) => {
    assert.deepEqual(received, { allowHalfOpen: true })
    trace.push(['createServer', received])
    accept = listener
    return server
  }
  const connect = (received) => {
    assert.deepEqual(received, { host: 'relay.invalid', port: 1234, allowHalfOpen: true })
    requests.push(received)
    trace.push(['connect', received])
    const socket = endpoint(trace, 'upstream'); upstreams.push(socket); return socket
  }
  assert.equal(factory({ host: 'relay.invalid', port: 1234, connections, connect, ...options }, createServer), server)
  const open = () => {
    const client = endpoint(trace, 'client'); accept(client)
    const upstream = upstreams.at(-1)
    return { client, upstream, send: (bytes) => client.emit('data', Buffer.from(bytes)),
      async receive(bytes) { upstream.emit('data', Buffer.from(bytes)); await turn() },
      text: () => Buffer.concat(client.writes).toString(),
      sent: () => Buffer.concat(upstream.writes).toString() }
  }
  return { open, requests, connections, trace, close: () => { for (const socket of connections) socket.destroy() } }
}

export const modelResponse = (status) => `HTTP/1.1 ${status} Result\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nfirst\r\n6\r\nsecond\r\n5\r\nthird\r\n0\r\n\r\n`
