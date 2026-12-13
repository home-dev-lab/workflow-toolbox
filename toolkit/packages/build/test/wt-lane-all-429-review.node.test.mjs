import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventEmitter, once } from 'node:events'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createModelObservation } from '../../../../plugin/bin/lib/host/lane-all-429.mjs'
import { relayObserver, createRelayVerdict, helperModelDelivery, createEndpointRelay } from '../../../../plugin/bin/lib/host/lane-egress-proxy.mjs'
import net from 'node:net'
import { Writable } from 'node:stream'
import { terminateLane } from '../../../../plugin/bin/lib/lane-supervisor-core.mjs'

const host = new URL('../../../../plugin/bin/lib/host/', import.meta.url)
const launcher = new URL('../../../../plugin/bin/wt-lane.mjs', import.meta.url)
const request = (route = '/v1/chat/completions', length = 0) => `POST ${route} HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${length}\r\n\r\n`
const response = (status = 429, length = 0) => `HTTP/1.1 ${status} Result\r\nContent-Length: ${length}\r\n\r\n`

function setup(baseURL = 'http://127.0.0.1:1234/v1', content = {}) {
  const stops = [], lines = []
  const env = { OPENCODE_CONFIG_CONTENT: JSON.stringify(content) }
  const observation = createModelObservation({ appendLine: (line) => lines.push(line), onStop: (...args) => stops.push(args) })
  observation.plan({ provider: 'p', baseURL, endpoints: [{}], hosts: [] }, env)
  const verdict = createRelayVerdict((event) => {
    if (event.phase === 'unavailable') lines.push(event.reason)
    else observation.observe(event)
  })
  return { stops, lines, env, observation, verdict }
}

function connection(context, basePath = '/v1') {
  const client = new EventEmitter()
  const upstream = new EventEmitter()
  upstream.write = (_bytes, done) => { done?.(); return true }
  upstream.end = () => {}
  const statuses = []
  const observer = relayObserver(client, (event) => { statuses.push(event); context.verdict.observe(event) }, basePath)
  forwarding()(client, upstream, observer, context.verdict)
  return { send: (bytes) => client.emit('data', Buffer.from(bytes)),
    receive: async (bytes) => { observer.data(Buffer.from(bytes)); await new Promise((resolve) => setImmediate(resolve)) },
    end: () => client.emit('end'), statuses }
}

async function refusals(socket, count = 3) {
  for (let i = 0; i < count; i += 1) { socket.send(request()); await socket.receive(response()) }
}

test('partial request headers reserve an outstanding call before forwarding', async () => {
  const context = setup(), client = new EventEmitter(), upstream = new EventEmitter()
  const observer = relayObserver(client, context.verdict.observe, '/v1')
  upstream.write = (_bytes, done) => {
    for (let i = 0; i < 3; i += 1) {
      context.verdict.observe({ phase: 'request' })
      context.verdict.observe({ phase: 'complete', status: 429 })
    }
    done?.(); return true
  }
  forwarding()(client, upstream, observer, context.verdict)
  client.emit('data', Buffer.from(request().slice(0, -2)))
  assert.equal(context.stops.length, 0, 'partial headers must block stop')
})

test('malformed chunk trailer on third refusal is unavailable', async () => {
  const context = setup(), socket = connection(context)
  await refusals(socket, 2)
  socket.send(request())
  await socket.receive('HTTP/1.1 429 Result\r\nTransfer-Encoding: chunked\r\n\r\n0\r\nNOT-A-HEADER\r\n\r\n')
  assert.equal(context.stops.length, 0, 'invalid trailer must block stop')
  assert.equal(context.lines.length, 1)
})

test('surplus response in completion buffer is unavailable', async () => {
  const context = setup(), socket = connection(context)
  await refusals(socket, 2)
  socket.send(request()); await socket.receive(response() + response(200))
  assert.equal(context.stops.length, 0, 'surplus response must block stop')
  assert.equal(context.lines.length, 1)
})

