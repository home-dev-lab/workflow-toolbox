import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { suiteLockPrivateHost } from './helpers/suite-lock-private-host.js'
vi.mock('node:os', async (original) => ({ ...await original<typeof import('node:os')>(), tmpdir: (await import('../../../test-support/host-volume.mjs')).hostTmpdir, homedir: () => '/fixture/home' }))
vi.mock('node:fs', async (original) => {
  const { lotSevenFiles } = await import('./helpers/lot-seven-files.js')
  return lotSevenFiles(await original<typeof import('node:fs')>(), 1_700_000_000_000)
})
// @ts-expect-error plugin runtime module
import type * as Replacement from '../../../../plugin/bin/lib/host/suite-lock-replace.mjs'
// @ts-expect-error plugin runtime module
import type * as Lock from '../../../../plugin/bin/lib/suite-lock.mjs'

let root: string, queueDir: string, ticketFile: string
let host: ReturnType<typeof suiteLockPrivateHost>
let replaceQueuedCommand: typeof Replacement.replaceQueuedCommand, closeQueuedReplacement: typeof Replacement.closeQueuedReplacement
let acquireSuiteLock: typeof Lock.acquireSuiteLock, releaseSuiteLock: typeof Lock.releaseSuiteLock
const record = { pid: 4242, replaceToken: '11111111-2222-4333-8444-555555555555', argv: ['original'], project: 'alpha', level: 2, size: 'L' }
const failure = (code: string) => Object.assign(new Error(`injected ${code}`), { code })
const denied = (code: string) => () => { throw failure(code) }
const slot = (revision: number) => join(queueDir, `replace-${record.replaceToken}-${revision}.json`)
const state = () => ({ queueDir, record: { ...record } })
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'suite-replace-unit-')); queueDir = join(root, 'queue.d')
  mkdirSync(queueDir); ticketFile = join(queueDir, '0000000000000001.json')
  writeFileSync(ticketFile, JSON.stringify(record))
  host = suiteLockPrivateHost(root)
  Object.assign(host.files, { statSync: fs.statSync, lstatSync: fs.lstatSync, chmodSync: fs.chmodSync })
  ;({ replaceQueuedCommand, closeQueuedReplacement } = host.load('lib/host/suite-lock-replace.mjs'))
  ;({ acquireSuiteLock, releaseSuiteLock } = host.load('lib/suite-lock.mjs'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

it('preserves optional missing-file probes in the private filesystem', () => {
  const missing = join(root, 'not-created')
  expect(host.files.statSync(missing, { throwIfNoEntry: false })).toBeUndefined()
  expect(host.files.lstatSync(missing, { throwIfNoEntry: false })).toBeUndefined()
  expect(() => host.files.statSync(missing)).toThrow(/ENOENT/)
})

it('CLI help documents queued replacement through the public wrapper', async () => {
  const cli = host.load('wt-suite-lock.mjs')
  expect(await (cli.runSuiteLockCli as (argv: string[]) => Promise<number>)(['--help'])).toBe(0)
  expect(host.output.stdout).toContain('--replace <ticket-number>')
})

it('replaces argv atomically while preserving the complete ranked record and queue order', () => {
  const before = readFileSync(ticketFile, 'utf8')
  const second = join(queueDir, '0000000000000002.json')
  writeFileSync(second, JSON.stringify({ ...record, argv: ['B'], replaceToken: '22222222-2222-4333-8444-555555555555' }))
  expect(replaceQueuedCommand(root, 1, ['A', 'exit', '19'])).toEqual({ ticket: 1, revision: 1 })
  expect(readFileSync(ticketFile, 'utf8'), 'replacement must preserve every ranking and ownership field').toBe(before)
  const original = state(); closeQueuedReplacement(original)
  expect(original.record).toEqual({ ...record, argv: ['A', 'exit', '19'] })
  expect(JSON.parse(readFileSync(second, 'utf8')).argv).toEqual(['B'])
  expect(readdirSync(queueDir).filter(name => name.endsWith('.json') && /^\d/.test(name))).toEqual(['0000000000000001.json', '0000000000000002.json'])
})

it('the latest of repeated queued replacements wins without starting either predecessor', () => {
  for (const value of ['first', 'last']) expect(replaceQueuedCommand(root, 1, [value]).ticket).toBe(1)
  expect(readdirSync(root)).toEqual(['queue.d'])
  const original = state(); closeQueuedReplacement(original)
  expect(original.record.argv).toEqual(['last'])
})

it('refuses replacement after the original command starts', () => {
  closeQueuedReplacement(state())
  expect(() => replaceQueuedCommand(root, 1, ['late'])).toThrow(/cannot replace.*(started|not queued)/)
})

it('refuses legacy tickets without replacement support', () => {
  writeFileSync(ticketFile, JSON.stringify({ pid: 4242, argv: ['original'] }))
  expect(() => replaceQueuedCommand(root, 1, ['B'])).toThrow(/cannot replace.*(legacy|support)/)
})

it.each(['1', '../1', '0', 'NaN'])('refuses missing tickets and invalid ticket identifiers precisely: %s', async (number) => {
  rmSync(ticketFile)
  const cli = host.load('wt-suite-lock.mjs')
  expect(await (cli.runSuiteLockCliEntrypoint as (argv: string[]) => Promise<number>)(['run', '--replace', number, '--', 'unused'])).toBe(2)
  expect(host.output.stderr).toMatch(/(--replace requires a positive safe ticket number|cannot replace.*not queued)/)
})

it('rejects scheduling flags instead of silently changing the target class', async () => {
  const cli = host.load('wt-suite-lock.mjs')
  expect(await (cli.runSuiteLockCliEntrypoint as (argv: string[]) => Promise<number>)(['run', '--replace', '1', '--light', '--', 'unused'])).toBe(2)
  expect(host.output.stderr).toMatch(/--replace accepts only a ticket and command/)
})

it.each(['EPERM', 'ENOTSUP', 'EACCES'])('starts and records the original command when closure publication fails with %s', async (code) => {
  rmSync(ticketFile)
  const seam = code === 'EACCES' ? { write: denied(code) } : { link: denied(code) }
  const messages: string[] = []
  const argv = ['original', 'exit', '17']
  const lease = await acquireSuiteLock({ root, env: host.process.env, argv, replaceable: true, replacementSeams: seam, onWait: (line: string) => messages.push(line) })
  expect(lease.replacementArgv, 'closure failure must start the original command').toEqual(argv)
  releaseSuiteLock(lease, { exit: 17 })
  const events = readFileSync(join(root, 'journal.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(events.map(event => event.event)).toEqual(['request', 'grant', 'release'])
  expect(events.at(-1).exit, 'closure failure must preserve the recorded outcome').toBe(17)
  expect(messages).toHaveLength(1)
  expect(messages[0]).toMatch(new RegExp(`replacement.*${code}`, 'i'))
  expect(() => replaceQueuedCommand(root, 1, ['late'])).toThrow(/not queued/)
})

it.each(['EPERM', 'ENOTSUP'])('refuses replacement clearly without a slot when linking fails with %s', (code) => {
  expect(() => replaceQueuedCommand(root, 1, ['B'], { link: denied(code) })).toThrow(new RegExp(`cannot replace.*hard links.*${code}`))
  expect(readdirSync(queueDir).filter(name => name.startsWith('replace-'))).toHaveLength(0)
})

it('cleanup failure after publication warns but succeeds and selects the replacement', () => {
  const warnings: string[] = []
  expect(replaceQueuedCommand(root, 1, ['B'], { remove: denied('EPERM'), warn: (line: string) => warnings.push(line) }).revision).toBe(1)
  expect(warnings).toHaveLength(1); expect(warnings[0]).toMatch(/cleanup.*EPERM/i)
  const original = state(); closeQueuedReplacement(original)
  expect(original.record.argv).toEqual(['B'])
})

it('refuses a ticket that disappears during publication and retains harmless history', () => {
  const link = (temporary: string, destination: string) => { rmSync(ticketFile); linkSync(temporary, destination) }
  expect(() => replaceQueuedCommand(root, 1, ['B'], { link })).toThrow(/not queued.*stale/)
  expect(JSON.parse(readFileSync(slot(1), 'utf8')).argv).toEqual(['B'])
})

it('refuses an initially stale ticket', () => {
  writeFileSync(ticketFile, JSON.stringify({ ...record, pid: 2147483647 }))
  utimesSync(ticketFile, new Date(0), new Date(0))
  expect(() => replaceQueuedCommand(root, 1, ['B'])).toThrow(/not queued.*stale/)
})

it.each([true, false])('re-reads a deterministic EEXIST winner and handles closure=%s', (closed) => {
  const link = vi.fn((temporary: string, destination: string) => {
    if (link.mock.calls.length === 1) {
      writeFileSync(destination, JSON.stringify(closed ? { closed: true } : { argv: ['competitor'] }))
      throw failure('EEXIST')
    }
    linkSync(temporary, destination)
  })
  if (closed) {
    expect(() => replaceQueuedCommand(root, 1, ['B'], { link })).toThrow(/already started/)
    expect(link).toHaveBeenCalledTimes(1)
  } else {
    expect(replaceQueuedCommand(root, 1, ['B'], { link }).revision).toBe(2)
    expect(link).toHaveBeenCalledTimes(2)
    expect(JSON.parse(readFileSync(slot(1), 'utf8')).argv).toEqual(['competitor'])
    const original = state(); closeQueuedReplacement(original)
    expect(original.record.argv).toEqual(['B'])
  }
})

it.each(['../bad', '-'.repeat(36), 'a'.repeat(36)])('refuses malformed tokens including misplaced UUID separators: %s', (token) => {
  writeFileSync(ticketFile, JSON.stringify({ ...record, replaceToken: token }))
  expect(() => replaceQueuedCommand(root, 1, ['B'])).toThrow(/replacement support/)
})
