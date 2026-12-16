import { afterEach, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as path from 'node:path'
import { inProcessCli } from '../../packages/build/test/helpers/in-process-cli.mjs'

const serverUrl = new URL('../../../plugin/bin/wt-wake-channel.mjs', import.meta.url)
const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function privateRoot(): string {
  const root = fs.mkdtempSync(join(tmpdir(), 'wt-wake-channel-'))
  tempDirs.push(root)
  return root
}

function streams(calls: unknown[][]) {
  const stdin = new EventEmitter()
  const stdout = Object.assign(new EventEmitter(), {
    write: (text: string) => { calls.push(['stdout.write', text]); return true },
  })
  const stderr = Object.assign(new EventEmitter(), {
    write: (text: string) => { calls.push(['stderr.write', text]); return true },
  })
  return { stdin, stdout, stderr }
}

function startServer(env: Record<string, string | undefined>, home: string) {
  const calls: unknown[][] = []
  const io = streams(calls)
  const watcher = Object.assign(new EventEmitter(), { close: () => { calls.push(['watch.close']) } })
  const events: { watch?: () => void, poll?: () => void } = {}
  const process = { ...io, env, exit: (status: number) => { calls.push(['exit', status]) } }
  inProcessCli(serverUrl, {
    modules: {
      'node:fs': { ...fs, watch: (target: string, options: object, callback: () => void) => {
        calls.push(['watch', target, options]); events.watch = callback; return watcher
      } },
      'node:os': { homedir: () => { calls.push(['homedir']); return home } },
      'node:path': path,
    },
    globals: { process, setInterval: (callback: () => void, delay: number) => {
      calls.push(['setInterval', delay]); events.poll = callback; return 71
    } },
  })
  const send = (message: unknown) => io.stdin.emit('data', Buffer.from(`${JSON.stringify(message)}\n`))
  const output = (kind: string) => calls.filter(([name]) => name === `${kind}.write`).map(([, text]) => String(text)).join('')
  return { calls, events, io, watcher, send, output }
}

function fixture() {
  const root = privateRoot()
  const spool = join(root, 'inbox')
  return { root, spool, server: startServer({ WT_WAKE_SPOOL: spool, WT_WAKE_POLL_MS: '20' }, root) }
}

function initialize(server: ReturnType<typeof startServer>): void {
  server.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
  server.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
}

function deposit(spool: string, name: string, body: string): void {
  const staged = join(spool, `.${name}.staged`)
  fs.writeFileSync(staged, body, 'utf8')
  fs.renameSync(staged, join(spool, name))
}

function channelMessages(server: ReturnType<typeof startServer>): unknown[] {
  return server.output('stdout').split('\n').filter(Boolean).map((line: string) => JSON.parse(line) as { method?: string })
    .filter((message: { method?: string }) => message.method === 'notifications/claude/channel')
}

it('answers the MCP handshake and requests while an empty spool emits no channel notification', () => {
  const { server } = fixture()
  initialize(server)
  server.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  server.send({ jsonrpc: '2.0', id: 3, method: 'unknown/request', params: {} })
  server.send({ jsonrpc: '2.0', method: 'unknown/notification', params: {} })
  expect(server.output('stdout').split('\n').filter(Boolean).map((line) => JSON.parse(line) as unknown)).toEqual([
    { jsonrpc: '2.0', id: 1, result: {
      protocolVersion: '2025-06-18', capabilities: { tools: {}, experimental: { 'claude/channel': {} } },
      serverInfo: { name: 'wt-wake-channel', version: '0.1.0' },
    } },
    { jsonrpc: '2.0', id: 2, result: { tools: [] } },
    { jsonrpc: '2.0', id: 3, error: { code: -32601, message: 'Method not found' } },
  ])
  expect(channelMessages(server)).toEqual([])
  expect(server.output('stderr')).toBe('')
})

it('does not emit before initialized, then moves and emits one deposited message exactly once', () => {
  const { spool, server } = fixture()
  deposit(spool, 'wake.txt', '  inspect the finished run  \n')
  server.events.watch!()
  server.events.poll!()
  expect(server.output('stdout')).toBe('')
  expect(fs.readFileSync(join(spool, 'wake.txt'), 'utf8')).toBe('  inspect the finished run  \n')
  initialize(server)
  expect(channelMessages(server)).toEqual([
    { jsonrpc: '2.0', method: 'notifications/claude/channel', params: {
      content: '<observer source="wt-wake-channel">inspect the finished run</observer>',
    } },
  ])
  server.events.watch!()
  server.events.poll!()
  expect(channelMessages(server)).toHaveLength(1)
  expect(fs.existsSync(join(spool, 'wake.txt'))).toBe(false)
  expect(fs.readFileSync(join(spool, 'consumed', 'wake.txt'), 'utf8')).toBe('  inspect the finished run  \n')
  expect(server.output('stderr')).toBe('')
})

it('silently consumes empty files and skips malformed entries without blocking later messages', () => {
  const { spool, server } = fixture()
  initialize(server)
  fs.mkdirSync(join(spool, 'a-malformed.txt'))
  deposit(spool, 'b-empty.txt', ' \n\t')
  deposit(spool, 'c-valid.txt', 'later wake')
  deposit(spool, 'ignored.txt.staged', 'not published')
  server.events.watch!()
  expect(channelMessages(server)).toEqual([
    { jsonrpc: '2.0', method: 'notifications/claude/channel', params: {
      content: '<observer source="wt-wake-channel">later wake</observer>',
    } },
  ])
  expect(fs.readFileSync(join(spool, 'consumed', 'b-empty.txt'), 'utf8')).toBe(' \n\t')
  expect(fs.readFileSync(join(spool, 'consumed', 'c-valid.txt'), 'utf8')).toBe('later wake')
  expect(fs.existsSync(join(spool, 'a-malformed.txt'))).toBe(true)
  expect(fs.readFileSync(join(spool, 'ignored.txt.staged'), 'utf8')).toBe('not published')
  expect(server.output('stderr')).toBe('')
})

it('passes the canonical spool to watch while delivering through the configured alias without polling', () => {
  const root = privateRoot()
  const spool = join(root, 'inbox')
  const canonical = join(root, 'canonical-inbox')
  fs.mkdirSync(canonical)
  fs.symlinkSync(canonical, spool, 'dir')
  const server = startServer({ WT_WAKE_SPOOL: spool, WT_WAKE_POLL_MS: '60_000', WT_WAKE_DEBUG: '1' }, root)
  initialize(server)
  expect(server.calls.slice(0, 3)).toEqual([
    ['stderr.write', `[wt-wake-channel] watching ${canonical}\n`],
    ['watch', canonical, { persistent: false }], ['setInterval', 60_000],
  ])
  deposit(spool, 'aliased.txt', 'alias wake')
  server.events.watch!()
  expect(channelMessages(server)).toEqual([
    { jsonrpc: '2.0', method: 'notifications/claude/channel', params: {
      content: '<observer source="wt-wake-channel">alias wake</observer>',
    } },
  ])
  expect(fs.readFileSync(join(spool, 'consumed', 'aliased.txt'), 'utf8')).toBe('alias wake')
  expect(server.output('stderr')).toBe(`[wt-wake-channel] watching ${canonical}\n`)
})

it('delivers post-init through the registered poll even when no watch callback is delivered', () => {
  const root = privateRoot()
  const spool = join(root, 'inbox')
  const server = startServer({ WT_WAKE_SPOOL: spool, WT_WAKE_POLL_MS: '100' }, root)
  initialize(server)
  expect(channelMessages(server)).toEqual([])
  expect(server.calls).toContainEqual(['setInterval', 100])
  deposit(spool, 'post-init.txt', 'the observer speaks')
  expect(channelMessages(server)).toEqual([])
  server.events.poll!()
  expect(channelMessages(server)).toEqual([
    { jsonrpc: '2.0', method: 'notifications/claude/channel', params: {
      content: '<observer source="wt-wake-channel">the observer speaks</observer>',
    } },
  ])
  expect(fs.existsSync(join(spool, 'post-init.txt'))).toBe(false)
  expect(server.output('stderr')).toBe('')
})

it('handles buffered UTF-8 requests synchronously without a process scheduling deadline', () => {
  const { server } = fixture()
  const request = Buffer.from('{"jsonrpc":"2.0","id":"é","method":"tools/list"}\r\n')
  const split = request.indexOf(Buffer.from('é')) + 1
  server.io.stdin.emit('data', request.subarray(0, split))
  expect(server.output('stdout')).toBe('')
  server.io.stdin.emit('data', Buffer.concat([request.subarray(split), Buffer.from('{"id":2,"method":"tools/list"}\n')]))
  expect(server.output('stdout')).toBe('{"jsonrpc":"2.0","id":"é","result":{"tools":[]}}\n{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}\n')
})

it('answers a post-init barrier and drains the wake only when a queued callback is serviced', () => {
  const { spool, server } = fixture()
  initialize(server)
  deposit(spool, 'starved.txt', 'delayed by scheduler starvation')
  expect(channelMessages(server)).toEqual([])
  server.send({ jsonrpc: '2.0', id: 10_000, method: 'tools/list', params: {} })
  expect(server.output('stdout')).toContain('{"jsonrpc":"2.0","id":10000,"result":{"tools":[]}}\n')
  expect(channelMessages(server)).toEqual([])
  server.events.watch!()
  expect(channelMessages(server)).toEqual([
    { jsonrpc: '2.0', method: 'notifications/claude/channel', params: {
      content: '<observer source="wt-wake-channel">delayed by scheduler starvation</observer>',
    } },
  ])
})

it.each([undefined, '', 'configured'])('resolves spool and state overrides with || fallback (%s)', (value) => {
  const root = privateRoot()
  const override = value === 'configured' ? join(root, 'override') : value
  const server = startServer({ WT_WAKE_SPOOL: override, XDG_STATE_HOME: join(root, 'state') }, root)
  const expected = value === 'configured' ? join(root, 'override') : join(root, 'state', 'wt-wake-channel', 'inbox')
  expect(server.calls).toEqual([['watch', expected, { persistent: false }], ['setInterval', 60_000]])
  expect(fs.existsSync(join(expected, 'consumed'))).toBe(true)
})

it.each([undefined, '', 'configured'])('resolves XDG state or homedir with || fallback (%s)', (value) => {
  const root = privateRoot()
  const state = value === 'configured' ? join(root, 'xdg') : value
  const server = startServer({ XDG_STATE_HOME: state }, root)
  const base = value === 'configured' ? join(root, 'xdg') : join(root, '.local', 'state')
  const expected = join(base, 'wt-wake-channel', 'inbox')
  expect(server.calls).toEqual([
    ...(value === 'configured' ? [] : [['homedir']]),
    ['watch', expected, { persistent: false }], ['setInterval', 60_000],
  ])
  expect(fs.existsSync(join(expected, 'consumed'))).toBe(true)
})

it.each([
  [undefined, 60_000], ['', 60_000], ['100', 100], ['0', 60_000], ['-1', 60_000],
  ['Infinity', 60_000], ['invalid', 60_000], ['0.5', 0.5],
])('registers the poll with validated configured interval (%s)', (value, expected) => {
  const root = privateRoot()
  const server = startServer({ WT_WAKE_SPOOL: join(root, 'inbox'), WT_WAKE_POLL_MS: value as string | undefined }, root)
  expect(server.calls).toContainEqual(['setInterval', expected])
})

it.each([undefined, '', '1'])('uses Boolean debug enablement and closes the watcher before exiting (%s)', (value) => {
  const root = privateRoot()
  const spool = join(root, 'inbox')
  const server = startServer({ WT_WAKE_SPOOL: spool, WT_WAKE_DEBUG: value }, root)
  expect(server.output('stderr')).toBe(value ? `[wt-wake-channel] watching ${spool}\n` : '')
  server.io.stdin.emit('end')
  expect(server.calls.slice(-2)).toEqual([['watch.close'], ['exit', 0]])
  server.io.stdin.emit('close')
  expect(server.calls.slice(-2)).toEqual([['watch.close'], ['exit', 0]])
})
