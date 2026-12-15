// Integration: prove configured Vitest workers and their real CLI children inherit a private lease.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
// @ts-expect-error runtime JavaScript under plugin/
import { acquireSuiteLock, releaseSuiteLock } from '../../../../plugin/bin/lib/suite-lock.mjs'

// A run started with the queue bypass value must not hand that value to its workers: the lock's own tests spawn
// the lock in child processes, and an inherited bypass makes those children skip the code under test.
const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const CLI = join(ROOT, 'plugin/bin/wt-suite-lock.mjs')
const SETUP = new URL('../../../test-support/suite-lease.global-setup.mjs', import.meta.url).href
const roots: string[] = []
const root = () => { const name = mkdtempSync(join(tmpdir(), 'wt-lease-bypass-')); roots.push(name); return name }
afterEach(() => { for (const directory of roots.splice(0)) rmSync(directory, { recursive: true, force: true }) })

function bypassEnv(host: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) if (/^WT_SUITE_(?:LOCK|LEASE)(?:_|$)/.test(key)) delete env[key]
  return { ...env, WT_SUITE_LOCK: '0', WT_SUITE_LOCK_DIR: host }
}

// The setup runs in a child that then reports what its workers would inherit, and what a lock child answers.
const PROGRAM = `import setup from ${JSON.stringify(SETUP)};import {spawnSync} from 'node:child_process'
await setup({config:{watch:false}})
const child=spawnSync(process.execPath,[${JSON.stringify(CLI)},'run','--wait-s','2','--',process.execPath,'-e','process.stdout.write("ran")'],{encoding:'utf8'})
process.stdout.write(JSON.stringify({lock:process.env.WT_SUITE_LOCK??null,broker:process.env.WT_SUITE_LOCK_BROKER??null,dir:process.env.WT_SUITE_LOCK_DIR,lease:process.env.WT_SUITE_LEASE??'',child:{status:child.status,stdout:child.stdout,stderr:child.stderr}}))`

it('a bypassed run hands its workers a private lease, never the bypass value or the host queue', async () => {
  const host = root()
  const holder = await acquireSuiteLock({ root: host, argv: ['certification'] })
  try {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', PROGRAM], { env: { ...bypassEnv(host), WT_SUITE_LOCK_BROKER: '/nonexistent/bypass-test.sock' }, encoding: 'utf8', timeout: 20_000 })
    expect(result.status, result.stderr).toBe(0)
    const seen = JSON.parse(result.stdout)
    expect(seen.lock, 'the bypass value reached the workers').toBeNull()
    expect(seen.broker, 'an inherited broker would override the private directory').toBeNull()
    expect(seen.dir).not.toBe(host)
    expect(seen.lease.startsWith(`${seen.dir}|`), `lease ${seen.lease} is not held in ${seen.dir}`).toBe(true)
    expect(seen.child.stderr).not.toContain('bypassed')
    expect(seen.child).toMatchObject({ status: 0, stdout: 'ran' })
    const queue = join(host, 'queue.d')
    expect(existsSync(queue) && readdirSync(queue).some((entry) => entry.endsWith('.json')), 'the bypassed run queued on the host lock').toBe(false)
    expect(existsSync(seen.dir), 'the private lock directory outlived the run').toBe(false)
  } finally { releaseSuiteLock(holder) }
}, 30_000)

// The real route: this file runs in a Vitest worker, so a runner started with the bypass value proves the configured
// setup on its own workers, not only on a manual call.
it('this worker inherits no bypass value and holds a lease', () => {
  expect(process.env.WT_SUITE_LOCK, 'the runner handed its bypass value to this worker').not.toBe('0')
  expect(process.env.WT_SUITE_LEASE, 'this worker runs without a lease').toBeTruthy()
})

it('a bypassed run that fails to take its private lease leaves no private directory behind', () => {
  const failing = `import setup from ${JSON.stringify(SETUP)}
try { await setup({config:{watch:false}}) } catch (error) { process.stdout.write(JSON.stringify({dir:process.env.WT_SUITE_LOCK_DIR,error:String(error?.message)})) }`
  const env = { ...bypassEnv(root()), WT_SUITE_LOCK_WAIT_S: 'not-a-number' }
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', failing], { env, encoding: 'utf8', timeout: 20_000 })
  const seen = JSON.parse(result.stdout)
  expect(seen.error).toContain('WT_SUITE_LOCK_WAIT_S')
  expect(existsSync(seen.dir), `the private lock directory ${seen.dir} outlived a failed setup`).toBe(false)
}, 30_000)

it('without the bypass value the setup keeps the caller lock directory', async () => {
  const host = root()
  const env = bypassEnv(host)
  delete env.WT_SUITE_LOCK
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', PROGRAM], { env, encoding: 'utf8', timeout: 20_000 })
  expect(result.status, result.stderr).toBe(0)
  const seen = JSON.parse(result.stdout)
  expect(seen.dir).toBe(host)
  expect(seen.lease.startsWith(`${host}|`), seen.lease).toBe(true)
  expect(seen.child).toMatchObject({ status: 0, stdout: 'ran' })
}, 30_000)
