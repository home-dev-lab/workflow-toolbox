// Integration: each case drives real launcher processes (signals, SIGKILL crashes, SIGSTOP, cross-process lock races, a hung real pgrep) because that process behaviour is what it proves.
import { spawn, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { noRunningLanes } from '../../../test-support/lane-counter.js'
import { appendTo } from '../../../test-support/captured-output.mjs'

const roots: string[] = []
const fixture = fileURLToPath(new URL('./fixtures/lane-admission-e2e.mjs', import.meta.url))
// @ts-expect-error runtime .mjs module
const load = () => import('../../../../plugin/bin/lib/host/lane-launch-admission.mjs')
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'lane-admission-'))
  roots.push(root)
  return { root, lockPath: join(root, 'launch-admission.lock') }
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })


it('propagates a launch refusal and non-zero status through a Node script caller', () => {
  const result = spawnSync(process.execPath, [fixture, 'refuse'], { encoding: 'utf8' })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Refused: 16 lanes running, cap 16')
})

it.skipIf(process.platform !== 'linux')('does not claim a foreign run appearing during startup', () => {
  const { root } = setup()
  const result = spawnSync(process.execPath, [fixture, 'foreign-record', root], { encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('foreign startup record: original worker left untouched')
})

it.skipIf(process.platform === 'win32').each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('releases a held claim on %s', async (signal) => {
  const { root, lockPath } = setup()
  const child = spawn(process.execPath, [fixture, 'hold', root], { stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    await once(child.stdout!, 'data')
    expect(existsSync(lockPath)).toBe(true)
    const exited = once(child, 'exit')
    child.kill(signal)
    const [code] = await exited
    expect(code).toBe({ SIGTERM: 143, SIGINT: 130, SIGHUP: 129 }[signal])
    expect(existsSync(lockPath)).toBe(false)
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') }
})

it.skipIf(process.platform === 'win32')('reclaims the claim after an uncatchable launcher crash', async () => {
  const { root, lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  const child = spawn(process.execPath, [fixture, 'hold', root], { stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    await once(child.stdout!, 'data')
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
    expect(existsSync(lockPath)).toBe(true)
    expect(await withLaneLaunchAdmission(() => 0, { lockPath, counter: noRunningLanes })).toBe(0)
    expect(existsSync(lockPath)).toBe(false)
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') }
})

it.skipIf(process.platform !== 'linux')('never tracks or stops a worker it did not spawn, even under the same explicit run id', () => {
  const { root } = setup()
  const result = spawnSync(process.execPath, [fixture, 'foreign-same-run-id', root], { encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('foreign record under the same explicit run id: zero stop calls')
})

// The default counter's pgrep ignores SIGTERM and never answers within its bound: admission must
// report the count as unmeasured, admit, and release the claim, instead of holding it indefinitely.
it.skipIf(process.platform === 'win32')('a hung default counter degrades to NOT MEASURED and releases the claim', async () => {
  const { root, lockPath } = setup()
  const { withLaneLaunchAdmission } = await load()
  writeFileSync(join(root, 'pgrep'), "#!/bin/sh\ntrap '' TERM\nsleep 8\ntrue\n")
  chmodSync(join(root, 'pgrep'), 0o755)
  const messages: string[] = []
  const previousPath = process.env.PATH
  process.env.PATH = `${root}:${previousPath}`
  try {
    const code = await withLaneLaunchAdmission(async (lease: { waitUntilVisible: (readPid: () => null, terminal: () => boolean) => Promise<void> }) => {
      await lease.waitUntilVisible(() => null, () => true)
      return 0
    }, { lockPath, platform: 'linux', warn: appendTo(messages) })
    expect(code).toBe(0)
  } finally { process.env.PATH = previousPath }
  expect(messages).toEqual(['wt-lane: lane count NOT MEASURED: pgrep did not answer in time for "opencode" and was stopped'])
  expect(existsSync(lockPath)).toBe(false)
}, 60_000)

function contender(root: string) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/lane-admission-contender.mjs', import.meta.url)), root], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  const events: string[] = []
  child.on('message', (message) => { events.push(String(message)) })
  const started = new Promise<void>((resolve) => child.on('message', (message) => { if (message === 'started') resolve() }))
  const entered = new Promise<void>((resolve) => child.on('message', (message) => { if (message === 'entered') resolve() }))
  const exited = once(child, 'exit')
  return { child, events, started, entered, exited }
}

it('two real launchers competing for one lock never both admit the sixteenth lane', async () => {
  const { root } = setup()
  writeFileSync(join(root, 'count.json'), JSON.stringify({ state: 'ok', count: 15, pids: [] }))
  const first = contender(root)
  await first.entered
  const second = contender(root)
  try {
    await second.started
    // No visibility is published until a different process has really begun competing.
    first.child.send('visible')
    second.child.send('visible')
    const results = await Promise.all([first.exited, second.exited])
    expect(results.map(([code]) => code).sort(), 'two real processes must never both admit the sixteenth lane').toEqual([0, 1])
    expect(second.events).not.toContain('entered')
  } finally {
    for (const item of [first, second]) if (item.child.exitCode === null && item.child.signalCode === null) item.child.kill('SIGKILL')
    await Promise.all([first.exited, second.exited])
  }
})

it.skipIf(process.platform === 'win32')('reaps a killed waiter claim without breaking its live holder', async () => {
  const { root, lockPath } = setup()
  const { acquireLaneAdmissionLock, releaseLaneLaunchAdmission } = await load()
  writeFileSync(join(root, 'count.json'), JSON.stringify({ state: 'ok', count: 0, pids: [] }))
  const holder = await acquireLaneAdmissionLock(lockPath)
  const waiter = contender(root)
  try {
    await waiter.started
    waiter.child.kill('SIGKILL'); await waiter.exited
    expect(readdirSync(root).filter((name) => name.endsWith('.claim'))).toHaveLength(1)
    await expect(acquireLaneAdmissionLock(lockPath, { waitMs: 0 })).rejects.toThrow('admission lock')
    expect(readFileSync(lockPath, 'utf8')).toContain(holder.owner.token)
    expect(readdirSync(root).filter((name) => name.endsWith('.claim')), 'dead waiter claim must be recovered automatically').toHaveLength(0)
  } finally { releaseLaneLaunchAdmission(holder); if (waiter.child.exitCode === null && waiter.child.signalCode === null) waiter.child.kill('SIGKILL') }
})

it.skipIf(process.platform !== 'linux')('preserves a stopped live owner until it resumes and releases its own lock', async () => {
  const { root, lockPath } = setup()
  const { acquireLaneAdmissionLock, releaseLaneLaunchAdmission } = await load()
  writeFileSync(join(root, 'count.json'), JSON.stringify({ state: 'ok', count: 0, pids: [] }))
  const holder = contender(root)
  try {
    await holder.entered
    const before = readFileSync(lockPath, 'utf8')
    holder.child.kill('SIGSTOP')
    const deadline = Date.now() + 5_000
    const stopped = () => /\) T /.test(readFileSync(`/proc/${holder.child.pid}/stat`, 'utf8'))
    while (!stopped() && Date.now() < deadline) await setImmediate()
    expect(stopped()).toBe(true)
    await expect(acquireLaneAdmissionLock(lockPath, { waitMs: 0 })).rejects.toThrow('admission lock')
    expect(readFileSync(lockPath, 'utf8')).toBe(before)
    holder.child.kill('SIGCONT'); holder.child.send('visible')
    expect((await holder.exited)[0]).toBe(0)
    const next = await acquireLaneAdmissionLock(lockPath)
    releaseLaneLaunchAdmission(next)
  } finally {
    if (holder.child.exitCode === null && holder.child.signalCode === null) { holder.child.kill('SIGCONT'); holder.child.kill('SIGKILL') }
    await holder.exited
  }
})
