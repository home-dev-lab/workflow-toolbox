// Integration: each case runs the lock CLI or the suite-lease wrapper as real processes, a real broker socket, or a git-archived older client; those real processes, socket and history are the purpose.
import { HOOK_SPAWN_TIMEOUT_MS, spawn, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { baseSuiteLock } from './helpers/base-version-client.js'
import { POSIX_STALENESS } from './helpers/suite-lock-platform.js'
import { acquireTestSuiteLock as acquireSuiteLock, suiteLockEnv as isolatedEnv } from './helpers/suite-lock-env.js'
// @ts-expect-error runtime JavaScript under plugin/
import { operatorReleaseSuiteLock, readSuiteLock, releaseSuiteLock } from '../../../../plugin/bin/lib/suite-lock.mjs'
// @ts-expect-error runtime JavaScript under plugin/
import { BROKER_REFUSAL, createSuiteLockBroker } from '../../../../plugin/bin/lib/host/lane-suite-lock-broker.mjs'
// @ts-expect-error runtime JavaScript under plugin/
import { readLightCounter } from '../../../../plugin/bin/lib/host/suite-lock-queue.mjs'
// @ts-expect-error runtime JavaScript under plugin/
import { currentPidNamespace } from '../../../../plugin/bin/lib/host/pid-namespace.mjs'

// Two sequential status commands, plus cleanup after containment.
const CONTAINMENT_TEST_BUDGET_MS = HOOK_SPAWN_TIMEOUT_MS * 2 + 5000
// Each queue publication may consume a full witness ceiling; allow one more for draining waiters.
function priorityFixtureBudget(witnesses: number) {
  return HOOK_SPAWN_TIMEOUT_MS * (witnesses + 1) + 5000
}

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const CLI = join(ROOT, 'plugin/bin/wt-suite-lock.mjs')
const WITH_LEASE = join(ROOT, 'toolkit/scripts/with-suite-lease.mjs')
const roots: string[] = []
const children: Array<ReturnType<typeof spawn>> = []
const sockets: net.Socket[] = []

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL')
  for (const socket of sockets.splice(0)) socket.destroy()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const tempRoot = () => { const root = mkdtempSync(join(tmpdir(), 'wt-lock-priority-')); roots.push(root); return root }
const records = (root: string) => (existsSync(join(root, 'queue.d')) ? readdirSync(join(root, 'queue.d')).filter((name) => name.endsWith('.json')).sort() : [])
const readRecord = (root: string, name: string) => JSON.parse(readFileSync(join(root, 'queue.d', name), 'utf8')) as { light?: boolean }

async function waitFor(predicate: () => boolean, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for fixture state')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const yieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

// One in-process acquirer on a temp root: records its name when it acquires, then releases.

describe('suite lock priority for light runs: order only, one holder at a time', () => {
  registerMixedCrowdAndTickets()
  registerLightClassification()
  describe.skipIf(process.platform === 'win32')('broker [unix-domain sockets; broker is Linux-sandbox-only]', () => {
    registerBrokerLightTicket()
    registerBrokerOlderRefusal()
    registerBrokerOtherRefusal()
  })
})



function registerMixedCrowdAndTickets() {

  it('T4 records light in the queue ticket of `run --light`, and not of a plain run', async () => {
    const root = tempRoot()
    const holder = await acquireSuiteLock({ root, argv: ['H'] })
    const start = (args: string[]) => {
      const child = spawn(process.execPath, [CLI, 'run', ...args, '--', process.execPath, '-e', ''], { env: isolatedEnv(root), stdio: 'ignore' }); children.push(child)
      return new Promise<number | null>((resolve) => child.once('exit', resolve))
    }
    const plain = start([]); await waitFor(() => records(root).length === 1)
    const light = start(['--light']); await waitFor(() => records(root).length === 2)
    const [plainName, lightName] = records(root) as [string, string]
    expect(readRecord(root, plainName).light).toBeUndefined()
    expect(readRecord(root, lightName).light).toBe(true)
    releaseSuiteLock(holder)
    expect(await Promise.all([plain, light])).toEqual([0, 0])
  }, priorityFixtureBudget(2))

  // A lane `vitest run <file>` is exclusive on purpose: Vitest filters by substring (a.test.ts selects pkg1/a.test.ts ... pkgN/a.test.ts)
  // and the resolved config can enable coverage, so argv cannot bound the selection.
}

function registerLightClassification() {

  it('T5b forwards --light through with-suite-lease as `run --light --`', async () => {
    const root = tempRoot()
    const holder = await acquireSuiteLock({ root, argv: ['H'] })
    const start = (args: string[]) => {
      const child = spawn(process.execPath, [WITH_LEASE, ...args, '--', process.execPath, '-e', ''], { env: isolatedEnv(root), stdio: 'ignore' }); children.push(child)
      return new Promise<number | null>((resolve) => child.once('exit', resolve))
    }
    const plain = start([]); await waitFor(() => records(root).length === 1)
    const light = start(['--light']); await waitFor(() => records(root).length === 2)
    const [plainName, lightName] = records(root) as [string, string]
    expect(readRecord(root, plainName).light).toBeUndefined()
    expect(readRecord(root, lightName).light).toBe(true)
    releaseSuiteLock(holder)
    expect(await Promise.all([plain, light])).toEqual([0, 0])
  }, priorityFixtureBudget(2))

}


function registerBrokerLightTicket() {
  it('T7a accepts a light request and the broker ticket carries light', async () => {
    const root = tempRoot()
    const address = join(root, 'broker.sock')
    const saved = { dir: process.env.WT_SUITE_LOCK_DIR, broker: process.env.WT_SUITE_LOCK_BROKER, lease: process.env.WT_SUITE_LEASE }
    process.env.WT_SUITE_LOCK_DIR = join(root, 'locks'); process.env.WT_SUITE_LOCK_BROKER = ''; delete process.env.WT_SUITE_LEASE
    const server = createSuiteLockBroker({ env: isolatedEnv(join(root, 'locks')) }) as net.Server
    const holder = await acquireSuiteLock({ root: join(root, 'locks'), argv: ['H'] })
    try {
      await new Promise<void>((resolve) => server.listen(address, resolve))
      const socket = net.connect(address); sockets.push(socket)
      let text = ''
      socket.on('data', (chunk) => { text += String(chunk) })
      socket.write(`${JSON.stringify({ argv: ['pnpm', 'test:ambient-state'], waitS: 30, light: true })}\n`)
      await waitFor(() => records(join(root, 'locks')).length === 1)
      expect(readRecord(join(root, 'locks'), records(join(root, 'locks'))[0]!).light).toBe(true)
      releaseSuiteLock(holder)
      await waitFor(() => /granted /.test(text))
      socket.destroy()
    } finally {
      server.close()
      for (const [key, value] of [['WT_SUITE_LOCK_DIR', saved.dir], ['WT_SUITE_LOCK_BROKER', saved.broker], ['WT_SUITE_LEASE', saved.lease]] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value
      }
    }
  }, priorityFixtureBudget(2))
}

function registerBrokerOlderRefusal() {
  it('T7b retries once without the field when an older broker refuses it, and says so', async () => {
    const root = tempRoot()
    const address = join(root, 'old-broker.sock')
    const requests: Array<Record<string, unknown>> = []
    const server = net.createServer((socket) => {
      socket.on('data', (chunk) => {
        const request = JSON.parse(String(chunk).split('\n')[0]!)
        requests.push(request)
        if ('light' in request) // Byte-exact from develop 353112a5 plugin/bin/lib/host/lane-suite-lock-broker.mjs lines 27 + 93: requestFrom's message,
        // then the catch's `; requested command ${JSON.stringify(request?.argv ?? 'unavailable')}` (argv was never parsed).
        socket.end('error argv must be an array of strings (only argv and waitS accepted); requested command "unavailable"\n')
        else socket.write('granted old-lease\n')
      })
    })
    await new Promise<void>((resolve) => server.listen(address, resolve))
    const notes: string[] = []
    const stderr = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: string | Uint8Array) => { notes.push(String(chunk)); return true }) as typeof process.stderr.write
    try {
      const lease = await acquireSuiteLock({ light: true, argv: ['pnpm', 'typecheck'], waitS: 5, env: { WT_SUITE_LOCK_BROKER: address } })
      expect(lease.holder.leaseId).toBe('old-lease')
      releaseSuiteLock(lease)
    } finally {
      process.stderr.write = stderr
      server.close()
    }
    expect(requests.map((request) => 'light' in request)).toEqual([true, false])
    expect(notes.join('')).toMatch(/broker is older.*without priority/)
  }, 20_000)
}

