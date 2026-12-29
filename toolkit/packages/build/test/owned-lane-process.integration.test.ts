// Real kernel names and copied-binary execution are the behavior this fixture must provide to process probes.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { defaultFakeLaneCandidates, prepareFakeLane } from './helpers/owned-lane-process.js'

const roots: string[] = [], children: ChildProcess[] = []
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL')
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function scratch() { const root = mkdtempSync(join(tmpdir(), 'owned-lane-integration-')); roots.push(root); return root }
function binary(root: string, name: string, source: string) { const file = join(root, name); writeFileSync(file, source); chmodSync(file, 0o755); return file }
function start(fake: { executable: string, args: string[] }) {
  const child = spawn(fake.executable, fake.args, { stdio: 'ignore' }); children.push(child)
  expect(child.pid).toBeDefined(); return child
}
async function nameAfter(child: ChildProcess, ms: number) {
  await new Promise(resolve => setTimeout(resolve, ms))
  expect(child.exitCode).toBeNull(); expect(child.signalCode).toBeNull()
  if (process.platform !== 'linux') return null
  // The Node fallback renames itself once its script runs, so wait for the name; the test's own limit bounds the wait.
  const read = () => readFileSync(`/proc/${child.pid}/comm`, 'utf8').trim()
  while (read() !== 'opencode') await new Promise(resolve => setTimeout(resolve, 20))
  return read()
}
it.skipIf(process.platform === 'win32')('a refusing copied binary falls back to a live named executable', async () => {
  const root = scratch(), refusing = binary(root, 'multicall', '#!/bin/sh\nexit 1\n')
  const fake = prepareFakeLane(root, 'opencode', [{ source: refusing, args: ['30'], probeArgs: ['0'] }, ...defaultFakeLaneCandidates()])
  expect(fake.executable).toBe(join(root, 'opencode')); expect(fake.source).not.toBe(refusing)
  const child = start(fake), name = await nameAfter(child, 300)
  if (process.platform === 'linux') {
    expect(name).toBe('opencode')
    expect(readFileSync(`/proc/${child.pid}/cmdline`, 'utf8').split('\0')[0]).toBe(fake.executable)
  }
})
it.skipIf(process.platform !== 'linux')('the shell fallback alone gives a live process named opencode', async () => {
  const root = scratch(), shell = defaultFakeLaneCandidates()[1]!
  const fake = prepareFakeLane(root, 'opencode', [shell])
  expect(fake.source).toBe(shell.source)
  expect(await nameAfter(start(fake), 1500)).toBe('opencode')
})
it.skipIf(process.platform !== 'linux')('the default candidates give a live process named opencode', async () => {
  expect(await nameAfter(start(prepareFakeLane(scratch())), 300)).toBe('opencode')
})
it.skipIf(process.platform === 'win32')('the Node fallback remains discoverable when copied system binaries are killed', async () => {
  const root = scratch(), killed = binary(root, 'killed', '#!/bin/sh\nkill -KILL $$\n')
  const candidates = defaultFakeLaneCandidates().map((value, index) => index < 2 ? { ...value, source: killed } : value)
  const fake = prepareFakeLane(root, 'opencode', candidates)
  expect(fake.source).toBe(process.execPath)
  const child = start(fake), name = await nameAfter(child, 300)
  if (process.platform === 'linux') expect(name).toBe('opencode')
  const pgrep = spawnSync('pgrep', ['-x', 'opencode'], { encoding: 'utf8', timeout: 5000 })
  expect(pgrep.stdout.trim().split('\n')).toContain(String(child.pid))
})
