// Native memory, canonical symlinks, process families, and PID liveness are operating-system contracts.
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { exerciseExitedChild, exerciseRealFamily } from './helpers/host-family.js'
// @ts-expect-error shipped JavaScript host module
import { createHostAdapter } from '../../../../plugin/bin/lib/host/adapter.mjs'
// @ts-expect-error shipped JavaScript host module
import { cleanupProcessSnapshotOptions } from '../../../../plugin/bin/lib/host/process-snapshot-budget.mjs'

it('reads positive available memory from the production host with a named source', () => {
  const memory = createHostAdapter().readAvailableMemory()
  expect(memory.mib).toBeGreaterThan(0)
  expect(memory.source).toBeTruthy()
  process.stdout.write(`production host memory: platform=${process.platform} mib=${memory.mib} source=${memory.source}\n`)
})

it.skipIf(process.env.WT_HOST_CONTRACT_REAL !== '1')('resolves a native symlinked directory to its canonical target', () => {
  const root = mkdtempSync(join(tmpdir(), 'wt-host-contract-'))
  try {
    const target = join(root, 'target'), link = join(root, 'link')
    mkdirSync(target); symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
    expect(createHostAdapter().resolveCanonicalPath(link)).toEqual({ status: 'resolved', path: realpathSync.native(target) })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it.skipIf(process.env.WT_HOST_CONTRACT_REAL !== '1').each([false, true])('ends a native process family, force=%s', async force => {
  await exerciseRealFamily(createHostAdapter(), force)
}, 30_000)

it.skipIf(process.env.WT_HOST_CONTRACT_REAL !== '1')('observes the test process alive and an exited child gone', async () => {
  const host = createHostAdapter()
  expect(host.readProcessLiveness(process.pid)).toEqual({ status: 'alive' })
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
  await exerciseExitedChild(host, child)
})

it.skipIf(process.env.WT_HOST_CONTRACT_REAL !== '1')('answers native process relationships and a complete process snapshot', () => {
  const host = createHostAdapter()
  const relationships = host.readProcessRelationships()
  expect(relationships.status).toBe('known')
  expect(relationships.processes.find((row: { pid: number }) => row.pid === process.pid)?.parentPid).toBe(process.ppid)
  const snapshot = host.readProcessSnapshot(cleanupProcessSnapshotOptions())
  expect(snapshot.supported, snapshot.reason).toBe(true)
  expect(snapshot.processes.find((row: { pid: number }) => row.pid === process.pid)?.ppid).toBe(process.ppid)
})