function registerBrokerOtherRefusal() {
  it('T7c does not retry, and does not claim an older broker, when the current broker refuses a light request for another reason', async () => {
    const root = tempRoot()
    const address = join(root, 'new-broker.sock')
    const requests: Array<Record<string, unknown>> = []
    const server = net.createServer((socket) => {
      socket.on('data', (chunk) => {
        requests.push(JSON.parse(String(chunk).split('\n')[0]!))
        socket.end(`error ${BROKER_REFUSAL}\n`)
      })
    })
    await new Promise<void>((resolve) => server.listen(address, resolve))
    const notes: string[] = []
    const stderr = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: string | Uint8Array) => { notes.push(String(chunk)); return true }) as typeof process.stderr.write
    try {
      await expect(acquireSuiteLock({ light: true, argv: ['pnpm', 'typecheck'], waitS: 5, env: { WT_SUITE_LOCK_BROKER: address } })).rejects.toThrow(/plus light as a boolean/)
    } finally {
      process.stderr.write = stderr
      server.close()
    }
    expect(requests.length, 'no retry').toBe(1)
    expect(notes.join('')).not.toMatch(/broker is older/)
  }, 20_000)
}


describe('release priority', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  registerMixedReleaseTickets()
  registerReleaseValidation()
  registerReleaseCliOrdering()
  registerMixedReleaseClients()
})

