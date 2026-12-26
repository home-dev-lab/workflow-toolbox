import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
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
import type * as Lock from '../../../../plugin/bin/lib/suite-lock.mjs'

const roots: string[] = []
const scratch = () => { const root = mkdtempSync(join(tmpdir(), 'wt-terminal-')); roots.push(root); return root }
const events = (root: string): Record<string, unknown>[] => ['journal.1.jsonl', 'journal.jsonl'].flatMap((name) => existsSync(join(root, name))
  ? readFileSync(join(root, name), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [])
const ends = (root: string, id: string) => events(root).filter((event) => event.leaseId === id && ['abort', 'release', 'timeout'].includes(String(event.event)))
const ticketFile = (root: string, n: number) => join(root, 'queue.d', `${String(n).padStart(16, '0')}.json`)
const runtime = (name: string) => host.load(`lib/${name}.mjs`)
let host: ReturnType<typeof suiteLockPrivateHost>
let process: ReturnType<typeof suiteLockPrivateHost>['process']
let Date: typeof globalThis.Date
let acquireSuiteLock: typeof Lock.acquireSuiteLock, operatorReleaseSuiteLock: typeof Lock.operatorReleaseSuiteLock
let readSuiteLock: typeof Lock.readSuiteLock, releaseSuiteLock: typeof Lock.releaseSuiteLock
beforeEach(() => {
  host = suiteLockPrivateHost(scratch()); process = host.process; Date = host.globals.Date as typeof globalThis.Date
  Object.assign(host.files, { statSync: fs.statSync, lstatSync: fs.lstatSync, chmodSync: fs.chmodSync })
  const schedule = host.globals.setTimeout
  host.globals.setTimeout = (callback, ms) => ms > 1000 ? { cancelled: false, unref() {} } : schedule(callback, ms)
  ;({ acquireSuiteLock, operatorReleaseSuiteLock, readSuiteLock, releaseSuiteLock } = host.load('lib/suite-lock.mjs'))
})
function requestAt(root: string, index: number) {
  const request = events(root).filter((event) => event.event === 'request').at(index)
  if (!request) throw new Error(`missing request ${index}`)
  return request
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

for (const park of [false, true]) {
  for (const [signal, exit] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]] as const) {
    it(`records ${signal} while waiting (${park ? 'park' : 'direct'})`, async () => {
      const root = scratch()
      const holder = await acquireSuiteLock({ root })
      const directory = scratch()
      writeFileSync(join(directory, 'key'), 'k'.repeat(32))
      const flags = park ? ['--park-dir', directory, '--park-s', '60', '--park-owner-pid', String(process.pid)] : []
      process.env.WT_SUITE_LOCK_DIR = root
      const write = process.stderr.write
      process.stderr.write = (text) => {
        const result = write(text)
        if (String(text).includes('waiting for suite lock:')) process.emit(signal)
        return result
      }
      const cli = host.load('wt-suite-lock.mjs')
      const status = await cli.runSuiteLockCliEntrypoint(['run', ...flags, '--', '/node', '-e', 'process.exit(0)'])
      const request = requestAt(root, 1)
      expect(status).toBe(exit)
      expect(ends(root, String(request.leaseId))).toEqual([expect.objectContaining({ event: 'abort', cause: 'signal', signal })])
      // Closed replacement revisions are separate from the waiter's numbered ticket.
      expect(readdirSync(join(root, 'queue.d')).filter((name) => /^\d+\.json$/.test(name))).toEqual([])
      releaseSuiteLock(holder)
    })
  }
}

it('stores the canonical base in the published holder', async () => {
  const root = scratch()
  const lease = await acquireSuiteLock({ root, route: 'broker', argv: ['pnpm', 'lint'] })
  const holder = JSON.parse(readFileSync(join(root, 'lock.d/holder.json'), 'utf8'))
  expect(holder.journal).toEqual(lease.journal.base)
  releaseSuiteLock(lease)
})

it('records an admission failure after request as an error abort', async () => {
  const root = scratch()
  const error = Object.assign(new Error('injected admission failure'), { code: 'EINJECTED' })
  await expect(acquireSuiteLock({ root, beforeAcquire() { throw error } })).rejects.toBe(error)
  expect(ends(root, String(requestAt(root, 0).leaseId))).toEqual([expect.objectContaining({ event: 'abort', cause: 'error', code: 'EINJECTED' })])
})