test('deferred completion accounts for a fourth admitted request and success', async () => {
  const context = setup(), socket = connection(context), fourth = connection(context)
  await refusals(socket, 2)
  socket.send(request())
  const completed = socket.receive(response())
  fourth.send(request())
  await completed
  assert.equal(context.stops.length, 0, 'fourth admitted request must prevent stale stop')
  await fourth.receive(response(200))
  await refusals(socket)
  assert.equal(context.stops.length, 0, 'success must permanently prevent stop')
})

test('parent ignores raw verdict prefixes and duplicate stop after helper exit', () => {
  const context = setup()
  for (let i = 0; i < 4; i += 1) context.observation.observe(429)
  assert.equal(context.stops.length, 0, 'parent must not compute a verdict')
  const relay = new EventEmitter()
  sandboxFunction('observeModelBridge', '// Inside the namespace,')(relay, { observe: context.observation.observe })
  relay.emit('exit', 1)
  assert.equal(context.lines.length, 1, 'real helper exit must announce unavailable')
  context.observation.observe({ phase: 'stop', count: 3 })
  context.observation.observe(null)
  context.observation.observe({ phase: 'stop', count: 3 })
  assert.equal(context.stops.length, 1, 'duplicate stop must be idempotent')
  assert.equal(context.lines.length, 1)
})

test('child exit before stop ignores the late helper message', () => {
  const context = setup()
  context.observation.end()
  context.observation.observe({ phase: 'stop', count: 3 })
  assert.equal(context.stops.length, 0)
})

test('IPC send failure and disconnect leave normal timeout runnable', async () => {
  for (const channel of [
    { connected: false, send: assert.fail },
    { connected: true, send() { throw new Error('synthetic IPC failure') } },
    { connected: true, send(_event, done) { done(new Error('synthetic IPC failure')) } },
  ]) {
    const deliver = helperModelDelivery(channel)
    const verdict = createRelayVerdict(deliver, 1)
    verdict.observe({ phase: 'request' }); verdict.observe({ phase: 'complete', status: 429 })
    assert.equal(verdict.stopped, true)
    await lostDeliveryDeadline()
  }
})

async function lostDeliveryDeadline() {
  const directory = mkdtempSync(path.join(tmpdir(), 'lane-lost-stop-test-'))
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' })
  const closed = once(child, 'close'), receipts = []
  const record = { workerPid: child.pid, childPid: child.pid }
  const state = { baseState: {}, current: () => record, writeState() {} }
  const consent = { terminateLane: (value, options) => terminateLane(value, { ...options, graceMs: 0 }) }
  const deadline = ({ endGroup }) => {
    const timer = setTimeout(() => endGroup(124), 5)
    return { clear: () => clearTimeout(timer) }
  }
  const fakeProcess = { removeAllListeners() {}, on() {} }
  const lifecycle = lifecycleFactory()(fakeProcess, path, () => {}, rmSync, deadline,
    (_file, bytes) => receipts.push(bytes), 0, 0)
  try {
    const { session } = productionSession(directory, receipts)
    lifecycle({ opts: { log: path.join(directory, 'run.log') } }, consent, session, child, state, '', () => {})
    const [, signal] = await Promise.race([closed, new Promise((_, reject) => {
      setTimeout(() => reject(new Error('lost stop stranded child')), 2000).unref()
    })])
    assert.ok(['SIGTERM', 'SIGKILL'].includes(signal))
    assert.match(receipts.join(''), /EXIT=124/, 'normal deadline must terminate lane after lost IPC')
  } finally { try { process.kill(-child.pid, 'SIGKILL') } catch {} await closed; rmSync(directory, { recursive: true, force: true }) }
}

async function rawSocket(port) {
  const socket = net.connect({ host: '127.0.0.1', port })
  socket.on('error', () => {})
  socket.on('data', () => {})
  await once(socket, 'connect')
  return socket
}

