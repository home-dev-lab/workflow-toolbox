import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { suiteLockPrivateHost } from './helpers/suite-lock-private-host.js'
// @ts-expect-error plugin runtime module
import type * as Lock from '../../../../plugin/bin/lib/suite-lock.mjs'
// @ts-expect-error plugin runtime module
import type * as Broker from '../../../../plugin/bin/lib/host/lane-suite-lock-broker.mjs'

let host: ReturnType<typeof suiteLockPrivateHost>
let releaseSuiteLock: typeof Lock.releaseSuiteLock
let broker: typeof Broker
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'wt-release-host-')); roots.push(root)
  host = suiteLockPrivateHost(root)
  Object.assign(host.files, { statSync: fs.statSync, lstatSync: fs.lstatSync, chmodSync: fs.chmodSync })
  ;({ releaseSuiteLock } = host.load('lib/suite-lock.mjs'))
  broker = host.load('lib/host/lane-suite-lock-broker.mjs')
})

const roots: string[] = []
const denied = () => Object.assign(new Error('release refused: EPERM'), { code: 'EPERM' })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'wt-release-retry-')); roots.push(root)
  const lockDir = join(root, 'lock.d'); mkdirSync(lockDir)
  const holder = { pid: 4242, leaseId: 'release-holder', startedAt: '2027-01-15T08:00:00.000Z' }
  writeFileSync(join(lockDir, 'holder.json'), JSON.stringify(holder))
  return { root, lockDir, holder }
}
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it('normal release retries a full busy rename window and frees the lock', () => {
  const lease = fixture()
  const rename = vi.fn(renameSync)
  for (let i = 0; i < 4; i += 1) rename.mockImplementationOnce(() => { throw denied() })
  const notices: string[] = []
  expect(releaseSuiteLock(lease, {}, { reclaimRename: rename, sectionNow: () => host.clock.monotonic, onWait: (line: string) => notices.push(line) })).toBe(true)
  expect(rename, 'normal release must retry after the busy result').toHaveBeenCalledTimes(5)
  expect(existsSync(lease.lockDir)).toBe(false)
  expect(notices.some((line) => /reclamation busy.*EPERM/.test(line))).toBe(true)
})

it('persistent busy release reaches a bounded deadline, reports failure, and retains the same holder', () => {
  const lease = fixture()
  const before = readFileSync(join(lease.lockDir, 'holder.json'), 'utf8')
  const rename = vi.fn(() => { throw denied() })
  const notices: string[] = []
  let now = 0
  const sectionNow = () => { now += 25; return now }
  expect(releaseSuiteLock(lease, {}, { reclaimRename: rename, sectionNow, releaseMaxMs: 50, onWait: (line: string) => notices.push(line) })).toBe(false)
  expect(rename).toHaveBeenCalledTimes(8)
  expect(notices.some((line) => /release.*deadline.*holder retained/.test(line)), 'release deadline must be reported').toBe(true)
  expect(readFileSync(join(lease.lockDir, 'holder.json'), 'utf8')).toBe(before)
})

function connection() {
  const state = { released: false, releasing: false, lease: fixture(), acquiring: false,
    queue: { releasing: vi.fn(), done: vi.fn() }, controller: new AbortController(),
    broker: { releases: new Set<() => unknown>() }, release: () => {} }
  state.broker.releases.add(state.release)
  return state
}

it('broker retains an unsuccessful release callback and completes only after a successful retry', () => {
  const state = connection()
  const stderr = vi.spyOn(host.process.stderr, 'write').mockReturnValue(true)
  const release = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
  expect(broker.releaseConnection(state, release)).toBe(false)
  expect(state.released, 'busy release is not complete').toBe(false)
  expect(state.broker.releases.has(state.release)).toBe(true)
  expect(state.queue.done).not.toHaveBeenCalled()
  expect(stderr.mock.calls.some(([line]) => /release failed.*retained/.test(String(line)))).toBe(true)
  expect(broker.releaseConnection(state, release)).toBe(true)
  expect(state.released).toBe(true)
  expect(state.broker.releases.has(state.release)).toBe(false)
  expect(state.queue.done).toHaveBeenCalledTimes(1)
})

it('broker keeps a throwing release pending and reports the error', () => {
  const state = connection()
  const stderr = vi.spyOn(host.process.stderr, 'write').mockReturnValue(true)
  expect(broker.releaseConnection(state, () => { throw denied() })).toBe(false)
  expect(state.released).toBe(false)
  expect(state.broker.releases.has(state.release)).toBe(true)
  expect(state.queue.done).not.toHaveBeenCalled()
  expect(stderr.mock.calls.some(([line]) => /release failed.*EPERM/.test(String(line)))).toBe(true)
})
