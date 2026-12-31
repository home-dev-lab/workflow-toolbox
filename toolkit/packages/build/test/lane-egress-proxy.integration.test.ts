// Kernel FIFO nonblocking opens, real TLS ClientHello bytes, parent-death cleanup, and the log writer's symlink and inode
// guarantees require native I/O.
import { spawn, spawnSync, HOOK_SPAWN_TIMEOUT_MS } from '../../../test-support/bounded-hook-spawn.mjs'
import { once } from 'node:events'
import { constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, watch, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import tls from 'node:tls'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
// @ts-expect-error shipped JavaScript host module
import { createEgressProxy, egressLogWriter, readClientHello } from '../../../../plugin/bin/lib/host/lane-egress-proxy.mjs'
import { appendTo } from '../../../test-support/captured-output.mjs'
import { resolvePublicAddress } from '../../../test-support/egress-dns.js'

const PROXY = fileURLToPath(new URL('../../../../plugin/bin/lib/host/lane-egress-proxy.mjs', import.meta.url))

it.skipIf(process.platform !== 'linux')('does not block opening an existing FIFO egress log', () => {
  const root = mkdtempSync(join(tmpdir(), 'egress-fifo-'))
  try {
    const fifo = join(root, 'log')
    expect(spawnSync('mkfifo', [fifo]).status).toBe(0)
    const result = spawnSync(process.execPath, ['-e', `import(${JSON.stringify(pathToFileURL(PROXY).href)}).then(m => { m.egressLogWriter(${JSON.stringify(fifo)})({ host: 'example.com' }) })`], { encoding: 'utf8' })
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
  } finally { rmSync(root, { recursive: true, force: true }) }
}, HOOK_SPAWN_TIMEOUT_MS * 2 + 5000)

async function listen(server: net.Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as net.AddressInfo).port
}

async function tunnelWithServername(servername: string) {
  const received: Buffer[] = [], connections = new Set<net.Socket>()
  let handshakeReceived = () => {}
  const upstream = net.createServer(c => {
    c.on('data', d => { received.push(d); if (readClientHello(Buffer.concat(received)).ok) handshakeReceived() })
    c.on('error', () => {})
  })
  const upstreamPort = await listen(upstream)
  const log: Array<Record<string, unknown>> = []
  const server = createEgressProxy({ allow: new Set(['chatgpt.com']), log: appendTo(log),
    resolve: resolvePublicAddress,
    connect: (target: unknown, onConnect: () => void) => {
      expect(target).toEqual({ host: '104.18.32.47', port: 443 })
      return net.connect(upstreamPort, '127.0.0.1', onConnect)
    },
  })
  for (const listener of [upstream, server]) listener.on('connection', (connection: net.Socket) => connections.add(connection))
  const port = await listen(server)
  const socket = net.connect(port, '127.0.0.1', () => socket.write('CONNECT chatgpt.com:443 HTTP/1.1\r\n\r\n'))
  handshakeReceived = () => socket.destroy()
  try { await observeTls(socket, servername) }
  finally {
    for (const connection of connections) connection.destroy()
    server.close(); upstream.close()
  }
  return { received: Buffer.concat(received), log }
}

async function observeTls(socket: net.Socket, servername: string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let client: tls.TLSSocket | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('containment ceiling: waiting for TLS handshake or SNI refusal')), HOOK_SPAWN_TIMEOUT_MS)
      socket.once('data', () => {
        client = tls.connect({ socket, servername, rejectUnauthorized: false })
        client.on('error', () => {})
      })
      socket.once('close', () => resolve())
      socket.on('error', reject)
    })
  } finally {
    clearTimeout(timer); client?.destroy(); socket.destroy()
    socket.removeAllListeners('data'); socket.removeAllListeners('close')
  }
}

it('a matching SNI reaches the upstream as a TLS handshake', async () => {
  const { received, log } = await tunnelWithServername('chatgpt.com')
  expect(received[0]).toBe(0x16)
  expect(readClientHello(received)).toMatchObject({ ok: true, sni: 'chatgpt.com' })
  expect(log).toEqual([{ host: 'chatgpt.com', port: 443, decision: 'allowed', reason: 'allowed' }])
}, HOOK_SPAWN_TIMEOUT_MS + 5000)

it('a mismatched SNI is refused: the tunnel closes and the upstream receives nothing', async () => {
  const { received, log } = await tunnelWithServername('attacker.workers.dev')
  expect(received.length).toBe(0)
  expect(log).toEqual([{ host: 'chatgpt.com', port: 443, decision: 'denied', reason: 'TLS SNI attacker.workers.dev does not match the CONNECT host' }])
}, HOOK_SPAWN_TIMEOUT_MS + 5000)

function waitForReceipt(root: string, sock: string, pid: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const watcher = watch(root, check)
    signal.addEventListener('abort', () => { watcher.close(); resolve() }, { once: true })
    function check() {
      if (!existsSync(`${sock}.ready`) || readFileSync(`${sock}.ready`, 'utf8') !== String(pid)) return
      watcher.close(); resolve()
    }
    check()
  })
}