async function gateFixture(run) {
  const sockets = new Set(), received = [], messages = []
  const upstream = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('data', (bytes) => { received.push(bytes.toString()); socket.write(response()) })
  })
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening')
  const bridge = createEndpointRelay({ host: '127.0.0.1', port: upstream.address().port,
    connections: sockets, minimum: 1, observe: (event) => messages.push(event) })
  bridge.listen(0, '127.0.0.1'); await once(bridge, 'listening')
  try { await run(bridge.address().port, received, messages, sockets) }
  finally { for (const socket of sockets) socket.destroy(); bridge.close(); upstream.close() }
}

test('committed forward gate blocks bytes on existing and newly accepted connections upstream', async () => {
  await gateFixture(async (port, received, messages, sockets) => {
    const existing = await rawSocket(port), active = await rawSocket(port)
    sockets.add(existing); sockets.add(active)
    active.write(request())
    for (let i = 0; i < 100 && !messages.some((event) => event.phase === 'stop'); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    assert.ok(messages.some((event) => event.phase === 'stop'), 'helper must commit without parent processing')
    existing.write('EXISTING-NOT-ADMITTED')
    active.write('REUSED-NOT-ADMITTED')
    const fresh = await rawSocket(port); sockets.add(fresh)
    fresh.write('NEW-NOT-ADMITTED')
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(received.join(''), request(), 'post-commit bytes must never reach upstream')
  })
})

const credentialProbe = `
import http from 'node:http'; import { once } from 'node:events';
import { createEndpointRelay } from process.env.PROXY_MODULE;
`

function credentialProgram() {
  return credentialProbe.replace("from process.env.PROXY_MODULE", `from ${JSON.stringify(process.env.WT_TEST_PROXY_MODULE ?? new URL('lane-egress-proxy.mjs', host).href)}`) + `
import net from 'node:net';
const sockets = new Set(); const messages = [];
const terminalPhase = process.env.MALFORMED === '1' ? 'unavailable' : 'stop';
let terminalObserved;
const terminalEvent = new Promise(resolve=>{terminalObserved=resolve});
const observationModule = new URL('lane-all-429.mjs', ${JSON.stringify(new URL('lane-egress-proxy.mjs', host).href)});
const { createModelObservation } = await import(observationModule);
const parent = createModelObservation({appendLine:line=>messages.push(line),onStop:(code,line)=>messages.push(line+'\\nEXIT='+code)});
parent.plan({provider:'p',baseURL:'http://127.0.0.1:1234/v1',endpoints:[{}],hosts:[]},{OPENCODE_CONFIG_CONTENT:'{}'});
const upstream = net.createServer(socket => {
  sockets.add(socket);
  socket.on('data', () => {
    if (process.env.MALFORMED !== '1') { socket.end('HTTP/1.1 429 R\\r\\nContent-Length: 0\\r\\n\\r\\n'); return; }
    socket.write('HTTP/1.1 429 R\\r\\nTransfer-Encoding: chunked\\r\\n\\r\\n');
    setTimeout(()=>socket.end('1;x=\\x00AUTH-SEED-TEST BODY-SEED-TEST\\r\\nx\\r\\n0\\r\\n\\r\\n'),10);
  });
});
upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
const bridge = createEndpointRelay({host:'127.0.0.1',port:upstream.address().port,connections:sockets,minimum:1,
 observe:event=>{messages.push(event);parent.observe(event);if(event.phase===terminalPhase)terminalObserved()}});
bridge.listen(0,'127.0.0.1'); await once(bridge,'listening');
const client = net.connect(bridge.address().port,'127.0.0.1'); sockets.add(client);
client.on('data',()=>{}); client.on('error',()=>{}); await once(client,'connect');
client.write('POST /v1/messages HTTP/1.1\\r\\nHost: localhost\\r\\nAuthorization: Bearer AUTH-SEED-TEST\\r\\nContent-Length: 14\\r\\n\\r\\nBODY-SEED-TEST');
let timer;
try {
  await Promise.race([terminalEvent, new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(new Error('Timed out waiting for relay '+terminalPhase+' event')),10000);
  })]);
  console.log(JSON.stringify(messages));
} finally {
  clearTimeout(timer);
  for(const socket of sockets) socket.destroy(); bridge.close(); upstream.close();
}
`
}

async function capturedProbe(malformed, env = process.env) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', credentialProgram()], {
    env: { ...env, MALFORMED: malformed ? '1' : '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', (bytes) => { output += bytes })
  child.stderr.on('data', (bytes) => { output += bytes })
  const [code] = await once(child, 'close')
  assert.equal(code, 0, output)
  return output
}

