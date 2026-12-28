import fs from 'node:fs'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'
import { withoutRealDepsAsync } from './helpers/no-real-deps.js'

const roots: string[] = []
// The lock directory a setup publishes always sits directly in the fixture's injected tmpdir: asserted, then addressed from that root.
function underRoot(root: string, directory: string) {
  expect(dirname(directory)).toBe(root)
  return join(root, basename(directory))
}
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })

function fixture(bypass: string | undefined, failure?: Error) {
  const root = fs.mkdtempSync(join(tmpdir(), 'wt-lease-unit-')); roots.push(root)
  fs.mkdirSync(join(root, 'host'))
  const env: Record<string, string | undefined> = { WT_SUITE_LOCK_DIR: join(root, 'host'),
    WT_SUITE_LOCK: bypass, WT_SUITE_LOCK_BROKER: '/unreachable/broker.sock', WT_SUITE_LEASE: 'previous' }
  const calls: unknown[] = []
  const lease = { holder: { leaseId: 'fixture-lease' } }
  const runtime = Object.assign(new EventEmitter(), { env,
    stderr: { write: (text: string) => calls.push(['stderr', text]) } })
  const lock = {
    hasSuiteLeaseAsync: async () => false,
    acquireSuiteLock: async (options: unknown) => { calls.push(['acquire', options]); if (failure) throw failure; return lease },
    suiteLeaseMarker: (value: unknown) => { expect(value).toBe(lease); return `${env.WT_SUITE_LOCK_DIR}|fixture-lease` },
    releaseSuiteLock: (value: unknown, outcome: unknown) => { expect(value).toBe(lease); calls.push(['release', outcome, fs.existsSync(underRoot(root, env.WT_SUITE_LOCK_DIR!))]) },
  }
  const modules = { 'node:fs': fs, 'node:os': { tmpdir: () => root },
    '../../plugin/bin/lib/suite-lock.mjs': lock }
  const entry = fileURLToPath(new URL('../../../test-support/suite-lease.global-setup.mjs', import.meta.url))
  let elapsed = 25
  const subject = moduleSandbox(modules, { process: runtime, performance: { now: () => elapsed } }).load(entry)
  return { root, env, calls, runtime, advance: () => { elapsed += 100 },
    setup: subject.default as (project: unknown) => Promise<(() => void) | undefined> }
}

it('a bypassed setup publishes a private lease and releases before removing its directory', async () => {
  const f = fixture('0')
  await withoutRealDepsAsync(() => f.setup({ config: { watch: false } }))
  const directory = f.env.WT_SUITE_LOCK_DIR!
  expect(directory).not.toBe(join(f.root, 'host'))
  expect(fs.existsSync(underRoot(f.root, directory))).toBe(true)
  expect(f.env).toEqual({ WT_SUITE_LOCK_DIR: directory, WT_SUITE_LEASE: `${directory}|fixture-lease` })
  f.advance()
  f.runtime.emit('exit', 7)
  expect(f.calls).toEqual([
    ['acquire', { argv: ['vitest', 'run'], onWait: expect.any(Function) }],
    ['release', { exit: 7, served: true }, true],
  ])
  expect(fs.existsSync(underRoot(f.root, directory))).toBe(false)
})

it('a failed private acquisition removes its directory and rethrows the original error', async () => {
  const error = new Error('WT_SUITE_LOCK_WAIT_S must be a non-negative number of seconds')
  const f = fixture('0', error)
  await expect(f.setup({ config: { watch: false } })).rejects.toBe(error)
  expect(f.env.WT_SUITE_LOCK_DIR).not.toBe(join(f.root, 'host'))
  expect(fs.existsSync(underRoot(f.root, f.env.WT_SUITE_LOCK_DIR!))).toBe(false)
})

it('resolved queue test files redirect setup even without a typed bypass', async () => {
  const f = fixture(undefined)
  delete f.env.WT_SUITE_LOCK_DIR
  await f.setup({ vitest: { state: { getPaths: () => ['/project/test/suite-lock-admission.integration.test.ts'] } } })
  expect(f.env.WT_SUITE_LOCK_DIR, 'resolved queue tests must use a private directory').toBeTruthy()
  expect(f.env.WT_SUITE_LOCK_BROKER).toBeUndefined()
  f.runtime.emit('exit', 0)
})

it('queue test files keep the lock directory their caller chose', async () => {
  const f = fixture(undefined)
  await f.setup({ vitest: { state: { getPaths: () => ['/project/test/suite-lock.test.ts'] } } })
  expect(f.env.WT_SUITE_LOCK_DIR).toBe(join(f.root, 'host'))
  f.runtime.emit('exit', 0)
})

it.each([undefined, '', '1'])('without bypass (%j), setup preserves the caller directory and restores its lease', async (bypass) => {
  const f = fixture(bypass)
  const teardown = await f.setup({ config: { watch: false } })
  expect(f.env.WT_SUITE_LOCK_DIR).toBe(join(f.root, 'host'))
  expect(f.env.WT_SUITE_LOCK).toBe(bypass)
  expect(f.env.WT_SUITE_LOCK_BROKER).toBe('/unreachable/broker.sock')
  expect(f.env.WT_SUITE_LEASE).toBe(`${join(f.root, 'host')}|fixture-lease`)
  teardown!()
  expect(f.env.WT_SUITE_LEASE).toBe('previous')
})
