// Integration: real POSIX process-group death and process-exit cleanup are the dependency under test.
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setImmediate } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
// @ts-expect-error Plain ESM test-support script has no TypeScript declarations.
import { createHeldProcesses, spawnHeld, stopHeld } from '../../../test-support/held-processes.mjs'

const FIXTURE = pathToFileURL(join(import.meta.dirname, '../../../test-support/held-processes.mjs')).href
const POSIX = process.platform !== 'win32'
// A wrapper that starts a keepalive grandchild and reports the grandchild's pid: the shape of
// `wt-suite-lock run -- node -e …`, whose child outlives a wrapper killed with SIGKILL.
function wrapperSource(): string {
  return `const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});c.once('spawn',()=>process.stdout.write(String(c.pid)+'\\n'));setInterval(()=>{},1000)`
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH' }
}

// The cap only bounds a hang; every wait below exits on the predicate. Process death of a
// re-parented grandchild has no event this process can await, so it is polled.
async function waitFor(predicate: () => boolean, timeoutMs = 15_000): Promise<boolean> {
  const backstop = AbortSignal.timeout(timeoutMs)
  while (!predicate()) {
    if (backstop.aborted) return false
    await setImmediate()
  }
  return true
}

function wrapper() {
  const child = spawnHeld(process.execPath, ['-e', wrapperSource()], { stdio: ['ignore', 'pipe', 'pipe'] })
  const ready = new Promise<number>((resolve, reject) => {
    let output = ''
    child.once('error', reject)
    child.stdout.on('data', (chunk: Buffer) => {
      output += String(chunk)
      if (output.includes('\n')) resolve(Number(output.trim()))
    })
    child.once('exit', () => { if (!output.includes('\n')) reject(Error('wrapper exited without its grandchild readiness line')) })
  })
  return { child, ready }
}

function registerGroupDeathCases() {
  it('stopHeld kills the grandchild a wrapper started, not only the wrapper', async () => {
    const { child, ready } = wrapper(), grandchild = await ready
    const exited = new Promise((resolve) => child.once('exit', resolve))
    stopHeld(child)
    await exited
    expect(await waitFor(() => !alive(grandchild)), `grandchild ${grandchild} survived stopHeld`).toBe(true)
  })

}

function registerTeardownCases() {
  let leftBehind = 0
  it('leaves a held wrapper running at the end of a test (setup for the next case)', async () => {
    leftBehind = await wrapper().ready
    expect(alive(leftBehind)).toBe(true)
  })

  it('reaps what the previous test left running, in the afterEach of the shared setup', async () => {
    expect(leftBehind).toBeGreaterThan(0)
    expect(await waitFor(() => !alive(leftBehind)), `grandchild ${leftBehind} survived the previous test's teardown`).toBe(true)
  })

  it('reaps held processes when the process that spawned them exits', async () => {
    const script = `import {spawnHeld} from ${JSON.stringify(FIXTURE)};const child=spawnHeld(process.execPath,['-e',${JSON.stringify(wrapperSource())}],{stdio:['ignore','pipe','pipe']});let output='';child.stdout.on('data',chunk=>{output+=chunk;if(output.includes('\\n'))process.stdout.write(output,()=>process.exit(0))});`
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20_000 })
    expect(result.status, result.stderr).toBe(0)
    const grandchild = Number(result.stdout.trim())
    expect(grandchild).toBeGreaterThan(0)
    expect(await waitFor(() => !alive(grandchild)), `grandchild ${grandchild} survived its spawner's exit`).toBe(true)
  }, 45_000)

}

function registerSpawnCases() {
  it('stopHeld is a no-op for a group that is already gone', async () => {
    const child = spawnHeld(process.execPath, ['-e', ''], { stdio: 'ignore' })
    await new Promise((resolve) => child.once('exit', resolve))
    expect(() => stopHeld(child)).not.toThrow()
  })

  it('passes spawn options through, so a caller can still pipe output', async () => {
    const child = spawnHeld(process.execPath, ['-e', 'process.stdout.write("held ok")'], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout!.on('data', (chunk: Buffer) => { out += String(chunk) })
    await new Promise((resolve) => child.once('close', resolve))
    expect(out).toBe('held ok')
  })
}

describe.skipIf(!POSIX)('held test processes (skips: process groups are POSIX-only)', () => {
  registerGroupDeathCases()
  registerTeardownCases()
  registerSpawnCases()
})

it('the omitted factory host launches and reaps through the real adapter', async () => {
  const held = createHeldProcesses()
  const child = held.spawnHeld(process.execPath, ['-e', 'process.stdout.write("factory default"); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'pipe'] })
  const exited = new Promise(resolve => child.once('exit', resolve))
  try {
    const output = await new Promise<string>(resolve => child.stdout.once('data', (chunk: Buffer) => resolve(String(chunk))))
    expect(output).toBe('factory default')
  } finally { held.stopHeld(child); await exited }
  expect(child.signalCode).toBe('SIGKILL')
})
