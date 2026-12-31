import assert from 'node:assert/strict'
import { test } from 'node:test'
import http from 'node:http'
import { Duplex } from 'node:stream'
import { endpointRelayFixture, modelResponse } from './helpers/endpoint-relay-fixture.mjs'
import { createAll429Stop, createModelObservation } from '../../../../plugin/bin/lib/host/lane-all-429.mjs'
import { responseObserver } from '../../../../plugin/bin/lib/host/lane-http-observer.mjs'
import { appendTo } from '../../../test-support/captured-output.mjs'

async function fixture(statuses, run, observe = () => {}) {
  const events = []
  const bridge = endpointRelayFixture({
    observe: (event) => { if (event?.phase === 'complete') events.push(event.status); observe(event) } })
  const call = () => relayCall(bridge, statuses.shift() ?? 429)
  try { await run(call, events) }
  finally { bridge.close() }
}

async function relayCall(bridge, status) {
  const socket = bridge.open()
  const wire = new Duplex({ read() {}, write(bytes, _encoding, done) { socket.send(bytes); done() } })
  const write = socket.client.write
  socket.client.write = (bytes) => { wire.push(bytes); return write(bytes) }
  const result = new Promise((resolve, reject) => {
    const request = http.request({ host: 'relay.invalid', port: 1234, method: 'POST', path: '/v1/chat/completions',
      headers: { Authorization: 'Bearer sk-test-FAKE', 'Content-Length': '2' }, createConnection: () => wire }, (response) => {
      const chunks = []; response.on('data', appendTo(chunks))
      response.on('end', () => resolve(Buffer.concat(chunks).toString()))
    })
    request.on('error', reject); request.end('{}')
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(socket.sent(), 'POST /v1/chat/completions HTTP/1.1\r\nAuthorization: Bearer sk-test-FAKE\r\nContent-Length: 2\r\nHost: relay.invalid:1234\r\nConnection: close\r\n\r\n{}')
  const response = modelResponse(status)
  for (const bytes of [response.slice(0, -12), response.slice(-12)]) await socket.receive(bytes)
  assert.equal(socket.text(), response, 'response bytes must reach the client unchanged')
  return result
}

test('bridge observes each completed refusal without recording credentials', async () => {
  const stops = []
  const verdict = createAll429Stop({ relay: 'http://127.0.0.1/v1', stop: (...args) => stops.push(args) })
  await fixture([429, 429, 429], async (call, events) => {
    for (let index = 0; index < 3; index += 1) await call()
    assert.deepEqual(events, [429, 429, 429])
    assert.ok(!JSON.stringify(events).includes('sk-test-FAKE'))
    assert.equal(stops.length, 1)
    assert.equal(stops[0][0], 123)
    assert.match(stops[0][1], /every model call \(3 of 3\).*http:\/\/127\.0\.0\.1\/v1/)
  }, (status) => verdict.observe(status))
})

test('streamed success reaches the child byte-identical and is observed', async () => {
  await fixture([429, 200, 429, 429], async (call, events) => {
    for (let index = 0; index < 4; index += 1) assert.equal(await call(), 'firstsecondthird')
    assert.deepEqual(events, [429, 200, 429, 429])
  })
})

test('all-429 stops through the worker callback with distinct exit and relay line', () => {
  const stops = []
  const verdict = createAll429Stop({ relay: 'http://127.0.0.1:1234/v1', stop: (...args) => stops.push(args) })
  for (const status of [429, 429, 429, 429]) verdict.observe(status)
  assert.deepEqual(stops, [[123, 'wt-lane: stopped: every model call (3 of 3) was refused with 429 by http://127.0.0.1:1234/v1; the relay or its account is refusing, not the lane']])
})

test('success, other failure, transport and below threshold never stop', () => {
  for (const statuses of [[429, 200, 429, 429], [429, 500, 429, 429], [null, 429, 429, 429], [429, 429]]) {
    const verdict = createAll429Stop({ stop: () => assert.fail('false all-429 stop') })
    for (const status of statuses) verdict.observe(status)
  }
})

test('https is unavailable once and leaves final configuration byte-identical', () => {
  const lines = []
  const env = { OPENCODE_CONFIG_CONTENT: '{"instructions":["CLAUDE.md"]}' }
  const before = { ...env }
  const observation = createModelObservation({ appendLine: appendTo(lines), onStop: () => assert.fail('stop') })
  observation.plan({ baseURL: 'https://127.0.0.1:443/v1', endpoints: [], hosts: [] }, env)
  observation.unavailable('another reason')
  assert.deepEqual(env, before)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /^wt-lane: all-429 stop unavailable for this lane:/)
})

test('final-precedence content pins relay despite a project baseURL override', () => {
  const env = { OPENCODE_CONFIG_CONTENT: '{"instructions":["CLAUDE.md"]}' }
  const observation = createModelObservation({ appendLine: assert.fail, onStop: assert.fail })
  observation.plan({ provider: 'fixture', baseURL: 'http://127.0.0.1:1234/v1', endpoints: [{}], hosts: [] }, env)
  const project = { provider: { fixture: { options: { baseURL: 'http://127.0.0.1:9999' } } } }
  const effective = { ...project, ...JSON.parse(env.OPENCODE_CONFIG_CONTENT) }
  assert.equal(effective.provider.fixture.options.baseURL, 'http://127.0.0.1:1234/v1')
  assert.deepEqual(effective.instructions, ['CLAUDE.md'])
})

test('HTTP framing handles fragmented chunked and content-length keepalive', () => {
  const statuses = []
  const observer = responseObserver(appendTo(statuses))
  const bytes = 'HTTP/1.1 429 Too Many Requests\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\nHTTP/1.1 429 Refused\r\nContent-Length: 1\r\n\r\nx'
  for (const byte of Buffer.from(bytes)) observer.data(Buffer.from([byte]))
  observer.end()
  assert.deepEqual(statuses, [429, 429])
})