test('credential capture includes stderr diagnostics and receipt on malformed and stopping paths', async () => {
  for (const malformed of [false, true]) {
    const output = await capturedProbe(malformed)
    assertNoSeeds(output)
    assert.match(output, malformed ? /unavailable/ : /stop/)
  }
})

test('buffered success cannot lose to three pipelined refusals', async () => {
  const context = setup(), socket = connection(context)
  const success = connection(context)
  success.send(request()); await success.receive(response(200))
  await refusals(connection(context))
  assert.equal(context.stops.length, 0, 'completed success must latch before later refusals')
  socket.send(request().repeat(4))
  await socket.receive(response().repeat(3) + response(200))
  assert.equal(context.stops.length, 0, 'buffered success must prevent a false stop')
})

test('outstanding model call on any connection blocks the verdict', async () => {
  const context = setup(), pending = connection(context)
  pending.send(request())
  await refusals(connection(context))
  assert.equal(context.stops.length, 0, 'outstanding model request must block stop')
  await pending.receive(response())
  assert.equal(context.stops.length, 1)
})

test('model routes outside configured base path never count', async () => {
  const context = setup(), socket = connection(context)
  for (let i = 0; i < 3; i += 1) { socket.send(request('/admin/messages')); await socket.receive(response()) }
  assert.equal(context.stops.length, 0, 'administrative route is not a model call')
})

test('non-429 status is recorded before its body completes', async () => {
  const context = setup(), pending = connection(context)
  pending.send(request()); await pending.receive(response(500, 1))
  assert.ok(pending.statuses.some((event) => event?.status === 500), '500 status must be visible at headers')
  await pending.receive('x')
  await refusals(connection(context))
  assert.equal(context.stops.length, 0, 'completed non-429 must permanently block stop')
})

function forwarding() {
  const text = readFileSync(new URL('lane-egress-proxy.mjs', host), 'utf8')
  const code = text.slice(text.indexOf('function forwardClient('), text.indexOf('export function relayObserver('))
  return new Function(`${code}; return forwardClient`)()
}

function sandboxFunction(name, end, names = [], values = []) {
  const text = readFileSync(new URL('lane-sandbox.mjs', host), 'utf8')
  const code = text.slice(text.indexOf(`function ${name}(`), text.indexOf(end, text.indexOf(`function ${name}(`)))
  return new Function(...names, `${code}; return ${name}`)(...values)
}

function assertNoSeeds(output) {
  for (const seed of ['AUTH-SEED-TEST', 'BODY-SEED-TEST']) {
    const hex = Buffer.from(seed).toString('hex')
    for (const form of [seed, hex, hex.match(/../g).join(' ')]) {
      assert.ok(!output.includes(form), `${seed} leaked into captured output (${form})`)
    }
  }
}

