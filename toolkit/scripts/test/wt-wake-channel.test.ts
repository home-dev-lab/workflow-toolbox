import { afterEach, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
// @ts-expect-error In-process ESM linker supplies the process and event boundaries.
import { pluginContext } from '../../test-support/in-process-plugin.mjs'

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, readFileSync: vi.fn(actual.readFileSync), writeFileSync: vi.fn(actual.writeFileSync),
    mkdirSync: vi.fn(actual.mkdirSync), renameSync: vi.fn(actual.renameSync), existsSync: vi.fn(actual.existsSync) }
})

const entry = new URL('../../../plugin/bin/wt-wake-channel.mjs', import.meta.url)
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function server(env: Record<string, string | undefined> = {}, alias = false) {
  const root = fs.mkdtempSync(join(tmpdir(), 'wt-wake-unit-'))
  roots.push(root)
  const spool = join(root, 'inbox')
  if (alias) {
    fs.mkdirSync(join(root, 'canonical'))
    fs.symlinkSync(join(root, 'canonical'), spool, 'dir')
  }
  const stdin = new EventEmitter()
  const watcher = Object.assign(new EventEmitter(), { close: vi.fn() })
  const watch = vi.fn((target: string, options: object, callback: () => void) => {
    void target; void options; void callback
    return watcher
  })
  const interval = vi.fn((callback: () => void, ms: number) => { void callback; void ms })
  const context = pluginContext({ entry: fileURLToPath(entry), realFilesystem: true, fs: { ...fs, watch },
    env: { HOME: root, XDG_STATE_HOME: join(root, 'state'), WT_WAKE_SPOOL: spool, ...env } })
  context.process.stdin = stdin
  context.realm.setInterval = interval
  context.realm.clearInterval = vi.fn()
  context.load(entry.href)
  const send = (value: object) => stdin.emit('data', Buffer.from(`${JSON.stringify(value)}\n`))
  const messages = () => context.output.stdout.trim().split('\n').filter(Boolean).map((line: string) => JSON.parse(line))
  return { root, spool, context, stdin, watcher, watch, interval, send, messages }
}

function initialize(f: ReturnType<typeof server>) {
  f.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
  f.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
}

function deposit(spool: string, name: string, body: string) {
  const staged = join(spool, `.${name}.staged`)
  fs.writeFileSync(staged, body, 'utf8')
  fs.renameSync(staged, join(spool, name))
}

it('answers the complete MCP handshake and requests without an empty-spool notification', () => {
  const f = server()
  initialize(f)
  f.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  f.send({ jsonrpc: '2.0', id: 3, method: 'unknown/request', params: {} })
  f.send({ jsonrpc: '2.0', method: 'unknown/notification', params: {} })
  expect(f.messages()).toEqual([
    { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: { tools: {}, experimental: { 'claude/channel': {} } }, serverInfo: { name: 'wt-wake-channel', version: '0.1.0' } } },
    { jsonrpc: '2.0', id: 2, result: { tools: [] } },
    { jsonrpc: '2.0', id: 3, error: { code: -32601, message: 'Method not found' } },
  ])
  expect(f.context.output.stderr).toBe('')
})

it('does not emit before initialization, then moves and emits a deposited wake exactly once', () => {
  const f = server()
  deposit(f.spool, 'wake.txt', '  inspect the finished run  \n')
  f.interval.mock.calls[0][0]()
  expect(f.messages()).toEqual([])
  initialize(f)
  f.interval.mock.calls[0][0]()
  expect(f.messages().slice(1)).toEqual([{ jsonrpc: '2.0', method: 'notifications/claude/channel', params: { content: '<observer source="wt-wake-channel">inspect the finished run</observer>' } }])
  expect(fs.existsSync(join(f.spool, 'wake.txt'))).toBe(false)
  expect(fs.readFileSync(join(f.spool, 'consumed', 'wake.txt'), 'utf8')).toBe('  inspect the finished run  \n')
  expect(f.context.output.stderr).toBe('')
})

