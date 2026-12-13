// Integration proves the real Node CLI activation and host-record adapter without a synthetic process identity.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
// @ts-expect-error ESM host module
import { laneHostDir } from '../../../../plugin/bin/lib/host/lane-host-dir.mjs'

const WAITER = fileURLToPath(new URL('../../../../plugin/bin/wt-lane-wait.mjs', import.meta.url))

it('executes the real entry and returns a terminal record without a worker or log', () => {
  const root = mkdtempSync(join(tmpdir(), 'lane-wait-entry-'))
  const host = laneHostDir(root)
  try {
    const supervision = join(host, 'supervision')
    mkdirSync(supervision, { recursive: true })
    writeFileSync(join(host, 'pid'), '42\n')
    writeFileSync(join(supervision, 'current.json'), JSON.stringify({ version: 1, runId: '42-1' }))
    writeFileSync(join(supervision, '42-1.json'), JSON.stringify({ runId: '42-1', state: 'exited', workerPid: 42, exit: 7, worktree: root }))
    const result = spawnSync(process.execPath, [WAITER, '--dir', root], { encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(7)
    expect(result.stdout).toBe(`LANE DONE exit=7 report=none log=${join(host, 'run.log')}\n`)
    expect(result.stderr).toBe('')
  } finally {
    rmSync(host, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})

it('slices real CLI argv and prints help', () => {
  const result = spawnSync(process.execPath, [WAITER, '--help'], { encoding: 'utf8' })
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('--timeout bounds this waiter only; it does not stop the lane.\n')
  expect(result.stderr).toBe('')
})