test('last admitted upload byte must flush before a refusal can count', async () => {
  const context = setup()
  await refusals(connection(context), 2)
  const client = new EventEmitter(), callbacks = [], writes = []
  const upstream = new Writable({ write(bytes, _encoding, done) { writes.push(bytes.toString()); callbacks.push(done) } })
  const observer = relayObserver(client, context.verdict.observe, '/v1')
  forwarding()(client, upstream, observer, context.verdict)
  client.emit('data', Buffer.from(request(undefined, 1)))
  client.emit('data', Buffer.from('x'))
  observer.data(Buffer.from(response()))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(context.stops.length, 0, 'queued last upload byte must prevent stop')
  callbacks.shift()(); callbacks.shift()()
  await refusals(connection(context))
  assert.equal(context.stops.length, 0, 'early response must remain unavailable after flush')
  assert.equal(writes.at(-1), 'x')
})

function modelHelperEnvironment() {
  const state = { executableMounts: [], otherOverlays: [], guarded: [], env: {}, keptReadable: [], writable: [],
    selected: {}, git: { overlaysRo: [] }, socketDir: '/synthetic', lockDir: '/synthetic', base: '/synthetic', optionEnv: {}, bridgeState: {},
    modelObservation: { active: true, observe() {}, basePath: '/v1', minimum: 3 } }
  const names = ['safeLateOverlays', 'isForbiddenPath', 'socketMasks', 'networkBridges', 'processStartTime', 'path', 'SUITE_LOCK_BROKER']
  const values = [() => [], () => false, () => [], () => [{}], () => null, path, 'unused']
  sandboxFunction('prepareSandboxBridges', 'function sandboxPrefixOptions(', names, values)(state)
  return state.bridges[0].env
}

async function emptyChunkUpload(run) {
  const context = setup(), client = new EventEmitter(), callbacks = [], writes = [], counts = [0]
  await refusals(connection(context), 2)
  const upstream = new Writable({ write(bytes, _encoding, done) {
    writes.push({ bytes: bytes.toString(), stopped: context.verdict.stopped })
    if (bytes.length) callbacks.push(done)
    else done()
  } })
  const observer = relayObserver(client, context.verdict.observe, '/v1')
  let outstanding = 0
  const tracked = { ...observer,
    admit(bytes) { if (bytes.length) outstanding += 1; counts.push(outstanding); observer.admit(bytes) },
    flushed() { outstanding -= 1; counts.push(outstanding); observer.flushed() },
  }
  forwarding()(client, upstream, tracked, context.verdict)
  client.emit('data', Buffer.alloc(0)); client.emit('data', Buffer.alloc(0))
  await new Promise((resolve) => setImmediate(resolve))
  const header = request(undefined, 1), split = header.length - 2
  client.emit('data', Buffer.from(header.slice(0, split)))
  client.emit('data', Buffer.from(header.slice(split)))
  client.emit('data', Buffer.from('x'))
  callbacks.shift()()
  observer.data(Buffer.from(response()))
  await new Promise((resolve) => setImmediate(resolve))
  const release = () => { while (callbacks.length) callbacks.shift()() }
  try { await run({ context, counts, writes, release }) }
  finally { while (callbacks.length) callbacks.shift()(); upstream.end() }
}

test('empty chunks cannot commit while the split upload body byte is queued', async () => {
  await emptyChunkUpload(({ context, writes, release }) => {
    assert.ok(!writes.some(({ bytes }) => bytes === 'x'), 'body byte must still be queued')
    assert.equal(context.stops.length, 0, 'empty chunks must not permit stop before held body byte flushes')
    release()
    assert.deepEqual(writes.at(-1), { bytes: 'x', stopped: false }, 'body byte must reach writer without a committed stop')
    assert.equal(context.stops.length, 0, 'early response must stay unavailable after body release')
  })
})

test('empty chunks never decrement the outstanding admitted write count below zero', async () => {
  await emptyChunkUpload(({ counts }) => {
    assert.ok(counts.every((count) => count >= 0), 'outstanding admitted write count must never be negative')
  })
})