it('consumes empty files and skips malformed entries without blocking later messages', () => {
  const f = server()
  initialize(f)
  fs.mkdirSync(join(f.spool, 'a-malformed.txt'))
  deposit(f.spool, 'b-empty.txt', ' \n\t')
  deposit(f.spool, 'c-valid.txt', 'later wake')
  f.watch.mock.calls[0][2]()
  expect(f.messages().slice(1)).toEqual([{ jsonrpc: '2.0', method: 'notifications/claude/channel', params: { content: '<observer source="wt-wake-channel">later wake</observer>' } }])
  expect(fs.readFileSync(join(f.spool, 'consumed', 'b-empty.txt'), 'utf8')).toBe(' \n\t')
  expect(fs.readFileSync(join(f.spool, 'consumed', 'c-valid.txt'), 'utf8')).toBe('later wake')
  expect(fs.existsSync(join(f.spool, 'a-malformed.txt'))).toBe(true)
  expect(f.context.output.stderr).toBe('')
})

it('canonicalizes the watch target while retaining the configured alias for spool I/O', () => {
  const f = server({ WT_WAKE_POLL_MS: '60_000', WT_WAKE_DEBUG: '1' }, true)
  initialize(f)
  const target = fs.realpathSync.native(f.spool)
  expect(f.watch).toHaveBeenCalledExactlyOnceWith(target, { persistent: false }, expect.any(Function))
  expect(f.spool).not.toBe(target)
  expect(f.context.output.stderr).toBe(`[wt-wake-channel] watching ${target}\n`)
  deposit(f.spool, 'aliased.txt', 'alias wake')
  f.watch.mock.calls[0][2]()
  expect(f.messages().slice(1)).toEqual([{ jsonrpc: '2.0', method: 'notifications/claude/channel', params: { content: '<observer source="wt-wake-channel">alias wake</observer>' } }])
  expect(fs.readFileSync(join(f.spool, 'consumed', 'aliased.txt'), 'utf8')).toBe('alias wake')
})

it('delivers post-initialization through the poll callback when no watch event arrives', () => {
  const f = server({ WT_WAKE_POLL_MS: '100' })
  initialize(f)
  expect(f.messages()).toHaveLength(1)
  expect(f.interval).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 100)
  deposit(f.spool, 'post-init.txt', 'the observer speaks')
  expect(f.messages()).toHaveLength(1)
  f.interval.mock.calls[0][0]()
  expect(f.messages().slice(1)).toEqual([{ jsonrpc: '2.0', method: 'notifications/claude/channel', params: { content: '<observer source="wt-wake-channel">the observer speaks</observer>' } }])
  expect(fs.existsSync(join(f.spool, 'post-init.txt'))).toBe(false)
  expect(f.context.output.stderr).toBe('')
})

it.each([undefined, '', '0', '-1', 'NaN', 'Infinity', '60_000'])(
  'keeps the 60000ms polling fallback for %s (the environment uses ||)', value => {
    const f = server({ WT_WAKE_POLL_MS: value })
    expect(f.interval).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 60_000)
  },
)

it.each([undefined, ''])(
  'uses the private HOME fallback when both spool and XDG state are %s (||)', value => {
    const f = server({ WT_WAKE_SPOOL: value, XDG_STATE_HOME: value })
    expect(fs.existsSync(join(f.root, '.local', 'state', 'wt-wake-channel', 'inbox', 'consumed'))).toBe(true)
  },
)

it('uses an explicit XDG state root when the spool override is empty', () => {
  const f = server({ WT_WAKE_SPOOL: '' })
  expect(fs.existsSync(join(f.root, 'state', 'wt-wake-channel', 'inbox', 'consumed'))).toBe(true)
})

it('keeps partial UTF-8 input until a newline and ignores non-message JSON', () => {
  const f = server()
  const bytes = Buffer.from('{"id":4,"method":"tools/list","label":"é"}\r\n')
  const split = bytes.indexOf(Buffer.from('é')) + 1
  f.stdin.emit('data', bytes.subarray(0, split))
  expect(f.messages()).toEqual([])
  f.stdin.emit('data', bytes.subarray(split))
  for (const value of [null, [], 3, {}, { method: 'tools/list' }, { id: 5 }]) f.send(value as object)
  expect(f.messages()).toEqual([{ jsonrpc: '2.0', id: 4, result: { tools: [] } }])
})

it.each(['end', 'close'])('closes its watcher and poll timer when stdin emits %s', event => {
  const f = server()
  expect(() => f.stdin.emit(event)).not.toThrow()
  expect(f.watcher.close).toHaveBeenCalledExactlyOnceWith()
  expect(f.context.realm.clearInterval).toHaveBeenCalledExactlyOnceWith(undefined)
  expect(f.context.process.exitCode).toBe(0)
})
