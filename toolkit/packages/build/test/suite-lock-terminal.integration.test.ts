// Integration: SIGKILL recovery and Linux parent-death delivery require real kernel processes and signals.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'
// @ts-expect-error plugin runtime module
import { acquireSuiteLock, releaseSuiteLock } from '../../../../plugin/bin/lib/suite-lock.mjs'

const roots: string[] = []
const children: ChildProcess[] = []
const cli = fileURLToPath(new URL('../../../../plugin/bin/wt-suite-lock.mjs', import.meta.url))
const scratch = () => { const root = mkdtempSync(join(tmpdir(), 'wt-terminal-kernel-')); roots.push(root); return root }
const events = (root: string): Record<string, unknown>[] => readFileSync(join(root, 'journal.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
const ends = (root: string, id: unknown) => events(root).filter(event => event.leaseId === id && ['release', 'abort', 'timeout'].includes(String(event.event)))
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue
    const exited = new Promise(resolve => child.once('exit', resolve))
    child.kill('SIGKILL'); await exited
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

for (const publishedOnly of [false, true]) {
  it.skipIf(process.platform === 'win32')(`records SIGKILL of a holder ${publishedOnly ? 'before grant' : 'after grant'} (POSIX delivery only)`, async () => {
    const root = scratch()
    const url = new URL('../../../../plugin/bin/lib/suite-lock.mjs', import.meta.url).href
    const seam = publishedOnly ? `afterPublish(){process.stdout.write('published');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10000)}` : ''
    const source = `import {acquireSuiteLock} from ${JSON.stringify(url)};await acquireSuiteLock({root:${JSON.stringify(root)},${seam}});process.stdout.write('granted');setInterval(()=>{},1000)`
    const child = spawn(process.execPath, ['--input-type=module', '-e', source])
    children.push(child)
    const exited = new Promise(resolve => child.once('exit', resolve))
    const stage = await new Promise<string>(resolve => child.stdout.once('data', chunk => resolve(String(chunk))))
    expect(stage).toBe(publishedOnly ? 'published' : 'granted')
    const request = events(root).find(event => event.event === 'request')!
    child.kill('SIGKILL'); await exited
    const next = await acquireSuiteLock({ root }); releaseSuiteLock(next)
    expect(ends(root, request.leaseId)).toEqual([expect.objectContaining({ event: 'release', cause: 'reclaimed', proof: 'pid-gone' })])
  })
}

async function until(predicate: () => boolean) {
  const deadline = performance.now() + 30_000
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error('terminal fixture did not become ready')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

it.skipIf(process.platform !== 'linux' || !existsSync('/usr/bin/setpriv'))('records parent-death TERM delivery through setpriv (Linux only)', async () => {
  const root = scratch()
  const holder = await acquireSuiteLock({ root })
  const args = ['--pdeathsig', 'TERM', process.execPath, cli, 'run', '--', process.execPath, '-e', 'process.exit(0)']
  const source = `import{spawn}from'node:child_process';spawn('/usr/bin/setpriv',${JSON.stringify(args)},{stdio:'ignore'});setInterval(()=>{},1000)`
  const parent = spawn(process.execPath, ['--input-type=module', '-e', source], {
    env: sealedPluginCliEnv(root, { WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: '', WT_SUITE_LOCK: '1', WT_SUITE_LOCK_STATIC_LANE: '0' }),
  })
  children.push(parent)
  const exited = new Promise(resolve => parent.once('exit', resolve))
  await until(() => events(root).filter(event => event.event === 'request').length === 2)
  const request = events(root).filter(event => event.event === 'request')[1]!
  try {
    parent.kill('SIGKILL'); await exited
    await until(() => ends(root, request.leaseId).length > 0)
    expect(ends(root, request.leaseId)).toEqual([expect.objectContaining({ event: 'abort', cause: 'signal', signal: 'SIGTERM' })])
  } finally {
    try { process.kill(Number(request.pid), 'SIGKILL') } catch { /* already exited */ }
    releaseSuiteLock(holder)
  }
})

it('two concurrent force-release CLIs produce only one terminal line', async () => {
  const root = scratch()
  const lease = await acquireSuiteLock({ root })
  await Promise.all([1, 2].map(() => new Promise(resolve => {
    const child = spawn(process.execPath, [cli, 'release', '--force'], {
      env: sealedPluginCliEnv(root, { WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LOCK: '1' }), stdio: 'pipe',
    })
    children.push(child)
    child.once('exit', resolve)
  })))
  releaseSuiteLock(lease)
  expect(ends(root, lease.holder.leaseId)).toEqual([expect.objectContaining({ event: 'release', cause: 'force-release' })])
})
