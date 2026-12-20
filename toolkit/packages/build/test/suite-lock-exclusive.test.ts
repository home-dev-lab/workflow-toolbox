// Unit: CLI, library, certification and Vitest-setup decisions of the exclusive lease, in-process on the private suite-lock host.
import * as fs from 'node:fs'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { installSuiteCommandDouble, suiteLockPrivateHost } from './helpers/suite-lock-private-host.js'
import { isolatedModule } from './helpers/isolated-module.js'
import { competitorArgs, competitorWaitEnv } from './helpers/suite-lock-platform.js'
// @ts-expect-error plugin runtime module
import type * as LockRuntime from '../../../../plugin/bin/lib/suite-lock.mjs'
// @ts-expect-error plugin runtime module
import type * as CliRuntime from '../../../../plugin/bin/wt-suite-lock.mjs'

type Lease = { holder: { leaseId: string }; inherited?: boolean }
type Certify = { certify: (options: object) => Promise<number>; runGate: (name: string, root: string, lease: Lease, spawnGate: unknown) => Promise<number> }
const REPO = fileURLToPath(new URL('../../../..', import.meta.url))
const roots: string[] = []
const root = () => { const name = mkdtempSync(join(tmpdir(), 'wt-exclusive-unit-')); roots.push(name); return name }
let host: ReturnType<typeof suiteLockPrivateHost>
let lock: typeof LockRuntime
beforeEach(() => {
  host = suiteLockPrivateHost(root()); installSuiteCommandDouble(host)
  Object.assign(host.files, { statSync: fs.statSync, lstatSync: fs.lstatSync, chmodSync: fs.chmodSync })
  lock = host.load('lib/suite-lock.mjs')
})
afterEach(() => { for (const directory of roots.splice(0)) rmSync(directory, { recursive: true, force: true }) })

const sealed = (directory: string, extra: Record<string, string> = {}) =>
  ({ ...host.process.env, WT_SUITE_LOCK_DIR: directory, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: '', ...extra })
const acquire = (options: Record<string, unknown>): Promise<Lease> => lock.acquireSuiteLock(options)
// The certification entry ends in a top-level await, so it runs as an isolated entry over the host's own modules.
const certification = async (): Promise<Certify> => await isolatedModule(new URL('../../../scripts/release-certify.mjs', import.meta.url), {
  'node:child_process': host.childProcess, 'node:fs': host.files, 'node:path': path,
  'node:os': { availableParallelism: () => 2, loadavg: () => [0, 0, 0] },
  '../../plugin/bin/lib/host/entry-guard.mjs': host.load('lib/host/entry-guard.mjs'),
  '../../plugin/bin/lib/suite-lock.mjs': lock,
  '../../plugin/bin/lib/host/suite-lock-host.mjs': host.load('lib/host/suite-lock-host.mjs'),
}, host.globals) as unknown as Certify
const unavailable = () => ({ load: null, capacity: 2, source: 'unavailable' })
const queued = (directory: string) => (existsSync(join(directory, 'queue.d')) ? readdirSync(join(directory, 'queue.d')).filter((name) => name.endsWith('.json')) : [])

// One CLI invocation in a fresh environment; the competitor runs under its own pid so the holder (4242) stays another process.
async function cli(args: string[], env: Record<string, string>, pid = 4343) {
  for (const key of Object.keys(host.process.env)) delete (host.process.env as Record<string, string>)[key]
  Object.assign(host.process.env, env)
  host.process.pid = pid
  host.output.stdout = ''; host.output.stderr = ''
  const runtime: typeof CliRuntime = host.load('wt-suite-lock.mjs')
  const status = await runtime.runSuiteLockCliEntrypoint(args)
  host.process.pid = 4242
  return { status, stdout: host.output.stdout, stderr: host.output.stderr }
}

function gateChild(event: 'exit' | 'error') {
  const child = Object.assign(new EventEmitter(), { exitCode: 0, signalCode: null, kill: () => {} })
  queueMicrotask(() => { if (event === 'exit') child.emit('exit', 0, null); else child.emit('error', new Error('missing executable')) })
  return child
}

it('refuses legacy mode flags rather than silently changing the lease', async () => {
  const result = await cli(['run', '--shared', '--', '/node', '-e', ''], sealed(root()))
  expect(result.status, result.stderr).toBe(2)
  expect(result.stderr).toContain('unknown argument: --shared')
})

it('forwards the exact held marker to every certification gate', async () => {
  const directory = root()
  const lease = await acquire({ root: directory, env: sealed(directory) })
  const marker = `${directory}|${lease.holder.leaseId}`
  const seen: unknown[] = []
  try {
    host.process.env.WT_SUITE_LEASE = ''
    for (const name of ['typecheck', 'test']) {
      const fakeSpawn = (command: string, args: string[], options: { env: Record<string, string>; cwd: string }) => {
        seen.push([command, args, options.cwd, options.env.WT_SUITE_LEASE]); return gateChild('exit')
      }
      expect(await (await certification()).runGate(name, REPO, lease, fakeSpawn)).toBe(0)
    }
    expect(seen).toEqual([['pnpm', ['typecheck'], REPO, marker], ['pnpm', ['test'], REPO, marker]])
  } finally { lock.releaseSuiteLock(lease) }
})

it('settles a certification gate after its direct child fails to spawn', async () => {
  const directory = root()
  const lease = await acquire({ root: directory, env: sealed(directory) })
  try {
    expect(await (await certification()).runGate('test', REPO, lease, () => gateChild('error'))).toBe(2)
    expect(host.output.stderr).toContain('certification test: missing executable')
  } finally { lock.releaseSuiteLock(lease) }
})