test('model helper never inherits parent NODE_OPTIONS instrumentation', () => {
  const previous = process.env.NODE_OPTIONS
  try {
    for (const option of ['--experimental-network-inspection', '--inspect=127.0.0.1:0', '--import=data:text/javascript,void%200']) {
      process.env.NODE_OPTIONS = option
      const env = modelHelperEnvironment()
      assert.ok(!Object.hasOwn(env, 'NODE_OPTIONS'), 'helper must not inherit NODE_OPTIONS')
      assert.equal(process.env.NODE_OPTIONS, option, 'parent instrumentation must remain intact')
    }
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = previous
  }
})

test('model helper strips Node debug output before malformed response parsing', async () => {
  const previous = [process.env.NODE_DEBUG, process.env.NODE_DEBUG_NATIVE]
  try {
    process.env.NODE_DEBUG = 'http'; process.env.NODE_DEBUG_NATIVE = 'http'
    const env = modelHelperEnvironment()
    const output = await capturedProbe(true, env)
    assertNoSeeds(output)
    assert.equal(env.NODE_DEBUG, undefined, 'helper must not inherit NODE_DEBUG')
    assert.equal(env.NODE_DEBUG_NATIVE, undefined, 'helper must not inherit NODE_DEBUG_NATIVE')
    assert.match(output, /unavailable/)
  } finally {
    for (const [index, key] of ['NODE_DEBUG', 'NODE_DEBUG_NATIVE'].entries()) {
      if (previous[index] === undefined) delete process.env[key]
      else process.env[key] = previous[index]
    }
  }
})

test('inline provider pin preserves providers and every unrelated field', () => {
  const content = { provider: { p: { npm: 'custom', models: { m: {} }, options: { apiKey: 'synthetic' } }, q: { name: 'other' } } }
  const context = setup(undefined, content)
  const actual = JSON.parse(context.env.OPENCODE_CONFIG_CONTENT)
  assert.deepEqual(actual.provider.q, content.provider.q, 'other provider must survive')
  assert.deepEqual(actual.provider.p, { ...content.provider.p, options: { ...content.provider.p.options, baseURL: 'http://127.0.0.1:1234/v1' } })
})

test('early rejection disables detection before upload ends', async () => {
  const context = setup(), socket = connection(context)
  socket.send(request(undefined, 100) + 'x'); await socket.receive(response())
  await refusals(connection(context), 2)
  assert.equal(context.stops.length, 0, 'early 429 must disable observation')
  assert.equal(context.lines.length, 1)
})

test('complete GET discovery permanently disables model detection', async () => {
  const context = setup(), socket = connection(context)
  socket.send('GET /v1/models HTTP/1.1\r\nHost: localhost\r\n\r\n'); await socket.receive(response(200))
  await refusals(socket)
  assert.equal(context.stops.length, 0, 'discovery must disable model detection')
  assert.equal(context.lines.length, 1)
  assert.match(context.lines[0], /GET/)
})

test('HEAD pipeline cannot fabricate three refusals from a model success', async () => {
  const context = setup(), socket = connection(context)
  socket.send('HEAD /v1/models HTTP/1.1\r\nHost: localhost\r\n\r\n' + request().repeat(3))
  await socket.receive('HTTP/1.1 200 OK\r\nContent-Length: 39\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 43\r\n\r\n' + 'HTTP/1.1 429 Refused\r\nContent-Length: 0\r\n\r\n'.repeat(3))
  assert.equal(context.stops.length, 0, 'HEAD must never fabricate an all-429 stop')
  assert.equal(context.lines.length, 1)
  assert.match(context.lines[0], /HEAD/)
})

test('aborted upload followed by refusals is unavailable once', async () => {
  const context = setup(), socket = connection(context)
  socket.send(request(undefined, 100) + 'x'); await socket.receive(response()); socket.end()
  await refusals(connection(context))
  assert.equal(context.stops.length, 0)
  assert.equal(context.lines.length, 1)
  assert.match(context.lines[0], /upload/)
})

test('two model POSTs before first response disable detection', async () => {
  const context = setup(), socket = connection(context)
  socket.send(request().repeat(2))
  assert.equal(context.lines.length, 1, 'pipelining must disable at request start')
  await socket.receive(response().repeat(2)); await refusals(connection(context))
  assert.equal(context.stops.length, 0)
})

