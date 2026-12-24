import { EventEmitter } from 'node:events'
import { constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import * as http from 'node:http'
import * as stream from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { privateModule } from '../../../test-support/private-module.mjs'

vi.mock('node:fs', async () => {
  const native = await vi.importActual<typeof import('node:fs')>('node:fs')
  const { lotFilesystem } = await import('./helpers/lot-filesystem.js')
  return lotFilesystem(native)
})
vi.mock('node:os', () => ({ tmpdir: () => '/fixture/tmp' }))

// The host-side proxy uses event-driven socket doubles and a private log directory.

const LIB = join(fileURLToPath(new URL('../../../..', import.meta.url)), 'plugin/bin/lib/host')
interface Decision { ok: boolean, host: string | null, port: number | null, reason: string }
interface ProxyModule {
  egressDecision: (line: string, allow: Set<string>) => Decision
  isForbiddenDestination: (address: string) => boolean
  createEgressProxy: (options: Record<string, unknown>) => net.Server
  readClientHello: (buffer: Buffer) => { need?: true, ok?: boolean, sni?: string, reason?: string, bytes?: number }
  egressLogWriter: (file: string, options?: Record<string, unknown>) => (record: Record<string, unknown>) => void
  loggableHost: (host: string | null) => string | null
  parentAlive: (pid: number, startTicks: number | null, deps?: Record<string, unknown>) => boolean
  processStartTicks: (pid: number) => number | null
  createEndpointRelay: (options: { host: string, port: number, connections?: Set<net.Socket> }) => net.Server
}
const proxy = (await import(pathToFileURL(join(LIB, 'lane-egress-proxy.mjs')).href)) as ProxyModule
const instant = () => new Date('2026-01-15T12:00:00.000Z')
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

const allow = new Set(['chatgpt.com', 'auth.openai.com'])

// A minimal but well-formed TLS 1.2/1.3 ClientHello, built by hand so each field can be broken.
function extension(type: number, data: Buffer): Buffer {
  const head = Buffer.alloc(4); head.writeUInt16BE(type, 0); head.writeUInt16BE(data.length, 2)
  return Buffer.concat([head, data])
}
function sniExtension(name: string): Buffer {
  const host = Buffer.from(name, 'latin1')
  const entry = Buffer.concat([Buffer.from([0, host.length >> 8, host.length & 0xff]), host])
  const list = Buffer.concat([Buffer.from([entry.length >> 8, entry.length & 0xff]), entry])
  return extension(0x0000, list)
}
function clientHello(extensions: Buffer[]): Buffer {
  const ext = Buffer.concat(extensions)
  const body = Buffer.concat([Buffer.from([3, 3]), Buffer.alloc(32), Buffer.from([0]), Buffer.from([0, 2, 0x13, 0x01]), Buffer.from([1, 0]), Buffer.from([ext.length >> 8, ext.length & 0xff]), ext])
  return Buffer.concat([Buffer.from([1, body.length >> 16, (body.length >> 8) & 0xff, body.length & 0xff]), body])
}
function helloRecords(handshake: Buffer, size = 16_384): Buffer {
  const out: Buffer[] = []
  for (let at = 0; at < handshake.length; at += size) {
    const chunk = handshake.subarray(at, at + size)
    out.push(Buffer.from([0x16, 3, 1, chunk.length >> 8, chunk.length & 0xff]), chunk)
  }
  return Buffer.concat(out)
}

// Round 4, HIGH 1: the SNI inside the tunnel must equal the CONNECT host.
describe('TLS ClientHello reading (pure)', () => {
  it('reads the one SNI of a hello in one record or reassembled across records', () => {
    expect(proxy.readClientHello(helloRecords(clientHello([sniExtension('ChatGPT.com')])))).toMatchObject({ ok: true, sni: 'chatgpt.com' })
    expect(proxy.readClientHello(helloRecords(clientHello([extension(0x000a, Buffer.alloc(8)), sniExtension('chatgpt.com')]), 20))).toMatchObject({ ok: true, sni: 'chatgpt.com' })
  })
  it('asks for more bytes while a record is incomplete', () => {
    expect(proxy.readClientHello(helloRecords(clientHello([sniExtension('chatgpt.com')])).subarray(0, 20))).toEqual({ need: true })
  })
  it('refuses no SNI, two SNIs, ECH, a non-handshake, a malformed hello, and fragmentation past the bound', () => {
    expect(proxy.readClientHello(helloRecords(clientHello([])))).toMatchObject({ ok: false, reason: 'ClientHello carries no SNI' })
    expect(proxy.readClientHello(helloRecords(clientHello([sniExtension('chatgpt.com'), sniExtension('example.com')])))).toMatchObject({ ok: false, reason: 'ClientHello carries more than one SNI' })
    expect(proxy.readClientHello(helloRecords(clientHello([sniExtension('chatgpt.com'), extension(0xfe0d, Buffer.alloc(16))])))).toMatchObject({ ok: false, reason: 'ClientHello uses Encrypted Client Hello' })
    expect(proxy.readClientHello(Buffer.from('GET / HTTP/1.1\r\n\r\n'))).toMatchObject({ ok: false })
    const broken = helloRecords(clientHello([sniExtension('chatgpt.com')])); broken.writeUInt16BE(0xffff, 5 + 4 + 35 + 2 + 4 + 2 + 2)
    expect(proxy.readClientHello(broken)).toMatchObject({ ok: false })
    expect(proxy.readClientHello(helloRecords(clientHello([sniExtension('chatgpt.com')]), 10))).toMatchObject({ ok: false, reason: 'ClientHello fragmented over more than 4 records' })
  })
})

describe('forbidden destinations, every spelling (round 4, LOW 8)', () => {
  it('refuses multicast, reserved, broadcast, benchmark, and IPv6 forms that embed or translate IPv4', () => {
    for (const address of ['224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255', '198.18.0.1', '198.19.255.255', '::ffff:7f00:1', '::ffff:0a00:0001', '::127.0.0.1', '64:ff9b::0808:0808', '64:ff9b::8.8.8.8', '2002:c000:0204::1', 'fec0::1', 'ff02::1', 'ff00::']) {
      expect(proxy.isForbiddenDestination(address), address).toBe(true)
    }
    for (const address of ['8.8.8.8', '198.20.0.1', '223.255.255.255', '::ffff:8.8.8.8', '::ffff:0808:0808', '2606:4700::6810:84e5']) expect(proxy.isForbiddenDestination(address), address).toBe(false)
  })
})

describe('egress decision (pure)', () => {
  it('allows only CONNECT to port 443 of an allow-listed host, case- and trailing-dot-insensitive', () => {
    expect(proxy.egressDecision('CONNECT chatgpt.com:443 HTTP/1.1', allow)).toMatchObject({ ok: true, host: 'chatgpt.com', port: 443 })
    expect(proxy.egressDecision('CONNECT ChatGPT.com.:443 HTTP/1.1', allow)).toMatchObject({ ok: true, host: 'chatgpt.com' })
    expect(proxy.egressDecision('CONNECT example.com:443 HTTP/1.1', allow)).toMatchObject({ ok: false, reason: 'host is not in the lane egress allow-list' })
    expect(proxy.egressDecision('CONNECT chatgpt.com:80 HTTP/1.1', allow)).toMatchObject({ ok: false, reason: 'only port 443 is allowed' })
    expect(proxy.egressDecision('GET http://chatgpt.com/ HTTP/1.1', allow)).toMatchObject({ ok: false, reason: 'only HTTPS CONNECT is proxied' })
    expect(proxy.egressDecision('CONNECT 1.1.1.1:443 HTTP/1.1', allow)).toMatchObject({ ok: false })
    expect(proxy.egressDecision('CONNECT chatgpt.com.evil.test:443 HTTP/1.1', allow)).toMatchObject({ ok: false })
    expect(proxy.egressDecision(`CONNECT ${['evil.test', 'chatgpt.com'].join('@')}:443 HTTP/1.1`, allow)).toMatchObject({ ok: false })
  })

  it('refuses loopback, private, link-local, CGNAT and unspecified destinations, and allows a public one', () => {
    for (const address of ['127.0.0.1', '127.1.2.3', '10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', 'not-an-ip']) {
      expect(proxy.isForbiddenDestination(address), address).toBe(true)
    }
    for (const address of ['104.18.32.47', '172.32.0.1', '2606:4700::6810:84e5']) expect(proxy.isForbiddenDestination(address), address).toBe(false)
  })
})

function socketDouble() {
  const socket = Object.assign(new EventEmitter(), {
    end: vi.fn(), destroy: vi.fn(), write: vi.fn(() => true), pause: vi.fn(), resume: vi.fn(),
    pipe: vi.fn<(target: unknown) => unknown>(),
  })
  socket.pipe.mockImplementation(target => target)
  return socket
}

function registerEgressTunnelCase() {
  it('tunnels an allowed host to the resolved public address and refuses the rest, logging hosts only', () => {
    const upstream = socketDouble()
    const log: Array<Record<string, unknown>> = []
    const connected: Array<{ host: string, port: number }> = []
    let connectedCallback!: () => void
    const options = {
      allow,
      log: (record: Record<string, unknown>) => log.push(record),
      resolve: (_host: string, _opts: unknown, cb: (e: Error | null, a?: string) => void) => cb(null, '104.18.32.47'),
      // The connector records the exact destination and defers the connection event.
      connect: (target: { host: string, port: number }, onConnect: () => void) => { connected.push(target); connectedCallback = onConnect; return upstream },
    }
    withProxyClient(options, client => {
      client.emit('data', Buffer.from('CONNECT chatgpt.com:443 HTTP/1.1\r\nHost: chatgpt.com\r\n\r\n'))
      connectedCallback()
      expect(client.write).toHaveBeenCalledExactlyOnceWith('HTTP/1.1 200 Connection Established\r\n\r\n')
      client.emit('data', helloRecords(clientHello([sniExtension('chatgpt.com')])))
      expect(upstream.write).toHaveBeenCalledExactlyOnceWith(helloRecords(clientHello([sniExtension('chatgpt.com')])))
      expect(client.pipe).toHaveBeenCalledExactlyOnceWith(upstream)
      expect(upstream.pipe).toHaveBeenCalledExactlyOnceWith(client)
    })
    expect(connected).toEqual([{ host: '104.18.32.47', port: 443 }])

    withProxyClient(options, client => {
      client.emit('data', Buffer.from('CONNECT example.com:443 HTTP/1.1\r\nProxy-Authorization: secret\r\n\r\n'))
      expect(client.end).toHaveBeenCalledExactlyOnceWith('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
    })
    expect(connected).toHaveLength(1)
    expect(log).toEqual([
      { host: 'chatgpt.com', port: 443, decision: 'allowed', reason: 'allowed' },
      { host: 'example.com', port: 443, decision: 'denied', reason: 'host is not in the lane egress allow-list' },
    ])
    expect(JSON.stringify(log)).not.toContain('secret')
  })

}

it('refuses a mismatched SNI before forwarding any TLS bytes', () => {
  const upstream = socketDouble(), log: Record<string, unknown>[] = []
  let connected!: () => void
  withProxyClient({ allow, log: (record: Record<string, unknown>) => log.push(record),
    resolve: (_host: string, _options: unknown, cb: (error: null, address: string) => void) => cb(null, '104.18.32.47'),
    connect: (target: unknown, callback: () => void) => {
      expect(target).toEqual({ host: '104.18.32.47', port: 443 }); connected = callback; return upstream
    },
  }, client => {
    client.emit('data', Buffer.from('CONNECT chatgpt.com:443 HTTP/1.1\r\n\r\n')); connected()
    client.emit('data', helloRecords(clientHello([sniExtension('attacker.workers.dev')])))
    expect(upstream.write).not.toHaveBeenCalled()
    expect(client.destroy).toHaveBeenCalledOnce()
    expect(log).toEqual([{ host: 'chatgpt.com', port: 443, decision: 'denied', reason: 'TLS SNI attacker.workers.dev does not match the CONNECT host' }])
  })
})
function registerEgressHalfCloseCases() {
  // Found by the real-bwrap lock: socat half-closes after its stdin ends, and a socket that is not
  // half-open is closed before an ASYNCHRONOUS answer (DNS) can be written back.
  it('still answers a client that half-closes right after its request, once the resolver has answered', () => {
    let answer!: () => void
    withProxyClient({ allow, resolve: (_h: string, _o: unknown, cb: (e: Error | null, a?: string) => void) => { answer = () => cb(Object.assign(new Error('nx'), { code: 'ENOTFOUND' })) } }, client => {
      client.emit('data', Buffer.from('CONNECT chatgpt.com:443 HTTP/1.1\r\n\r\n'))
      client.emit('end')
      expect(client.end).not.toHaveBeenCalled()
      answer()
      expect(client.end).toHaveBeenCalledExactlyOnceWith('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
    })
  })

  it('closes a client that ends before a complete request header (half-open never leaks a socket)', () => {
    const log: Array<Record<string, unknown>> = []
    withProxyClient({ allow, log: (r: Record<string, unknown>) => log.push(r) }, (client) => {
      client.emit('data', Buffer.from('CONNECT chatgpt.com:443'))
      expect(client.end).not.toHaveBeenCalled()
      client.emit('end')
      expect(client.end).toHaveBeenCalledExactlyOnceWith('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
    })
    expect(log).toEqual([{ host: null, port: null, decision: 'denied', reason: 'request ended before its header' }])
  })

}
function registerEgressLoopbackCase() {
  it('refuses an allowed name that resolves to a loopback address (a host service is never reachable through it)', () => {
    const log: Array<Record<string, unknown>> = []
    const connect = vi.fn(() => { throw new Error('forbidden address reached connector') })
    const resolve = vi.fn((host: string, options: unknown, cb: (e: Error | null, a?: string) => void) => {
      expect(host).toBe('chatgpt.com')
      expect(options).toEqual({ all: false })
      cb(null, '127.0.0.1')
    })
    withProxyClient({ allow, log: (r: Record<string, unknown>) => log.push(r), resolve, connect }, (client) => {
      client.emit('data', Buffer.from('CONNECT chatgpt.com:443 HTTP/1.1\r\n\r\n'))
      expect(client.end).toHaveBeenCalledExactlyOnceWith('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
      expect(resolve).toHaveBeenCalledOnce()
      expect(connect).not.toHaveBeenCalled()
    })
    expect(log).toEqual([{ host: 'chatgpt.com', port: 443, decision: 'denied', reason: 'resolves to a forbidden address 127.0.0.1' }])
  })
}

function withProxyClient(options: Record<string, unknown>, inspect: (client: ReturnType<typeof socketDouble>) => void) {
  const client = socketDouble()
  const server = {} as net.Server
  const create = vi.spyOn(net, 'createServer').mockImplementation((settings, listener) => {
    expect(settings).toEqual({ allowHalfOpen: true })
    listener!(client as unknown as net.Socket)
    return server
  })
  vi.useFakeTimers()
  try {
    expect(proxy.createEgressProxy(options)).toBe(server)
    inspect(client)
    client.emit('close')
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers(); create.mockRestore() }
}
describe('egress proxy server (socket doubles)', () => {
  registerEgressTunnelCase()
  registerEgressHalfCloseCases()
  registerEgressLoopbackCase()
})

  it.skipIf(!constants.O_NOFOLLOW)('accepts a canonical parent reached through a directory alias without following a linked log leaf', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-egress-alias-'))
    try {
      const actual = join(root, 'actual'); mkdirSync(actual)
      const alias = join(root, 'alias'); symlinkSync(actual, alias, 'dir')
      // The launcher passes the canonical path established during validation, even when the
      // operator supplied an alias such as macOS /var -> /private/var.
      const file = join(realpathSync.native(alias), 'egress.jsonl')
      proxy.egressLogWriter(file, { now: instant })({ host: 'alias.example', decision: 'denied' })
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
      proxy.egressLogWriter(file, { now: instant })({ host: 'blocked.example', decision: 'denied' })
      expect(readFileSync(target, 'utf8')).toBe('fixture untouched\n')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  it.skipIf(!constants.O_NOFOLLOW)('keeps writing to its original inode after its parent is swapped', () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'wt-egress-parent-')))
    try {
      const original = join(root, 'original'); const replacement = join(root, 'replacement')
      mkdirSync(original); mkdirSync(replacement)
      const file = join(original, 'egress.jsonl')
      const write = proxy.egressLogWriter(file, { now: instant })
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
      proxy.egressLogWriter(link, { now: instant })({ host: 'example.com', port: 443, decision: 'denied', reason: 'x' })
      expect(readFileSync(victim, 'utf8')).toBe('original\n')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('reduces any non-DNS host to a placeholder (pure, every host)', () => {
    expect(proxy.loggableHost('chatgpt.com')).toBe('chatgpt.com')
    expect(proxy.loggableHost('$(touch /tmp/pwned)`id`<x')).toBe('<non-dns host>')
    expect(proxy.loggableHost(null)).toBe(null)
  })

  it.skipIf(!constants.O_NOFOLLOW)('writes DNS names only and stops at its size cap (skipped where O_NOFOLLOW does not exist, e.g. Windows: the writer writes nothing there)', () => {
    // Canonical, as the launcher passes it: the writer refuses a non-canonical path (macOS temp is /var -> /private/var).
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'wt-egress-log-')))
    try {
      const file = join(root, 'real.jsonl')
      const write = proxy.egressLogWriter(file, { limit: 400, now: instant })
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
function registerProxyParentIdentityCases() {
  it('treats a reused parent pid (different start time) as dead', () => {
    expect(proxy.parentAlive(123, 500, { kill: () => true, readStart: () => 500, readState: () => 'S' })).toBe(true)
    expect(proxy.parentAlive(123, 500, { kill: () => true, readStart: () => 501, readState: () => 'S' })).toBe(false)
    expect(proxy.parentAlive(123, 500, { kill: () => { throw new Error('ESRCH') }, readStart: () => 500, readState: () => 'S' })).toBe(false)
  })

  // Card 1872293505129252765: a SIGKILLed launcher that its own parent has not reaped yet is a
  // zombie; kill(pid, 0) still succeeds on it, so the watchdog must read the process state too.
  it('treats a zombie parent (state Z) as dead, and an unreadable state as today', () => {
    expect(proxy.parentAlive(123, 500, { kill: () => true, readStart: () => 500, readState: () => 'Z' })).toBe(false)
    expect(proxy.parentAlive(123, 500, { kill: () => true, readStart: () => 500, readState: () => 'S' })).toBe(true)
    expect(proxy.parentAlive(123, 500, { kill: () => true, readStart: () => 500, readState: () => null })).toBe(true)
  })

}
function registerProxyRefusalCases(PROXY: string) {
  it('exits non-zero and says so when it cannot listen', () => {
    const r = runEntry(PROXY, ['--socket', '/nonexistent-dir-for-egress/p.sock', '--allow', 'chatgpt.com'])
    expect(r.status).toBe(3)
    expect(r.stderr).toContain('lane egress proxy stopped: cannot listen on its socket')
  })

  it('times out a client that never sends its request header', () => {
    const log: Array<Record<string, unknown>> = []
    const client = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() })
    const server = {} as net.Server
    const create = vi.spyOn(net, 'createServer').mockImplementation((options, listener) => {
      expect(options).toEqual({ allowHalfOpen: true })
      listener!(client as unknown as net.Socket)
      return server
    })
    vi.useFakeTimers()
    try {
      expect(proxy.createEgressProxy({ allow, log: (r: Record<string, unknown>) => log.push(r) })).toBe(server)
      client.emit('data', Buffer.from('CONNECT chat'))
      vi.advanceTimersByTime(9_999)
      expect(client.end).not.toHaveBeenCalled()
      expect(log).toEqual([])
      vi.advanceTimersByTime(1)
      expect(client.end).toHaveBeenCalledExactlyOnceWith('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
      expect(log).toEqual([{ host: null, port: null, decision: 'denied', reason: 'request header timed out' }])
      client.emit('close')
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers(); create.mockRestore() }
  }, 20_000)

}
function registerProxyUpstreamFailureCase() {
  it('never writes an HTTP answer into the TLS stream when the upstream fails after 200', () => {
    const upstream = socketDouble()
    let connected!: () => void
    withProxyClient({ allow, resolve: (_h: string, _o: unknown, cb: (e: Error | null, a?: string) => void) => cb(null, '104.18.32.47'), connect: (_t: unknown, on: () => void) => { connected = on; return upstream } }, client => {
      client.emit('data', Buffer.from('CONNECT chatgpt.com:443 HTTP/1.1\r\n\r\n'))
      connected()
      upstream.emit('error', new Error('reset'))
      expect(client.write).toHaveBeenCalledExactlyOnceWith('HTTP/1.1 200 Connection Established\r\n\r\n')
      expect(client.end).not.toHaveBeenCalled()
      expect(client.destroy).toHaveBeenCalledOnce()
      expect(upstream.destroy).toHaveBeenCalledOnce()
    })
  })

}
describe('proxy lifecycle', () => {
  const PROXY = join(LIB, 'lane-egress-proxy.mjs')
  registerProxyParentIdentityCases()
  registerProxyRefusalCases(PROXY)
  registerProxyUpstreamFailureCase()
})

describe('endpoint relay mode (socket doubles)', () => {
  registerRelayHalfCloseCases()
  registerRelayRefusalCases()
})

function relayFixture() {
  const client = socketDouble(), upstream = socketDouble()
  const connections = new Set<net.Socket>()
  const connect = vi.fn(() => upstream)
  const create = vi.spyOn(net, 'createServer').mockImplementation((options, listener) => {
    expect(options).toEqual({ allowHalfOpen: true })
    listener!(client as unknown as net.Socket)
    return {} as net.Server
  })
  proxy.createEndpointRelay({ host: '127.0.0.1', port: 1234, connections, connect } as never)
  expect(connect).toHaveBeenCalledExactlyOnceWith({ host: '127.0.0.1', port: 1234, allowHalfOpen: true })
  create.mockRestore()
  return { client, upstream, connections }
}

function registerRelayHalfCloseCases() {
  it('keeps the reply path open after the client half-closes (the upstream answers after end)', () => {
    const { client, upstream } = relayFixture()
    client.emit('data', Buffer.from('ping'))
    expect(upstream.write).toHaveBeenCalledWith(Buffer.from('ping'), expect.any(Function))
    client.emit('end')
    expect(upstream.end).toHaveBeenCalledOnce()
    expect(client.destroy).not.toHaveBeenCalled()
    expect(upstream.pipe).toHaveBeenCalledExactlyOnceWith(client)
  })

  it('tracks every live relayed connection, so destroying them closes a held client', () => {
    const { client, upstream, connections } = relayFixture()
    expect(connections.size).toBe(2)
    for (const socket of connections) socket.destroy()
    expect(client.destroy).toHaveBeenCalledOnce()
    expect(upstream.destroy).toHaveBeenCalledOnce()
  })

}
function registerRelayRefusalCases() {
  it('closes the client, and forgets both sockets, when the upstream refuses the connection', () => {
    const { client, upstream, connections } = relayFixture()
    upstream.emit('error', new Error('ECONNREFUSED'))
    expect(client.destroy).toHaveBeenCalledOnce()
    expect(upstream.destroy).toHaveBeenCalledOnce()
    client.emit('close'); upstream.emit('close')
    expect(connections.size).toBe(0)
  })

  it('refuses --relay together with --allow, and a relay target without a port', () => {
    const PROXY = join(LIB, 'lane-egress-proxy.mjs')
    const both = runEntry(PROXY, ['--socket', '/nonexistent-dir-for-egress/r.sock', '--relay', '127.0.0.1:1', '--allow', 'chatgpt.com'])
    expect(both.status).toBe(3)
    expect(both.stderr).toContain('--relay and --allow are mutually exclusive')
    const bad = runEntry(PROXY, ['--socket', '/nonexistent-dir-for-egress/r.sock', '--relay', '127.0.0.1'])
    expect(bad.status).toBe(3)
    expect(bad.stderr).toContain('--relay needs <host>:<port>')
  })
}

function runEntry(file: string, args: string[]) {
  let stderr = ''
  const server = new EventEmitter() as EventEmitter & { listen: () => void }
  server.listen = () => { server.emit('error', Object.assign(new Error('missing parent'), { code: 'ENOENT' })) }
  const processDouble = { argv: ['/fixture/node', file, ...args], env: {}, on: vi.fn(),
    stderr: { write: (text: string) => { stderr += text } }, exit: (status: number) => { throw Object.assign(new Error('exit'), { status }) } }
  try {
    privateModule(pathToFileURL(file), '/fixture', processDouble, undefined, { 'node:dns': {}, 'node:http': http, 'node:stream': stream, 'node:net': { createServer: () => server } })
  } catch (error) {
    if (!(error instanceof Error) || !('status' in error)) throw error
    return { status: error.status, stderr }
  }
  throw new Error('entry did not exit')
}