it('never creates a reader record when an obsolete library mode is requested', async () => {
  const directory = root()
  await expect(acquire({ root: directory, mode: 'shared' })).rejects.toThrow('unknown suite lease mode argument: mode')
  expect(existsSync(join(directory, ['shared', 'd'].join('.')))).toBe(false)
})

it('refuses a stale inherited marker immediately with its lease id and status remedy', async () => {
  const directory = root()
  const lease = await acquire({ root: directory, env: sealed(directory) })
  const marker = `${directory}|${lease.holder.leaseId}`
  lock.releaseSuiteLock(lease)
  const result = await cli(['run', '--wait-s', '10', '--', '/node', '-e', 'process.stdout.write("dispatched")'], sealed(directory, { WT_SUITE_LEASE: marker }))
  expect(result.status, result.stderr).toBe(75)
  expect(result.stdout, 'a stale inherited lease must refuse before dispatch').toBe('')
  expect(queued(directory), 'a stale inherited lease must refuse before queueing').toEqual([])
  expect(result.stderr).toContain(`suite lease ${lease.holder.leaseId} from WT_SUITE_LEASE is no longer held`)
  expect(result.stderr).toContain('wt-suite-lock status')
})

it('a different domain marker cannot bypass an independent lease', async () => {
  const first = root(); const second = root()
  const lease = await acquire({ root: first, env: sealed(first) })
  try {
    const result = await cli(['run', '--wait-s', '0.1', '--', '/node', '-e', 'process.stdout.write("independent")'], sealed(second, { WT_SUITE_LEASE: `${first}|${lease.holder.leaseId}` }))
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe('independent')
  } finally { lock.releaseSuiteLock(lease) }
})

it('an old holder without a marker makes a nested client wait and name the holder on timeout', async () => {
  const directory = root()
  const lease = await acquire({ root: directory, env: sealed(directory), argv: ['older holder'] })
  try {
    const started = host.clock.value
    const result = await cli(['run', ...competitorArgs({ waitS: 0.15, staleS: 0.15 }, 'linux'), '--', '/node', '-e', ''], sealed(directory))
    expect(result.status, result.stderr).toBe(75)
    expect(result.stderr).toMatch(/older holder.*wt-suite-lock status/)
    // The fake clock stands in for the real wait: the flag's bound, not the 2700 s default.
    expect(host.clock.value - started).toBeGreaterThanOrEqual(150)
    expect(host.clock.value - started).toBeLessThan(1000)
  } finally { lock.releaseSuiteLock(lease) }
})

it('uses the environment wait override for ordinary top-level commands', async () => {
  const directory = root()
  const lease = await acquire({ root: directory, env: sealed(directory), argv: ['certification'] })
  try {
    const started = host.clock.value
    const result = await cli(['run', ...competitorArgs({ staleS: 0.1 }, 'linux'), '--', '/node', '-e', ''], sealed(directory, competitorWaitEnv(0.1, 'linux')))
    expect(result.status, result.stderr).toBe(75)
    expect(result.stderr).toMatch(/certification.*wt-suite-lock status/)
    // The environment's bound, not the 2700 s default, ends the wait on the fake clock.
    expect(host.clock.value - started).toBeGreaterThanOrEqual(100)
    expect(host.clock.value - started).toBeLessThan(1000)
  } finally { lock.releaseSuiteLock(lease) }
})

it('certification writes a receipt while holding its one lease, even with no gates', async () => {
  const directory = root(); const toolkit = join(directory, 'toolkit')
  mkdirSync(toolkit)
  const code = await (await certification()).certify({ root: toolkit, lockRoot: join(directory, 'locks'), gates: [], probe: unavailable })
  expect(code).toBe(0)
  const receipts = readdirSync(join(directory, '.lane', 'certifications'))
  expect(receipts).toEqual(['1700000000000-4242.json'])
  expect(JSON.parse(readFileSync(join(directory, '.lane', 'certifications', receipts[0]!), 'utf8')).admission).toBe('admitted: load unavailable')
})

it.each(['linux', 'darwin', 'win32'])('checks the same filesystem marker on %s without a platform ancestry branch', async (platform) => {
  const directory = root()
  const lease = await acquire({ root: directory, env: sealed(directory) })
  const env = sealed(directory, { WT_SUITE_LEASE: `${directory}|${lease.holder.leaseId}` })
  try {
    expect(await lock.hasSuiteLeaseAsync(env, { platform })).toBe(true)
    const covered = await acquire({ root: directory, env, platform, waitS: 0.1 })
    expect(covered.inherited).toBe(true)
    lock.releaseSuiteLock(covered)
    expect(existsSync(join(directory, 'lock.d'))).toBe(true)
  } finally { lock.releaseSuiteLock(lease) }
})

it.each([{ flags: ['watch'] }, { flags: [] }])('does not acquire when resolved Vitest configuration enables watch with argv $flags', async ({ flags }) => {
  const directory = root()
  Object.assign(host.process.env, sealed(directory, { WT_SUITE_LEASE: `${directory}|stale` }))
  host.process.argv = ['/node', '/tmp/vitest.mjs', ...flags]
  const setup = host.load('../../toolkit/test-support/suite-lease.global-setup.mjs').default as (project: object) => Promise<unknown>
  await expect(setup({ config: { watch: true } })).resolves.toBeUndefined()
  expect(existsSync(join(directory, 'lock.d'))).toBe(false)
  expect(queued(directory)).toEqual([])
})