it('records one force-release and does not duplicate the client release', async () => {
  const root = scratch()
  const lease = await acquireSuiteLock({ root })
  expect(operatorReleaseSuiteLock({ root, force: true }).released).toBe(true)
  operatorReleaseSuiteLock({ root, force: true })
  releaseSuiteLock(lease)
  expect(ends(root, lease.holder.leaseId)).toEqual([expect.objectContaining({ event: 'release', cause: 'force-release', exit: null, served: false })])
})

for (const force of [false, true]) {
  it(`samples one elapsed duration for the journal and size history on ${force ? 'force release' : 'waiter reclaim'}`, async () => {
    const root = scratch()
    const env = { WT_SUITE_LOCK_STATIC_LANE: '0' }
    const lease = await acquireSuiteLock({ root, env, size: 'S', project: 'elapsed-sample' })
    writeFileSync(join(lease.lockDir, 'holder.json'), JSON.stringify({ ...lease.holder, pid: 2147483647, bootId: 'duration-test', startedUptimeMs: 1000.125 }))
    let reads = 0
    const options = { root, env, bootClock: () => ({ bootId: 'duration-test', uptimeMs: 602234.6923828125 + reads++ * 2 }) }
    if (force) expect(operatorReleaseSuiteLock({ ...options, force }).released).toBe(true)
    else releaseSuiteLock(await acquireSuiteLock(options))
    releaseSuiteLock(lease)
    const history = readdirSync(join(root, 'size-history')).map((name) => JSON.parse(readFileSync(join(root, 'size-history', name), 'utf8')))
    const terminal = ends(root, lease.holder.leaseId)
    expect(terminal).toHaveLength(1)
    expect(history).toHaveLength(1)
    expect(history[0].heldMs).toBe(601234.5673828125)
    expect(Number(terminal[0]?.heldS) * 1000).toBe(history[0].heldMs)
    expect(reads).toBe(1)
  })

  it(`records precise boot-clock duration and unknown result on ${force ? 'force release' : 'waiter reclaim'}`, async () => {
    const root = scratch()
    const lease = await acquireSuiteLock({ root })
    writeFileSync(join(lease.lockDir, 'holder.json'), JSON.stringify({ ...lease.holder, pid: 2147483647, bootId: 'duration-test', startedUptimeMs: 1000.125 }))
    const options = { root, bootClock: () => ({ bootId: 'duration-test', uptimeMs: 2234.6923828125 }) }
    if (force) expect(operatorReleaseSuiteLock({ ...options, force }).released).toBe(true)
    else releaseSuiteLock(await acquireSuiteLock(options))
    releaseSuiteLock(lease)
    expect(ends(root, lease.holder.leaseId)).toEqual([expect.objectContaining({ event: 'release', cause: force ? 'force-release' : 'reclaimed', heldS: 1.2345673828125, result: 'unknown', exit: null, served: false })])
  })

  it(`uses full-precision wall-clock fallback on ${force ? 'force release' : 'waiter reclaim'}`, async () => {
    const root = scratch()
    const lease = await acquireSuiteLock({ root })
    const startedAt = '2026-01-01T00:00:00.000Z'
    writeFileSync(join(lease.lockDir, 'holder.json'), JSON.stringify({ ...lease.holder, pid: 2147483647, startedAt, bootId: 'previous-boot' }))
    const options = { root, bootClock: () => ({ bootId: 'current-boot', uptimeMs: 1 }), now: () => Date.parse(startedAt) + 1234.5 }
    if (force) expect(operatorReleaseSuiteLock({ ...options, force }).released).toBe(true)
    else releaseSuiteLock(await acquireSuiteLock(options))
    releaseSuiteLock(lease)
    expect(ends(root, lease.holder.leaseId)).toEqual([expect.objectContaining({ heldS: 1.2345, result: 'unknown' })])
  })

  it.each([
    ['missing', undefined, 0], ['invalid', 'invalid', 0], ['negative', '2026-01-01T00:00:00.000Z', 0],
    ['nonfinite', '2026-01-01T00:00:00.000Z', Infinity], ['throwing', undefined, 0],
  ] as const)(`keeps the ${force ? 'force release' : 'reclaim'} line when elapsed is %s`, async (kind, startedAt, now) => {
    const root = scratch()
    const lease = await acquireSuiteLock({ root })
    const { journalReclaimedHolder } = await runtime('host/suite-lock-recovery')
    const holder = { ...lease.holder, pid: 2147483647, bootId: null, startedUptimeMs: null, startedAt }
    const options = { force, bootClock() { if (kind === 'throwing') throw new Error('injected clock failure'); return { bootId: null, uptimeMs: NaN } }, now: () => now }
    journalReclaimedHolder(holder, options)
    expect(ends(root, lease.holder.leaseId)).toEqual([expect.objectContaining({ event: 'release', cause: force ? 'force-release' : 'reclaimed', heldS: null, result: 'unknown' })])
  })
}

