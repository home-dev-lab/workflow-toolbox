// Real dependencies are the purpose here: executable spawn, stdin hold, and broker socket replies.
// Resource readings and time-based admission policy belong to the external admitter, not this test.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { describe, expect, it } from 'vitest'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'
import { fileEvent } from './helpers/file-event.js'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { createSuiteLockBroker } from '../../../../plugin/bin/lib/host/lane-suite-lock-broker.mjs'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { acquireSuiteLock, readSuiteLock, releaseSuiteLock } from '../../../../plugin/bin/lib/suite-lock.mjs'

type Broker = net.Server & { releaseAll: () => boolean }
type Reply = ReturnType<typeof connectClient>

function connectClient(address: string, request: object) {
  const socket = net.connect(address)
  const lines = new EventEmitterLines(socket)
  socket.write(`${JSON.stringify(request)}\n`)
  return { socket, wait: (prefix: string) => lines.wait(prefix), buffered: () => lines.text }
}

class EventEmitterLines {
  text = ''
  constructor(private socket: net.Socket) {
    socket.on('data', (chunk) => { this.text += String(chunk) })
  }
  async wait(prefix: string): Promise<string> {
    const deadline = AbortSignal.timeout(15_000)
    while (!this.text.split('\n').some((line) => line.startsWith(prefix))) {
      await once(this.socket, 'data', { signal: deadline })
    }
    return this.text.split('\n').find((line) => line.startsWith(prefix))!
  }
}

function writeStub(root: string) {
  const command = join(root, 'admitter')
  const script = `#!${process.execPath}
const { appendFileSync } = require('node:fs')
let buffer = '', marker
process.stdin.on('data', chunk => {
  buffer += chunk
  if (!buffer.includes('\\n')) return
  const request = JSON.parse(buffer.split('\\n')[0])
  marker = ${JSON.stringify(root)} + '/' + request.argv[0] + '-stdin-ended'
  appendFileSync(${JSON.stringify(join(root, 'requests.jsonl'))}, JSON.stringify(request) + '\\n')
  process.stdout.write(request.argv[0] === 'queue' ? 'QUEUE policy-busy\\n' : 'ADMITTED resource-id\\n')
})
process.stdin.on('end', () => { appendFileSync(marker, 'ended'); process.exit(0) })
`
  writeFileSync(command, script, { mode: 0o700 })
  writeFileSync(join(root, 'light-admitter.json'), JSON.stringify({ version: 1, command, args: [], timeoutS: 10 }), { mode: 0o600 })
}

async function startFixture() {
  const root = mkdtempSync(join(tmpdir(), 'wt-light-admitter-'))
  const env = sealedPluginCliEnv(root, { WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: '' })
  const server = createSuiteLockBroker({ env, label: 'protocol-fixture' }) as Broker
  const address = join(root, 'broker.sock')
  writeStub(root)
  server.listen(address); await once(server, 'listening')
  const holder = await acquireSuiteLock({ root, env, argv: ['exclusive-holder'] })
  const clients: Reply[] = []
  const connect = (request: object) => { const client = connectClient(address, request); clients.push(client); return client }
  return { root, server, holder, connect, close: async () => {
    const closed = once(server, 'close')
    for (const client of clients) client.socket.destroy()
    server.releaseAll(); releaseSuiteLock(holder); server.close(); await closed
    rmSync(root, { recursive: true, force: true })
  } }
}

// Grant order among queued requests is queue policy: a light request may pass an exclusive one.
// Each grant is ended as it arrives; waiting for a fixed order would hold the next grant forever.
async function drainGrants(root: string, clients: Record<string, Reply>): Promise<Record<string, string>> {
  let pending = Object.entries(clients).map(([name, client]) => ({
    name, grant: client.wait('granted ').then((line) => ({ name, line })) }))
  for (const entry of pending) entry.grant.catch(() => undefined)
  const grants: Record<string, string> = {}
  while (pending.length > 0) {
    const { name, line } = await Promise.race(pending.map((entry) => entry.grant))
    const holder = readSuiteLock({ root }).holder
    expect(holder).not.toBeNull()
    expect(line).toBe(`granted ${holder.leaseId}`)
    grants[name] = line
    pending = pending.filter((entry) => entry.name !== name)
    const socket = clients[name]!.socket
    const closed = once(socket, 'close'); socket.end(); await closed
  }
  return grants
}

async function checkQueueCases(f: Awaited<ReturnType<typeof startFixture>>) {
  const full = f.connect({ argv: ['full'], waitS: 30 })
  await full.wait('progress ')
  const offload = f.connect({ argv: ['offload'], light: true, waitS: 30,
    offload: { version: 1, requestId: 'request', cwd: f.root } })
  await offload.wait('progress ')
  const queued = f.connect({ argv: ['queue'], light: true, waitS: 30 })
  await queued.wait('progress ')
  const requests = readFileSync(join(f.root, 'requests.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  expect(requests.map((request) => request.argv[0])).toEqual(['light', 'queue'])
  expect(readSuiteLock({ root: f.root }).holder.leaseId).toBe(f.holder.holder.leaseId)
  for (const client of [full, offload, queued]) expect(client.buffered()).not.toMatch(/^granted /m)
  releaseSuiteLock(f.holder)
  const grants = await drainGrants(f.root, { full, offload, queued })
  expect(Object.keys(grants).sort()).toEqual(['full', 'offload', 'queued'])
  for (const line of Object.values(grants)) expect(line).toMatch(/^granted /)
  expect(grants.queued).not.toBe('granted resource-id')
  expect(full.buffered()).toMatch(/^granted /m)
  expect(readSuiteLock({ root: f.root }).holder).toBeNull()
}

async function waitForStdinEnd(root: string) {
  const marker = join(root, 'light-stdin-ended')
  const waiting = fileEvent(root, () => existsSync(marker) && readFileSync(marker, 'utf8') === 'ended', { timeoutMs: 15_000, description: marker })
  try {
    await waiting.promise
    expect(readFileSync(marker, 'utf8')).toBe('ended')
  } finally { waiting.close() }
}

describe.skipIf(process.platform === 'win32')('external light admission broker protocol', () => {
  it('admits light work beside a holder, excludes full/offload, and queues a policy refusal', async () => {
    const f = await startFixture()
    try {
      const light = f.connect({ argv: ['light'], light: true, waitS: 30 })
      expect(await light.wait('granted ')).toBe('granted resource-id')
      expect(existsSync(join(f.root, 'light-stdin-ended'))).toBe(false)
      expect(readSuiteLock({ root: f.root }).holder.leaseId).toBe(f.holder.holder.leaseId)
      await checkQueueCases(f)
      const journalDir = join(f.root, 'light-admission.d')
      const rows = readdirSync(journalDir).flatMap((file) => readFileSync(join(journalDir, file), 'utf8').trim().split('\n').map((line) => JSON.parse(line)))
      expect(rows).toContainEqual(expect.objectContaining({ event: 'admitted', id: 'resource-id', label: 'protocol-fixture' }))
      expect(rows).toContainEqual(expect.objectContaining({ event: 'queued', reason: 'policy-busy' }))
      expect(existsSync(join(f.root, 'light-stdin-ended'))).toBe(false)
      expect(f.server.releaseAll()).toBe(true)
      expect(readFileSync(join(journalDir, readdirSync(journalDir)[0]!), 'utf8')).toContain('"event":"released"')
      await waitForStdinEnd(f.root)
    } finally { await f.close() }
  }, 30_000)
})