function registerMixedReleaseTickets() {
  it.for(['before', 'after'])('A6a claims a free lock with a base-version ticket queued %s the remaining release', { timeout: HOOK_SPAWN_TIMEOUT_MS }, async (placement, { skip }) => {
    const root = tempRoot(); const base = await baseSuiteLock(root, 'preRelease')
    if (!base.client) { skip(base.unavailable); return }
    const old = base.client; const lock = join(root, 'shared')
    const holder = await acquireSuiteLock({ root: lock, env: isolatedEnv(lock) })
    const abort = new AbortController(); const all: Promise<void>[] = []
    let claimed = false
    const run = async (name: string, api: typeof old, priority?: string) => {
      const lease = await api.acquireSuiteLock({ root: lock, env: isolatedEnv(lock), signal: abort.signal,
        pollMs: 10, waitS: 30, staleS: 30, argv: [name], ...(priority ? { priority } : {}) })
      if (name === 'base' || name === 'remaining-release') claimed = true
      api.releaseSuiteLock(lease)
    }
    const enqueue = async (name: string, api: typeof old, priority?: string) => {
      all.push(run(name, api, priority))
      await waitFor(() => records(lock).length === all.length)
    }
    try {
      const modern = { acquireSuiteLock, releaseSuiteLock }
      await enqueue('first-release', modern, 'release')
      await enqueue('second-release', modern, 'release')
      if (placement === 'before') await enqueue('base', old)
      await enqueue('remaining-release', modern, 'release')
      if (placement === 'after') await enqueue('base', old)
      const ticket = records(lock).map((name) => JSON.parse(readFileSync(join(lock, 'queue.d', name), 'utf8')))
        .find((record) => record.argv[0] === 'base')
      expect(ticket).toMatchObject({ lightGrantsAtQueue: 0, lightGrantsGeneration: readLightCounter(lock).generation })
      expect(ticket.priority, 'the base-version ticket is release-unaware').toBeUndefined()
      releaseSuiteLock(holder)
      await waitFor(() => claimed, 3_000).catch(() => {})
      expect(claimed, 'a base-version ticket and a new release must not elect each other behind a free lock').toBe(true)
      await Promise.all(all)
    } finally {
      abort.abort(); releaseSuiteLock(holder); await Promise.allSettled(all)
    }
  })

}