test('v2 messages cannot count under v1 even with a matching suffix', async () => {
  const context = setup(), socket = connection(context)
  for (let i = 0; i < 3; i += 1) { socket.send(request('/v2/messages')); await socket.receive(response()) }
  assert.equal(context.stops.length, 0, 'v2 must not count under v1')
  assert.equal(context.lines.length, 1)
})

test('configured custom base counts only its own exact model route', async () => {
  const context = setup('http://127.0.0.1:1234/custom/v1'), socket = connection(context, '/custom/v1')
  for (let i = 0; i < 3; i += 1) { socket.send(request('/custom/v1/chat/completions')); await socket.receive(response()) }
  assert.equal(context.stops.length, 1, 'custom base must count')
  const other = setup('http://127.0.0.1:1234/custom/v1'), outside = connection(other, '/custom/v1')
  await refusals(outside)
  assert.equal(other.stops.length, 0, 'default base must not count under custom base')
  assert.equal(other.lines.length, 1)
})

test('unsupported framing and aborted uploads latch unavailable across connections', async () => {
  const replies = ['HTTP/1.1 100 Continue\r\n\r\n', 'HTTP/1.1 101 Switching Protocols\r\n\r\n', 'HTTP/1.1 429 Refused\r\n\r\n', 'HTTP/1.1 429 Refused\r\nContent-Length: 0\r\nTransfer-Encoding: chunked\r\n\r\n', 'garbage\r\n\r\n']
  for (const reply of replies) {
    const context = setup(), socket = connection(context)
    socket.send(request()); await socket.receive(reply); await refusals(connection(context))
    assert.equal(context.stops.length, 0, 'unsupported framing must not stop')
    assert.equal(context.lines.length, 1)
  }
  const context = setup(), socket = connection(context)
  socket.send(request(undefined, 100) + 'x'); socket.end(); await refusals(connection(context))
  assert.equal(context.stops.length, 0)
  assert.equal(context.lines.length, 1)
})

test('root base supports sequential framed model POSTs', async () => {
  const context = setup('http://127.0.0.1:1234/'), socket = connection(context, '/')
  for (let i = 0; i < 3; i += 1) { socket.send(request('/messages')); await socket.receive(response()) }
  assert.equal(context.stops.length, 1)
  assert.deepEqual(context.lines, [])
})

test('receipt identifies relay by origin without configured path credentials', () => {
  const context = setup('http://127.0.0.1:1234/token/SYNTHETIC/v1')
  context.observation.observe({ phase: 'stop', count: 3 })
  assert.equal(context.stops.length, 1)
  assert.ok(!context.stops[0][1].includes('SYNTHETIC'), 'receipt must omit configured path')
  assert.match(context.stops[0][1], /by http:\/\/127.0.0.1:1234;/)
})

test('ending observation ignores expected bridge teardown', () => {
  const context = setup()
  context.observation.end?.()
  context.observation.observe(null)
  assert.deepEqual(context.lines, [], 'normal teardown must not announce unavailable')
})

