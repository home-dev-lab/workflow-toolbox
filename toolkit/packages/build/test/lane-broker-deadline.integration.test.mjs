// integration: real broker sockets and child IPC prove atomic cross-process admission authority.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { harness } from './fixtures/broker-deadline-harness.mjs'
import { fork } from 'node:child_process'
import net from 'node:net'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { acquireSuiteLock, releaseSuiteLock } from '../../../../plugin/bin/lib/suite-lock.mjs'
import { queryBrokerQueue } from '../../../../plugin/bin/lib/host/lane-suite-queue.mjs'

// A real socket answers on the host's own time, whatever clock the test under way drives.
const hostNow = performance.now.bind(performance), hostTimeout = globalThis.setTimeout
const base = new URL('../../../../plugin/bin/lib/host/', import.meta.url)
const { createSuiteLockBroker } = await import(process.env.WT_LANE_BROKER_MODULE ?? new URL('lane-suite-lock-broker.mjs', base))

test('native-aggregate: provisional mutex ownership never pauses through a publication failure', { skip: process.platform === 'win32' && 'the installed sandbox broker uses Unix sockets' }, async (t) => {
  let broker, client
  t.after(async () => {
    t.mock.restoreAll(); syncBuiltinESMExports()
    client?.destroy(); broker?.releaseAll()
    if (broker?.listening) await new Promise((resolve) => broker.close(resolve))
    await new Promise((resolve) => setImmediate(resolve))
  })
  const h = harness(t, { timeout: 0.2, decisionGrace: 0, idleWindow: 0.05 })
  broker = createSuiteLockBroker({ runId: '1-1', env: { WT_SUITE_LOCK_DIR: h.lock, WT_SUITE_LOCK_STATIC_LANE: '0' } })
  const socket = join(h.root, 'broker.sock'), lockDir = join(h.lock, 'lock.d')
  broker.listen(socket); await once(broker, 'listening')
  const holderFile = join(lockDir, 'holder.json'), open = fs.openSync, write = fs.writeFileSync
  let provisional = false, holderFd
  // The holder is created exclusively, then written through its descriptor: fail that write. The failed
  // publication only empties its own file, so the lock directory stays behind for the half-created bound.
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = open(file, ...args)
    if (file === holderFile) holderFd = fd
    return fd
  })
  t.mock.method(fs, 'writeFileSync', (target, ...args) => {
    if (holderFd !== undefined && target === holderFd) { provisional = true; throw Object.assign(new Error('fixture publication denied'), { code: 'EPERM' }) }
    return write(target, ...args)
  })
  syncBuiltinESMExports()
  h.evidence(() => broker.queueState('1-1'))
  client = net.createConnection(socket)
  client.on('data', () => {})
  await once(client, 'connect')
  client.write(`${JSON.stringify({ argv: ['fixture'], waitS: 1 })}\n`)
  await until(() => provisional)
  assert.equal(h.terminal.length, 0)
  await h.tick(450)
  assert.equal(provisional, true, 'the real acquisition must have taken its private provisional mutex')
  assert.equal(fs.existsSync(holderFile) ? fs.readFileSync(holderFile, 'utf8') : null, '', 'the failed publication leaves its emptied holder, never removed by path')
  assert.equal(h.terminal[0]?.[0], 126, 'a provisional owner must not masquerade as a queued request')
})

async function until(predicate) {
  const end = hostNow() + 10_000
  while (!predicate()) {
    assert.ok(hostNow() < end, 'private broker did not reach expected state')
    await new Promise((resolve) => hostTimeout(resolve, 10))
  }
}

function startBrokerTransport(registered) {
  const root = fs.mkdtempSync(join(tmpdir(), 'broker-query-')), lock = join(root, 'lock')
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\broker-query-${process.pid}-${Date.now()}` : join(root, 'broker.sock')
  const helper = fork(new URL('lane-suite-lock-broker.mjs', base), ['--socket', socket, ...(registered ? ['--run-id', '1-1'] : []), '--parent', String(process.pid)], { env: { ...process.env, WT_SUITE_LOCK_DIR: lock, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: '', WT_SUITE_LOCK_STATIC_LANE: '0' }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  return { root, lock, socket, helper, clients: [] }
}

function connectBrokerClient(socket, clients) {
  const client = net.createConnection(socket), state = { text: '', client }
  clients.push(client)
  client.on('data', (data) => { state.text += data })
  client.on('connect', () => client.write(`${JSON.stringify({ argv: ['fixture'], waitS: 10 })}\n`))
  return state
}

function stopBrokerTransport(clients, holder, helper) {
  for (const client of clients) client.destroy()
  if (holder) releaseSuiteLock(holder)
  const exited = once(helper, 'exit')
  helper.kill('SIGTERM')
  return exited
}

for (const registered of [true, false]) test(`native-transport: ${registered ? 'prebound' : 'parent-registered'} helper reports grant and overlap atomically`, { skip: process.platform === 'win32' && 'the installed sandbox broker uses Unix sockets' }, async () => {
  const { root, lock, socket, helper, clients } = startBrokerTransport(registered)
  let holder
  try {
    holder = await acquireSuiteLock({ root: lock, env: { WT_SUITE_LOCK_STATIC_LANE: '0' } })
    await until(() => fs.existsSync(`${socket}.ready`))
    const connect = () => connectBrokerClient(socket, clients)
    const first = connect()
    await until(() => first.text.includes('wait '))
    assert.equal((await queryBrokerQueue(helper, '1-1')).status, 'queued')
    assert.equal((await queryBrokerQueue(helper, '1-1', true)).terminate, false, 'a waiting request must veto the serialized timeout decision')
    assert.equal(await queryBrokerQueue(helper, 'foreign'), null)
    releaseSuiteLock(holder); holder = null
    await until(() => first.text.includes('granted '))
    assert.equal((await queryBrokerQueue(helper, '1-1')).status, 'running', 'last wait record cannot outlive the grant')
    assert.equal((await queryBrokerQueue(helper, '1-1', true)).terminate, false, 'an admitted holder must veto timeout termination')
    const second = connect()
    await until(() => second.text.includes('wait '))
    assert.equal((await queryBrokerQueue(helper, '1-1')).status, 'running', 'one holding plus one waiting never pauses')
    assert.equal((await queryBrokerQueue(helper, '1-1', true)).terminate, false)
    first.client.end()
    await until(() => second.text.includes('granted '))
    assert.equal((await queryBrokerQueue(helper, '1-1')).status, 'running')
    second.client.end()
    let verdict
    for (let attempt = 0; attempt < 100; attempt++) {
      verdict = await queryBrokerQueue(helper, '1-1', true)
      if (verdict?.terminate) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(verdict?.terminate, true, 'no admitted request must authorize termination')
    const late = connect()
    await until(() => late.text.includes('error '))
    assert.match(late.text, /timeout authorized/, 'the IPC verdict must fence subsequent socket admission')
  } finally {
    await stopBrokerTransport(clients, holder, helper)
    fs.rmSync(root, { recursive: true, force: true })
  }
})
