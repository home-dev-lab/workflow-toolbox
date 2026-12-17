import fs from 'node:fs'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'

const root = fileURLToPath(new URL('../../../..', import.meta.url))
const forbidden = () => { throw new Error('unexpected external dependency') }
const runtime = { execPath: '/runtime/node', platform: 'linux', env: {}, cwd: () => root,
  stderr: { write: forbidden } }
const modules = { 'node:fs': fs, 'node:os': { tmpdir }, 'node:assert/strict': assert,
  'node:child_process': { spawn: forbidden }, 'node:timers/promises': { setTimeout: forbidden } }

function parser() {
  return moduleSandbox(modules, { process: runtime, performance, setTimeout, clearTimeout })
    .load(`${root}/plugin/bin/lib/suite-lock-direct-run.mjs`) as {
      runDirectCommand: (spawn: () => Promise<number>, options: unknown) => Promise<number>
    }
}

afterEach(() => vi.useRealTimers())

it('L4: accepts only the closed argv, filename and environment shapes', () => {
  const work = fs.mkdtempSync(join(tmpdir(), 'wt-direct-parser-'))
  try {
    const sandbox = moduleSandbox({ ...modules, 'node:os': { tmpdir: () => work } },
      { process: { ...runtime, cwd: () => work } })
    const scenarios = sandbox.load(`${root}/toolkit/packages/build/test/helpers/suite-lock-direct-scenarios.mjs`)
    const subject = sandbox.load(`${root}/plugin/bin/lib/suite-lock-direct-run.mjs`)
    ;(scenarios.assertParser as (subject: unknown) => void)(subject)
  } finally { fs.rmSync(work, { recursive: true, force: true }) }
})

it('cancels the overrun timer when a direct run ends', async () => {
  vi.useFakeTimers({ now: 1_797_120_000_000, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] })
  const subject = parser()
  const output: string[] = []
  const options = { env: { WT_SUITE_LOCK_DIRECT_WARN_S: '0.05' }, write: (text: string) => output.push(text) }
  expect(await subject.runDirectCommand(async () => 0, options)).toBe(0)
  await vi.advanceTimersByTimeAsync(300)
  expect(output.filter((text) => text.includes('direct run still running after'))).toEqual([])
  const pending = subject.runDirectCommand(() => new Promise((resolve) => setTimeout(() => resolve(0), 300)), options)
  await vi.advanceTimersByTimeAsync(300)
  expect(await pending).toBe(0)
  expect(output.filter((text) => text.includes('direct run still running after'))).toEqual([
    'wt-suite-lock: direct run still running after 0.1 seconds; a run this long belongs in the queue: wt-suite-lock run -- <command> [args...]\n',
  ])
})