function registerReleaseValidation() {


  it('R7b CLI refuses brokered release priority with its named message', () => {
    const result = spawnSync(process.execPath, [CLI, 'run', '--priority', 'release', '--', process.execPath, '-e', ''], { env: isolatedEnv(tempRoot(), { WT_SUITE_LOCK_BROKER: '/not-connected' }), encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(2)
    expect(result.stderr).toContain('release priority is not available inside a lane sandbox')
  })

}

function registerReleaseCliOrdering() {
  it('R8 CLI runs release before an earlier exclusive; invalid forms exit 2', async () => {
    const root = tempRoot(); const holder = await acquireSuiteLock({ root })
    const output = join(root, 'order.txt')
    const start = (name: string, flags: string[]) => {
      const child = spawn(process.execPath, [CLI, 'run', ...flags, '--', process.execPath, '-e', 'require("fs").appendFileSync(process.argv[1], process.argv[2]+"\\n")', output, name], { env: isolatedEnv(root), stdio: 'ignore' })
      children.push(child)
      return new Promise<number | null>((resolve) => child.once('exit', resolve))
    }
    const exclusive = start('E', []); await waitFor(() => records(root).length === 1)
    const release = start('R', ['--priority', 'release']); await waitFor(() => records(root).length === 2)
    releaseSuiteLock(holder)
    expect(await Promise.all([exclusive, release])).toEqual([0, 0])
    expect(readFileSync(output, 'utf8')).toBe('R\nE\n')
    for (const flags of [['--priority', 'foo'], ['--priority', 'release', '--light']]) {
      const result = spawnSync(process.execPath, [CLI, 'run', ...flags, '--', process.execPath, '-e', ''], { env: isolatedEnv(root), encoding: 'utf8' })
      expect(result.status, result.stderr).toBe(2)
    }
  }, priorityFixtureBudget(6))

}

function registerMixedReleaseClients() {
  it('R9 old clients and new releases share one holder and all finish', async ({ skip }) => {
    const root = tempRoot(); const base = await baseSuiteLock(root, 'preRelease')
    if (!base.client) { skip(base.unavailable); return }
    const old = base.client; const lock = join(root, 'shared')
    const holder = await acquireSuiteLock({ root: lock })
    const done: string[] = []; let inside = 0; let peak = 0
    const run = async (name: string, api: typeof old, options: Record<string, unknown>) => {
      const lease = await api.acquireSuiteLock({ root: lock, env: isolatedEnv(lock), pollMs: 15, waitS: 8, argv: [name], ...options })
      inside += 1; peak = Math.max(peak, inside)
      expect(readSuiteLock({ root: lock }).holder.leaseId).toBe(lease.holder.leaseId)
      await yieldTurn()
      inside -= 1; done.push(name); api.releaseSuiteLock(lease)
    }
    const all: Promise<void>[] = []
    for (const name of ['E1', 'E2', 'L']) {
      all.push(run(name, old, name === 'L' ? { light: true } : {}))
      await waitFor(() => records(lock).length === all.length)
    }
    for (const name of ['R1', 'R2']) {
      all.push(run(name, { acquireSuiteLock, releaseSuiteLock }, { priority: 'release' }))
      await waitFor(() => records(lock).length === all.length)
    }
    releaseSuiteLock(holder)
    await Promise.all(all)
    expect(peak).toBe(1)
    expect(done.sort()).toEqual(['E1', 'E2', 'L', 'R1', 'R2'])
  }, priorityFixtureBudget(6))

}


// Suspended ordinary waiter: its real ticket stays live, but it never attempts the mutex.


describe('wt-suite-lock status judges the holder like release does', { timeout: CONTAINMENT_TEST_BUDGET_MS }, () => {
  const status = (root: string, ...flags: string[]) => spawnSync(process.execPath, [CLI, 'status', ...flags], { env: isolatedEnv(root), encoding: 'utf8' })
  function deadHolder(root: string) {
        mkdirSync(join(root, 'lock.d'), { recursive: true })
    writeFileSync(join(root, 'lock.d', 'holder.json'), JSON.stringify({ pid: 2147483647, argv: ['pnpm', 'test'], cwd: '/', startedAt: new Date().toISOString(), platform: process.platform, pidNamespace: currentPidNamespace(), startTime: null, leaseId: 'dead-lease' }))
  }

  it('T8a reads a holder that is gone or expired as stale, in text and in JSON', () => {
    const root = tempRoot(); deadHolder(root)
    const text = status(root)
    expect(text.status, text.stderr).toBe(0)
    expect(text.stdout).toMatch(/^suite lock held by a stale holder \(gone or expired\): holder pid \d+ \(pnpm test\) since \d\d:\d\d, held 0 min; `wt-suite-lock release` clears it\n$/)
    const json = JSON.parse(status(root, '--json').stdout)
    expect(json.held).toBe(true)
    expect(json.stale).toBe(true)
  })

  it('T8b reads a live holder exactly as before, with stale false in JSON', async () => {
    const root = tempRoot()
    const lease = await acquireSuiteLock({ root, argv: ['pnpm', 'test'] })
    try {
      expect(status(root).stdout).toMatch(/^suite lock held: holder pid \d+ \(pnpm test\) since \d\d:\d\d, held 0 min, P1\n$/)
      expect(JSON.parse(status(root, '--json').stdout).stale).toBe(false)
    } finally { releaseSuiteLock(lease) }
  })

  it('T8d release while another reclaim is in flight says so and fails, never "already free"', () => {
    const root = tempRoot(); deadHolder(root)
    mkdirSync(join(root, 'reclaim.d'))
    const release = spawnSync(process.execPath, [CLI, 'release'], { env: isolatedEnv(root), encoding: 'utf8' })
    expect(release.stdout, 'a busy release must not read as a free lock').not.toMatch(/already free/)
    expect(release.status, release.stderr).not.toBe(0)
    expect(release.stderr).toMatch(/reclaim .*in progress/)
    expect(existsSync(join(root, 'lock.d', 'holder.json')), 'the stale holder is left for the reclaimer').toBe(true)
  })

  it('T8c leaves a free lock as before', () => {
    const root = tempRoot()
    expect(status(root).stdout).toBe('suite lock free\n')
    expect(JSON.parse(status(root, '--json').stdout).stale).toBeUndefined()
  })
})

describe('regressions found in review: mixed clients, reclaim, stale counter, counter loss', () => {
  const helpers = reviewRegressionHelpers()
  registerReclaimIsolation(helpers)
  registerOperatorReclaim(helpers)
})

function reviewRegressionHelpers() {
  const OLD_CLIENT_RECORD = { pid: process.pid, argv: ['old'], cwd: '/', platform: process.platform, pidNamespace: currentPidNamespace(), startTime: null }
  // Seeds a ticket in the format of a client from before priority (no light, no grant count), under the next free number.
  function seedOldClientTicket(root: string) {
    mkdirSync(join(root, 'queue.d'), { recursive: true })
    const taken = readdirSync(join(root, 'queue.d')).map((name) => Number.parseInt(name, 10)).filter(Number.isFinite)
    const base = join(root, 'queue.d', String(Math.max(0, ...taken) + 1).padStart(16, '0'))
    writeFileSync(`${base}.ticket`, '')
    writeFileSync(`${base}.json`, JSON.stringify({ ...OLD_CLIENT_RECORD, startedAt: new Date().toISOString() }))
    return `${base}.json`
  }
  const outcome = (root: string, options: Record<string, unknown>) => acquireSuiteLock({ root, waitS: 1.5, staleS: 1.5, pollMs: 10, insideSandbox: false, ...options }).then(
    (lease: { holder: unknown }) => { releaseSuiteLock(lease); return 'acquired' },
    (error: { code?: string }) => error.code,
  )

  function seedLightTicket(root: string) {
    mkdirSync(join(root, 'queue.d'), { recursive: true })
    const taken = readdirSync(join(root, 'queue.d')).map((name) => Number.parseInt(name, 10)).filter(Number.isFinite)
    const base = join(root, 'queue.d', String(Math.max(0, ...taken) + 1).padStart(16, '0'))
    writeFileSync(`${base}.ticket`, '')
    writeFileSync(`${base}.json`, JSON.stringify({ ...OLD_CLIENT_RECORD, light: true, startedAt: new Date().toISOString() }))
    return `${base}.json`
  }

  // R2-2a: operator release uses the same reclaim critical section as a waiter.
  const deadHolderIn = (root: string) => {
    mkdirSync(join(root, 'lock.d'), { recursive: true })
    writeFileSync(join(root, 'lock.d', 'holder.json'), JSON.stringify({ ...OLD_CLIENT_RECORD, pid: 2147483647, argv: ['dead'], startedAt: new Date().toISOString(), leaseId: 'dead-lease' }))
  }
  return { OLD_CLIENT_RECORD, seedOldClientTicket, outcome, seedLightTicket, deadHolderIn }
}

type ReviewRegressionHelpers = ReturnType<typeof reviewRegressionHelpers>



function registerReclaimIsolation({ OLD_CLIENT_RECORD, outcome }: ReviewRegressionHelpers) {
  // A creates lock.d and stalls; B (head) judges it stale; A publishes; B renames the now-live lock.d aside;
  // light C (which outranks B) tries to acquire before B puts it back. C must not be granted, and A must keep its lock.
  it('F2 grants nothing while a reclaim is in flight, and keeps the holder the reclaimer judged live', async () => {
    const root = tempRoot()
    const lockDir = join(root, 'lock.d')
    mkdirSync(lockDir, { recursive: true })
    const longAgo = new Date(Date.now() - 300_000)
    utimesSync(lockDir, longAgo, longAgo)
    // POSIX_STALENESS (here and in the light acquirer's script): the subject is the reclaim critical section. Windows would judge
    // the live holder A stale by the age of this lock.d and reclaim it, which is the opposite of what this test pins.
    let reclaimed = false
    const publishA = () => { if (reclaimed) return; writeFileSync(join(lockDir, 'holder.json'), JSON.stringify({ ...OLD_CLIENT_RECORD, argv: ['A'], startedAt: new Date().toISOString(), leaseId: 'A-lease' })) }
    const libUrl = new URL('../../../../plugin/bin/lib/suite-lock.mjs', import.meta.url).href
     const script = `import { acquireSuiteLock } from ${JSON.stringify(libUrl)};try{await acquireSuiteLock({root:${JSON.stringify(root)},light:true,waitS:0.6,staleS:0.6,pollMs:10,insideSandbox:false,platform:${JSON.stringify(POSIX_STALENESS.platform)}});process.stdout.write('granted')}catch(e){process.stdout.write(String(e.code))}`
    let lightResult = ''
    const runLight = () => { if (reclaimed) return; reclaimed = true; lightResult = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: isolatedEnv(root), encoding: 'utf8', timeout: 20_000 }).stdout }
    const reclaimer = await outcome(root, { argv: ['B'], waitS: 2, beforeReclaimRemoval: publishA, afterLockAside: runLight, ...POSIX_STALENESS })
    expect(lightResult, 'a light acquirer completed while the reclaimer held the lock directory aside').toBe('WT_SUITE_LOCK_TIMEOUT')
    expect(reclaimer).toBe('WT_SUITE_LOCK_TIMEOUT')
    expect(JSON.parse(readFileSync(join(lockDir, 'holder.json'), 'utf8')).leaseId, 'A keeps its lock').toBe('A-lease')
    expect(readdirSync(root).filter((name) => name.includes('reclaimed')), 'no aside copy left behind').toEqual([])
  }, 60_000)

}



function registerOperatorReclaim({ deadHolderIn }: ReviewRegressionHelpers) {
  it('F6 an operator release of a stale holder grants nothing to a concurrent acquirer while lock.d is aside', () => {
    const root = tempRoot()
    deadHolderIn(root)
    const libUrl = new URL('../../../../plugin/bin/lib/suite-lock.mjs', import.meta.url).href
     const script = `import { acquireSuiteLock } from ${JSON.stringify(libUrl)};try{await acquireSuiteLock({root:${JSON.stringify(root)},light:true,waitS:0.6,staleS:0.6,pollMs:10,insideSandbox:false});process.stdout.write('granted')}catch(e){process.stdout.write(String(e.code))}`
    let during = ''
    const result = operatorReleaseSuiteLock({ root, afterLockAside: () => { during = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: isolatedEnv(root), encoding: 'utf8', timeout: 20_000 }).stdout } })
    expect(result.released).toBe(true)
    expect(during, 'an acquirer was granted the lock while the release held lock.d aside').toBe('WT_SUITE_LOCK_TIMEOUT')
  }, HOOK_SPAWN_TIMEOUT_MS)


}