function lifecycleFactory() {
  const text = readFileSync(launcher, 'utf8')
  let code = text.slice(text.indexOf('function createWorkerLifecycle('), text.indexOf('function wireWorkerChildClose('))
  if (process.env.WT_TEST_REMOVE_MODEL_STOP === '1') code = code.replace(/endGroup\(code, \{ receiptLines: \[line\][^\n]+/, '')
  return new Function('process', 'path', 'removeReadableLaneBrief', 'rmSync', 'createLaneDeadline', 'appendFileSync', 'GRACE_MS', 'DECISION_TRANSITION_BOUND_MS', `${code}; return createWorkerLifecycle`)
}

function productionSession(directory, receipts) {
  const text = readFileSync(launcher, 'utf8')
  const code = text.slice(text.indexOf('function prepareWorkerSession('), text.indexOf('function superviseLaneWorker('))
  const names = ['process', 'path', 'mkdirSync', 'writeEnvLog', 'writeLaneStage', 'openSync', 'makeReadableLaneBrief', 'appendFileSync', 'applyLanePriority', 'workerModelObservation', 'createModelObservation', 'appendLaneReceipt', 'spawn', 'removeReadableLaneBrief']
  const noop = () => {}
  const fakeProcess = { pid: process.pid, platform: process.platform, on: noop, stdout: { write: noop } }
  const factory = new Function(...names, `${code}; return prepareWorkerSession`)
  const prepare = factory(fakeProcess, path, noop, noop, noop, () => 1, () => ({ directory, file: 'brief.md' }), noop, noop, undefined, createModelObservation, (_fd, line) => receipts.push(line), noop, noop)
  let observation
  const modules = { supervisionPaths: () => ({}), spawnOpencode(_spawn, _bin, _args, options) { observation = options.modelObservation } }
  const launch = { opts: { dir: directory, log: path.join(directory, 'run.log'), brief: 'brief.md' } }
  const session = prepare(launch, { childEnv: {}, suiteLockSandboxPaths: { readable: [] } }, modules)
  session.spawnOptions.spawnOpencode()
  observation.plan({ provider: 'p', baseURL: 'http://127.0.0.1:1234/v1', endpoints: [{}], hosts: [] }, { OPENCODE_CONFIG_CONTENT: '{}' })
  return { session, observation }
}

test('worker modelStop publishes exit 123 and reason and terminates the child group', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'lane-stop-test-'))
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' })
  const closed = once(child, 'close')
  const receipts = [], states = []
  let current = { workerPid: child.pid, childPid: child.pid }
  const state = { baseState: {}, current: () => current, writeState: (value) => { states.push(value); current = { ...current, ...value } } }
  const consent = { terminateLane: (record, options) => terminateLane(record, { ...options, graceMs: 0 }) }
  const fakeProcess = { removeAllListeners() {}, on() {} }
  const lifecycle = lifecycleFactory()(fakeProcess, path, () => {}, rmSync, () => ({ clear() {} }), (_file, bytes) => receipts.push(bytes), 0, 0)
  try {
    const { session, observation } = productionSession(directory, receipts)
    lifecycle({ opts: { log: path.join(directory, 'run.log') } }, consent, session, child, state, '', () => {})
    observation.observe({ phase: 'stop', count: 3 })
    assert.match(receipts.join(''), /every model call \(3 of 3\).*\nEXIT=123\n/, 'worker must publish all-429 receipt and exit 123')
    assert.equal(states.at(-1)?.reason, 'all-model-calls-429')
    assert.equal(states.at(-1)?.exit, 123)
    const [, signal] = await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(new Error('child group survived')), 2000).unref())])
    assert.ok(['SIGTERM', 'SIGKILL'].includes(signal), 'child process group must be terminated')
  } finally { try { process.kill(-child.pid, 'SIGKILL') } catch {} await closed; rmSync(directory, { recursive: true, force: true }) }
})

test('production sandbox disposal suppresses bridge teardown unavailability', () => {
  const context = setup()
  const text = readFileSync(new URL('lane-sandbox.mjs', host), 'utf8')
  const code = text.slice(text.indexOf('function sandboxPlanResult('), text.indexOf('function historySafeExempt('))
  const factory = new Function('rmSync', `${code}; return sandboxPlanResult`)(() => {})
  const state = { selected: {}, bridgeState: {}, bridge: { relays: [{ kill() { context.observation.observe(null) } }] }, modelObservation: context.observation, bridges: [], network: {}, git: {}, extras: {} }
  const plan = factory(state, null, '')
  plan.dispose(); plan.dispose()
  assert.deepEqual(context.lines, [], 'normal production disposal must suppress unavailable')
})