it.skipIf(process.platform !== 'linux')('does not outlive its parent when the parent is SIGKILLed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wt-egress-parent-'))
  const sock = join(root, 'p.sock')
  const script = `const { spawn } = require('node:child_process'); const fs = require('node:fs')
    const stat = fs.readFileSync('/proc/' + process.pid + '/stat', 'utf8'); const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
    const p = spawn(process.execPath, [${JSON.stringify(PROXY)}, '--socket', ${JSON.stringify(sock)}, '--allow', 'chatgpt.com', '--parent', String(process.pid), '--parent-start', start], { stdio: ['ignore', 'inherit', 'ignore'], detached: true })
    p.unref(); console.log(p.pid); setInterval(() => {}, 1000)`
  const parent = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'], timeout: HOOK_SPAWN_TIMEOUT_MS, killSignal: 'SIGKILL' })
  const proxyPid = await new Promise<number>(resolve => parent.stdout.once('data', d => resolve(Number(String(d).trim()))))
  const closed = once(parent, 'close'), controller = new AbortController()
  const timer = setTimeout(() => { parent.kill('SIGKILL'); process.kill(proxyPid, 'SIGKILL'); controller.abort() }, HOOK_SPAWN_TIMEOUT_MS)
  try {
    await waitForReceipt(root, sock, proxyPid, controller.signal)
    expect(existsSync(`${sock}.ready`), 'waiting for proxy listening receipt').toBe(true)
    expect(readFileSync(`${sock}.ready`, 'utf8')).toBe(String(proxyPid))
    expect(existsSync(sock)).toBe(true)
    parent.kill('SIGKILL'); await closed
    expect(controller.signal.aborted, 'waiting for proxy exit after parent SIGKILL').toBe(false)
    expect(existsSync(sock)).toBe(false)
  } finally {
    clearTimeout(timer); parent.kill('SIGKILL')
    try { process.kill(proxyPid, 'SIGKILL') } catch { /* gone */ }
    rmSync(root, { recursive: true, force: true })
  }
}, HOOK_SPAWN_TIMEOUT_MS + 5000)

// The log writer's guarantees are the kernel's: symlink following, renamed parents and the open inode.
const instant = () => new Date('2026-01-15T12:00:00.000Z')

it.skipIf(!constants.O_NOFOLLOW)('accepts a canonical parent reached through a directory alias without following a linked log leaf', () => {
  const root = mkdtempSync(join(tmpdir(), 'wt-egress-alias-'))
  try {
    const actual = join(root, 'actual'); mkdirSync(actual)
    const alias = join(root, 'alias'); symlinkSync(actual, alias, 'dir')
    // The launcher passes the canonical path established during validation, even when the
    // operator supplied an alias such as macOS /var -> /private/var.
    const file = join(realpathSync.native(alias), 'egress.jsonl')
    egressLogWriter(file, { now: instant })({ host: 'alias.example', decision: 'denied' })
    expect(readFileSync(join(actual, 'egress.jsonl'), 'utf8')).toContain('alias.example')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
it.skipIf(!constants.O_NOFOLLOW)('refuses to append when a validated log parent is replaced before open', () => {
  const root = mkdtempSync(join(tmpdir(), 'wt-egress-before-open-'))
  try {
    const parent = join(root, 'validated'); const redirect = join(root, 'redirect')
    mkdirSync(parent); mkdirSync(redirect)
    const file = join(realpathSync.native(parent), 'egress.jsonl') // launch validation
    renameSync(parent, join(root, 'moved'))
    symlinkSync(redirect, parent, 'dir')
    const target = join(redirect, 'egress.jsonl')
    writeFileSync(target, 'fixture untouched\n') // only a disposable fixture can be reached
    egressLogWriter(file, { now: instant })({ host: 'blocked.example', decision: 'denied' })
    expect(readFileSync(target, 'utf8')).toBe('fixture untouched\n')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
it.skipIf(!constants.O_NOFOLLOW)('keeps writing to its original inode after its parent is swapped', () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'wt-egress-parent-')))
  try {
    const original = join(root, 'original'); const replacement = join(root, 'replacement')
    mkdirSync(original); mkdirSync(replacement)
    const file = join(original, 'egress.jsonl')
    const write = egressLogWriter(file, { now: instant })
    write({ host: 'one.example', decision: 'denied' })
    renameSync(original, join(root, 'moved'))
    symlinkSync(replacement, original)
    write({ host: 'two.example', decision: 'denied' })
    expect(readFileSync(join(root, 'moved', 'egress.jsonl'), 'utf8')).toContain('two.example')
    expect(existsSync(join(replacement, 'egress.jsonl'))).toBe(false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
// Runs on every host: the no-follow guarantee holds everywhere (Windows has no O_NOFOLLOW, so the
// writer writes nothing there rather than following the link).
it('never follows a symlink planted at the log path', () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'wt-egress-log-')))
  try {
    const victim = join(root, 'victim'); writeFileSync(victim, 'original\n')
    const link = join(root, 'egress.jsonl'); symlinkSync(victim, link)
    egressLogWriter(link, { now: instant })({ host: 'example.com', port: 443, decision: 'denied', reason: 'x' })
    expect(readFileSync(victim, 'utf8')).toBe('original\n')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it.skipIf(!constants.O_NOFOLLOW)('writes DNS names only and stops at its size cap (skipped where O_NOFOLLOW does not exist, e.g. Windows: the writer writes nothing there)', () => {
  // Canonical, as the launcher passes it: the writer refuses a non-canonical path (macOS temp is /var -> /private/var).
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'wt-egress-log-')))
  try {
    const file = join(root, 'real.jsonl')
    const write = egressLogWriter(file, { limit: 400, now: instant })
    write({ host: '$(touch /tmp/pwned)`id`<x', port: 443, decision: 'denied', reason: 'x' })
    write({ host: 'chatgpt.com', port: 443, decision: 'allowed', reason: 'allowed' })
    for (let i = 0; i < 20; i += 1) write({ host: 'example.com', port: 443, decision: 'denied', reason: 'x' })
    const text = readFileSync(file, 'utf8')
    expect(text).not.toContain("$(")
    expect(text).not.toContain("`")
    expect(text).not.toContain("touch")
    expect(text).toContain('"host":"<non-dns host>"')
    expect(text).toContain('"host":"chatgpt.com"')
    expect(text).toContain('"decision":"log-capped"')
    expect(text.length).toBeLessThan(600)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