it('force release preserves a newer holder swapped at the removal boundary', async () => {
  const root = scratch()
  const lease = await acquireSuiteLock({ root })
  operatorReleaseSuiteLock({ root, force: true, beforeReclaimRemoval() {
    writeFileSync(join(root, 'lock.d/holder.json'), JSON.stringify({ ...lease.holder, leaseId: 'newer' }))
  } })
  expect(JSON.parse(readFileSync(join(root, 'lock.d/holder.json'), 'utf8')).leaseId).toBe('newer')
  expect(ends(root, lease.holder.leaseId)).toEqual([])
})

for (const staticRun of [false, true]) {
  it(`reclaims a dead ${staticRun ? 'static' : 'exclusive'} holder into exactly one release`, async () => {
    const root = scratch()
    const options = { root, static: staticRun, env: { WT_SUITE_LOCK_STATIC_LANE: '1' } }
    const lease = await acquireSuiteLock(options)
    writeFileSync(join(lease.lockDir, 'holder.json'), JSON.stringify({ ...lease.holder, pid: 2147483647 }))
    const next = await acquireSuiteLock(options)
    releaseSuiteLock(next)
    releaseSuiteLock(lease)
    expect(ends(root, lease.holder.leaseId)).toEqual([expect.objectContaining({ event: 'release', cause: 'reclaimed', proof: 'pid-gone', exit: null, served: false, kind: staticRun ? 'static' : 'exclusive' })])
  })
}

it('reaps a killed waiter with the stored canonical base', async () => {
  const root = scratch()
  const holder = await acquireSuiteLock({ root })
  const request = seedWaiter(root, holder, false)
  host.starts.delete(4343)
  releaseSuiteLock(holder)
  const next = await acquireSuiteLock({ root })
  releaseSuiteLock(next)
  expect(ends(root, String(request.leaseId))).toEqual([expect.objectContaining({ event: 'abort', cause: 'client-gone', reapedBy: process.pid, argv: request.argv })])
  const { readSuiteLockJournal } = await runtime('suite-lock-journal')
  expect(readSuiteLockJournal(root).censored).toBe(0)
})

it('keeps the first abort cause when the static deadline expires later', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  Object.assign(host.globals, { setTimeout, clearTimeout, performance })
  const { staticWaitDeadline } = await runtime('suite-lock-static-deadline')
  const controller = new AbortController()
  const reason = Object.assign(new Error('signal'), { code: 'ABORT_ERR', signal: 'SIGTERM' })
  const deadline = staticWaitDeadline({ staticDomain: true, waitS: 0.01, signal: controller.signal })
  try {
    controller.abort(reason)
    vi.advanceTimersByTime(9)
    expect(deadline.options.signal.reason).toBe(reason)
    vi.advanceTimersByTime(1)
    expect(deadline.options.signal.reason).toBe(reason)
    vi.advanceTimersByTime(20)
    expect(deadline.options.signal.reason).toBe(reason)
    expect(deadline.failure(reason)).toBe(reason)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    deadline.close()
    vi.useRealTimers()
  }
})

