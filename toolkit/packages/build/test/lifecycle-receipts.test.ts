import fs, { mkdtempSync, rmSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'

const roots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function outputDir() {
  const root = mkdtempSync(join(tmpdir(), 'wt-launch-output-'))
  roots.push(root)
  const dir = join(root, 'snapshot')
  fs.mkdirSync(dir)
  return { dir, stdoutPath: join(dir, 'launcher.stdout'), stderrPath: join(dir, 'launcher.stderr') }
}

type Output = { code: number; stdout: string; stderr: string }
type SpawnOptions = { shell: boolean; stdio: [string, number, number] }
type ReceiptOptions = { log: string; nonce: string; timeoutMs: number; pollMs: number;
  readAttestation: (file: string) => unknown; readRegularFile: (file: string) => string }
function receipts(spawn: (program: string, args: string[], options: SpawnOptions) => EventEmitter, clock: () => number = () => 1000) {
  const sleeps: number[] = []
  const loaded = moduleSandbox({ 'node:fs': fs, 'node:child_process': { spawn } }, {
    Date: { now: clock }, setTimeout: (callback: () => void, ms: number) => { sleeps.push(ms); queueMicrotask(callback) },
  }).load(join(import.meta.dirname, '../../../../plugin/bin/lib/lifecycle-receipts.mjs'))
  return { sleeps, launch: loaded.launchProcessWithOutput as
    (program: string, args: string[], options: Record<string, unknown>) => Promise<Output>,
  wait: loaded.waitForLaneReceipt as (options: ReceiptOptions) => Promise<unknown> }
}

function launcher(action: (options: SpawnOptions) => void, error?: Error) {
  return (program: string, args: string[], options: SpawnOptions) => {
    expect(program).toBe('fixture-launcher')
    expect(args).toEqual(['fixture-argument'])
    expect(options.shell).toBe(false)
    expect(options.stdio[0]).toBe('ignore')
    expect(options.stdio.slice(1).every(Number.isInteger)).toBe(true)
    const child = new EventEmitter()
    queueMicrotask(() => {
      action(options)
      if (error) child.emit('error', error)
      child.emit('close', 0, null)
    })
    return child
  }
}

describe('launchProcessWithOutput', () => {
  it('returns the launcher output even when its directory was removed before the launcher exited', async () => {
    const { dir, stdoutPath, stderrPath } = outputDir()
    const runtime = receipts(launcher(({ stdio }) => {
      fs.writeSync(stdio[1], 'pid=4242\nrun=1-2\n')
      fs.writeSync(stdio[2], 'note\n')
      fs.rmSync(dir, { recursive: true, force: true })
    }))
    const result = await runtime.launch('fixture-launcher', ['fixture-argument'], { stdoutPath, stderrPath })
    expect(fs.existsSync(dir)).toBe(false)
    expect(result).toEqual({ code: 0, stdout: 'pid=4242\nrun=1-2\n', stderr: 'note\n' })
  }, 15_000)

  it('rejects instead of hanging when the launcher output cannot be read back', async () => {
    const { stdoutPath, stderrPath } = outputDir()
    const failure = Object.assign(new Error('EIO: read failed'), { code: 'EIO' })
    vi.spyOn(fs, 'readSync').mockImplementation(() => { throw failure })
    const runtime = receipts(launcher(({ stdio }) => { fs.writeSync(stdio[1], 'pid=1\n') }))
    await expect(runtime.launch('fixture-launcher', ['fixture-argument'], { stdoutPath, stderrPath })).rejects.toThrow('EIO')
  }, 15_000)

  it.each([
    ['a spawn failure', 'missing-launcher', 'ENOENT'],
    ['a normal exit', null, 'EIO'],
  ] as const)('settles and closes both descriptors when the first close fails after %s', closeFailure, 15_000)
})

async function closeFailure(_label: string, missing: string | null, expected: string) {
  const { stdoutPath, stderrPath } = outputDir()
  const realClose = fs.closeSync
  const closed: number[] = []
  vi.spyOn(fs, 'closeSync').mockImplementation((fd: number) => {
    realClose(fd)
    closed.push(fd)
    if (closed.length === 1) throw Object.assign(new Error('EIO: close failed'), { code: 'EIO' })
  })
  const failure = missing ? Object.assign(new Error('launcher not found'), { code: 'ENOENT' }) : undefined
  const runtime = receipts(launcher(() => {}, failure))
  const outcome = await runtime.launch('fixture-launcher', ['fixture-argument'], { stdoutPath, stderrPath })
    .then(() => 'resolved', (error: Error & { code?: string }) => error.code)
  expect(outcome).toBe(expected)
  expect(closed).toHaveLength(2)
}

describe('waitForLaneReceipt', () => {
  const receipt = { exit: '0' }
  const reads = (content: string) => ({ readAttestation: () => receipt, readRegularFile: () => content })

  it('returns a receipt already on disk even when the deadline passed before the first read', async () => {
    let calls = 0
    const runtime = receipts(() => { throw new Error('unexpected child') }, () => (calls++ === 0 ? 1_000 : 100_000))
    const entry = await runtime.wait({ log: 'lane.log', nonce: 'n1', timeoutMs: 60_000, pollMs: 1, ...reads('LANE_NONCE=n1\nEXIT=0\n') })
    expect(entry).toBe(receipt)
    expect(runtime.sleeps).toEqual([])
  })

  it('still times out when the log never carries the launch nonce', async () => {
    let clock = 0
    const runtime = receipts(() => { throw new Error('unexpected child') }, () => (clock += 30_000))
    const entry = await runtime.wait({ log: 'lane.log', nonce: 'n1', timeoutMs: 60_000, pollMs: 1, ...reads('LANE_NONCE=other\nEXIT=0\n') })
    expect(entry).toBeNull()
    expect(runtime.sleeps).toEqual([1, 1])
  })
})