it('does not abort a published lease from its leftover ticket', async () => {
  const root = scratch()
  const lease = await acquireSuiteLock({ root })
  const dead = { ...lease.holder, pid: 2147483647 }
  writeFileSync(join(root, 'lock.d/holder.json'), JSON.stringify(dead))
  writeFileSync(ticketFile(root, 1), JSON.stringify(dead))
  const next = await acquireSuiteLock({ root })
  releaseSuiteLock(next)
  expect(ends(root, lease.holder.leaseId)).toEqual([expect.objectContaining({ event: 'release', cause: 'reclaimed' })])
})

it('regression: legacy dead tickets without a journal base leave no invented ending', async () => {
  const root = scratch()
  const first = await acquireSuiteLock({ root })
  releaseSuiteLock(first)
  mkdirSync(join(root, 'queue.d'), { recursive: true })
  writeFileSync(ticketFile(root, 1), JSON.stringify({ ...first.holder, journal: undefined, pid: 2147483647, leaseId: 'legacy' }))
  const lease = await acquireSuiteLock({ root, waitS: 1, staleS: 1 })
  releaseSuiteLock(lease)
  expect(ends(root, 'legacy')).toEqual([])
})

it('does not spawn after a recorded post-grant signal', async () => {
  const { runLeasedCommand } = host.load('wt-suite-lock.mjs')
  const root = scratch()
  const lease = await acquireSuiteLock({ root })
  const controller = new AbortController()
  controller.abort({ signal: 'SIGTERM' })
  const marker = join(root, 'spawned')
  const exit = await runLeasedCommand([process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'yes')`], lease, {
    attempt: {}, waiting: { signal: controller.signal, close() {} },
  })
  expect(exit).toBe(143)
  expect(existsSync(marker)).toBe(false)
  expect(ends(root, lease.holder.leaseId)).toEqual([expect.objectContaining({ event: 'release', cause: 'signal', signal: 'SIGTERM', exit: 143, served: false })])
})

async function seedDeadTicket(root: string) {
  const lease = await acquireSuiteLock({ root, argv: ['pnpm', 'lint'], route: 'broker' })
  releaseSuiteLock(lease)
  const record = { ...lease.holder, leaseId: 'dead-ticket', pid: 2147483647, journal: { ...lease.journal.base, leaseId: 'dead-ticket' } }
  writeFileSync(ticketFile(root, 1), JSON.stringify(record))
  return record
}

it('revalidates a live replacement between stale judgment and claim', async () => {
  const root = scratch()
  const dead = await seedDeadTicket(root)
  let replaced = false
  await expect(acquireSuiteLock({ root, waitS: 0, beforeTicketClaim() {
    if (replaced) return
    replaced = true
    writeFileSync(ticketFile(root, 1), JSON.stringify({ ...dead, pid: process.pid, startTime: null }))
  } })).rejects.toThrow('timed out')
  expect(replaced).toBe(true)
  expect(existsSync(ticketFile(root, 1))).toBe(true)
  expect(ends(root, 'dead-ticket')).toEqual([])
})

it('only the winning ticket claimant journals the dead waiter', async () => {
  const root = scratch()
  await seedDeadTicket(root)
  const { reapSuiteTicket } = await runtime('host/suite-lock-recovery')
  let competed = false
  const lease = await acquireSuiteLock({ root, beforeTicketClaim(ticket: object) {
    competed = true
    reapSuiteTicket(join(root, 'queue.d'), ticket)
  } })
  releaseSuiteLock(lease)
  expect(competed).toBe(true)
  expect(ends(root, 'dead-ticket')).toEqual([expect.objectContaining({ cause: 'client-gone', route: 'broker', argv: 'pnpm lint' })])
})

it('cleans old recovery claims and asides without appending another ending', async () => {
  const root = scratch()
  await seedDeadTicket(root)
  const claim = join(root, 'queue.d/.reaped-abandoned')
  const aside = join(root, 'lock.d.reclaimed-abandoned')
  writeFileSync(claim, '{}')
  mkdirSync(aside)
  const old = new Date(Date.now() - 601_000)
  utimesSync(claim, old, old); utimesSync(aside, old, old)
  const { cleanSuiteRecoveryFiles } = await runtime('host/suite-lock-recovery')
  const before = ['journal.1.jsonl', 'journal.jsonl'].map((name) => existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8') : null)
  cleanSuiteRecoveryFiles(join(root, 'queue.d'), '.reaped-')
  cleanSuiteRecoveryFiles(root, 'lock.d.reclaimed-')
  expect(['journal.1.jsonl', 'journal.jsonl'].map((name) => existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8') : null)).toEqual(before)
  const lease = await acquireSuiteLock({ root })
  // A reclaimer, including an operator, performs aside collection.
  operatorReleaseSuiteLock({ root, force: true })
  releaseSuiteLock(lease)
  expect(existsSync(claim)).toBe(false)
  expect(existsSync(aside)).toBe(false)
})

it('regression: silence alone cannot prove a live waiter dead', async () => {
  const root = scratch()
  const dead = await seedDeadTicket(root)
  writeFileSync(ticketFile(root, 1), JSON.stringify({ ...dead, pid: process.pid, startTime: null }))
  const old = new Date(Date.now() - 121_000)
  utimesSync(ticketFile(root, 1), old, old)
  const lease = await acquireSuiteLock({ root })
  releaseSuiteLock(lease)
  expect(ends(root, 'dead-ticket')).toEqual([])
})

// Past --stale-s a Windows holder is reclaimed only when the (injected) process table shows its PID now names a
// process created after the holder published; a live holder whose process predates it stays, whatever its age.
it('records a Windows reclaim with process-identity proof, never on age alone', async () => {
  const root = scratch()
  const lease = await acquireSuiteLock({ root })
  // Filesystem timestamps can be ahead of integer-millisecond Date.now().
  const now = statSync(lease.lockDir).mtimeMs + 1000
  const published = Date.parse(lease.holder.startedAt)
  const table = (startTime: number) => ({ readProcessSnapshot: () => ({ supported: true, processes: [{ pid: lease.holder.pid, startTime }] }) })
  const release = (at: number, startTime: number) => operatorReleaseSuiteLock({ root, platform: 'win32', staleS: 1, now: () => at, hostAdapter: table(startTime) })
  expect(release(now, published - 1000)).toMatchObject({ released: false, reason: 'live' })
  expect(ends(root, lease.holder.leaseId)).toEqual([])
  // The verdict above is cached for a minute per holder; read the table again once that has passed.
  release(now + 60_000, published + 60_000)
  expect(ends(root, lease.holder.leaseId)).toEqual([expect.objectContaining({ event: 'release', cause: 'reclaimed', proof: 'process-identity' })])
})

it.each(['linux', 'darwin', 'win32'])('does not treat negative fractional age as stale proof on %s', async (platform) => {
  const root = scratch()
  const lease = await acquireSuiteLock({ root })
  const now = statSync(lease.lockDir).mtimeMs - 0.25
  const options = { root, platform, staleS: 0, now: () => now }
  expect(readSuiteLock(options).ageMs).toBe(-0.25)
  expect(operatorReleaseSuiteLock(options)).toMatchObject({ released: false, reason: 'live' })
  expect(ends(root, lease.holder.leaseId)).toEqual([])
  expect(readSuiteLock({ root }).holder.leaseId).toBe(lease.holder.leaseId)
  releaseSuiteLock(lease)
})

it('reaps a dead static waiter into the parent journal', async () => {
  const root = scratch()
  const options = { root, static: true, env: { WT_SUITE_LOCK_STATIC_LANE: '1' } }
  const holder = await acquireSuiteLock(options)
  const request = seedWaiter(root, holder, true)
  host.starts.delete(4343)
  releaseSuiteLock(holder)
  const next = await acquireSuiteLock(options)
  releaseSuiteLock(next)
  expect(ends(root, String(request.leaseId))).toEqual([expect.objectContaining({ event: 'abort', cause: 'client-gone', kind: 'static', root })])
})

it('records a reclaimed resumed park ticket as an error abort', async () => {
  const root = scratch()
  const directory = scratch()
  writeFileSync(join(directory, 'key'), 'k'.repeat(32))
  const { validateParkDirectory } = await runtime('host/suite-lock-park-files')
  const { finishParkRun } = await runtime('suite-lock-park')
  const park = { ...validateParkDirectory(directory, process.pid), windowMs: 60_000 }
  const first = await acquireSuiteLock({ root, park })
  finishParkRun(first, park, true)
  releaseSuiteLock(first)
  const holder = await acquireSuiteLock({ root })
  try {
    await expect(acquireSuiteLock({ root, park, pollMs: 1, onWait() {
      const requests = events(root).filter((event) => event.event === 'request')
      rmSync(ticketFile(root, Number(requests.at(-1)?.ticket)), { force: true })
    } })).rejects.toMatchObject({ code: 'WT_SUITE_LOCK_UNAVAILABLE' })
    const request = events(root).filter((event) => event.event === 'request').at(-1)
    expect(ends(root, String(request?.leaseId))).toEqual([expect.objectContaining({ event: 'abort', cause: 'error', code: 'WT_SUITE_LOCK_UNAVAILABLE' })])
  } finally { releaseSuiteLock(holder) }
})

it('force release preserves a hand-over completed before it enters the reclaim section', async () => {
  const root = scratch()
  const lease = await acquireSuiteLock({ root })
  let replaced = false
  operatorReleaseSuiteLock({ root, force: true, beforeOperatorReclaim() {
    replaced = true
    writeFileSync(join(root, 'lock.d/holder.json'), JSON.stringify({ ...lease.holder, leaseId: 'handover' }))
  } })
  expect(replaced).toBe(true)
  expect(JSON.parse(readFileSync(join(root, 'lock.d/holder.json'), 'utf8')).leaseId).toBe('handover')
  expect(ends(root, 'handover')).toEqual([])
  expect(ends(root, lease.holder.leaseId)).toEqual([])
})

it('two in-process force-release calls produce only one terminal line', async () => {
  const root = scratch()
  const lease = await acquireSuiteLock({ root })
  process.env.WT_SUITE_LOCK_DIR = root
  const cli = host.load('wt-suite-lock.mjs')
  expect(await Promise.all([1, 2].map(() => cli.runSuiteLockCliEntrypoint(['release', '--force'])))).toEqual([0, 0])
  releaseSuiteLock(lease)
  expect(ends(root, lease.holder.leaseId)).toEqual([expect.objectContaining({ event: 'release', cause: 'force-release' })])
})

function seedWaiter(root: string, holder: { holder: Record<string, unknown>; journal: { base: Record<string, unknown> } }, staticRun: boolean) {
  const leaseId = 'terminated-waiter'
  const journal = { ...holder.journal.base, leaseId, pid: 4343, ticket: 2, argv: '/node -e process.exit(0)', kind: staticRun ? 'static' : 'exclusive', root }
  const record = { ...holder.holder, pid: 4343, startTime: 124, leaseId, journal }
  const queueRoot = staticRun ? join(root, 'static-lane') : root
  writeFileSync(ticketFile(queueRoot, 2), JSON.stringify(record))
  runtime('suite-lock-journal').suiteJournalEvent({ base: journal }, 'request')
  return journal
}

it('honors cancellation before taking a park ticket', async () => {
  const root = scratch()
  const { takeParkTicket } = await runtime('suite-lock-park')
  const controller = new AbortController()
  controller.abort({ signal: 'SIGTERM' })
  expect(() => takeParkTicket(join(root, 'queue.d'), { pid: process.pid }, { signal: controller.signal }, () => false)).toThrow('aborted')
  expect(existsSync(join(root, 'queue.d'))).toBe(false)
})

it('interrupts a transient acquisition retry with the recorded signal', async () => {
  const root = scratch()
  const controller = new AbortController()
  let attempts = 0
  await expect(acquireSuiteLock({ root, signal: controller.signal, beforeAcquire() {
    attempts++
    controller.abort({ signal: 'SIGTERM' })
    throw Object.assign(new Error('transient admission'), { code: 'EPERM' })
  } })).rejects.toMatchObject({ code: 'ABORT_ERR' })
  expect(attempts).toBe(1)
  expect(ends(root, String(requestAt(root, 0).leaseId))).toEqual([expect.objectContaining({ event: 'abort', cause: 'signal', signal: 'SIGTERM' })])
})
