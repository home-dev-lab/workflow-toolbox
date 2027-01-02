import { expect, it } from 'vitest'
// @ts-expect-error JavaScript fixture helper
import { cleanupFixtureResources } from '../../../test-support/second-opinion-cleanup.mjs'
import { resolve } from 'node:path'
import { moduleSandbox } from './helpers/module-sandbox.js'
import * as fs from 'node:fs'
// @ts-expect-error shipped JavaScript host module
import { pruneLaneHosts } from '../../../../plugin/bin/lib/host/lane-host-prune.mjs'
// @ts-expect-error shipped JavaScript host module
import { ensureLaneHostDir } from '../../../../plugin/bin/lib/host/lane-host-dir.mjs'
// @ts-expect-error shipped JavaScript module
import { holderIsStale } from '../../../../plugin/bin/lib/suite-lock.mjs'

it('the ordering fixture does not invoke Windows stale discovery for a six-second live holder', () => {
  let calls = 0
  const holder = { pid: process.pid, leaseId: 'ordering-fixture', startedAt: '2027-01-02T12:00:00.000Z' }
  expect(holderIsStale({ held: true, ageMs: 6_000, holder }, { platform: 'win32', insideSandbox: false,
    hostAdapter: { readProcessSnapshot: () => { calls++; return { supported: false, reason: 'slow listing' } } },
  })).toBe(false)
  expect(calls).toBe(0)
})

it('keeps prune fixture identities consistent when native and legacy realpath spellings differ', () => {
  const realpathSync = Object.assign((file: fs.PathLike) => `${fs.realpathSync(file)}-other-spelling`, { native: fs.realpathSync.native })
  const sandbox = moduleSandbox({ 'node:fs': { ...fs, realpathSync } }, { process })
  const cases = sandbox.load(resolve(import.meta.dirname, './helpers/lane-host-prune-cases.mjs'))
  const run = cases.runLookupKeepsAgeCase as (prune: unknown, ensure: unknown) => void
  run(pruneLaneHosts, ensureLaneHostDir)
})

it('waits for signalled fixture processes before removing their folders', async () => {
  let finish: () => void = () => {}; let removed = false
  const stopped = new Promise<void>(resolve => { finish = resolve })
  const cleanup = cleanupFixtureResources({ markers: ['fixture'], roots: ['root'], selfPid: 1,
    list: () => ({ supported: true, processes: [{ pid: 2, command: 'fixture' }] }),
    kill: () => stopped, remove: () => { removed = true },
  })
  expect(removed).toBe(false)
  finish(); await cleanup
  expect(removed).toBe(true)
})

it('uses one Windows repository key for native realpaths with different casing', () => {
  let index = 0
  const realpathSync = Object.assign(() => 'unused', { native: () => ['C:\\Repo\\.git', 'c:\\repo\\.git'][index++] })
  const fs = { statSync: () => ({ isDirectory: () => true }), realpathSync,
    readFileSync: () => { throw Object.assign(Error('absent'), { code: 'ENOENT' }) } }
  const sandbox = moduleSandbox({ '../host/worktree-sweep-io.mjs': fs }, { process })
  const { commonRepository } = sandbox.load(resolve(import.meta.dirname, '../../../../plugin/bin/lib/worktree-sweep/repository.mjs'))
  const key = commonRepository as (file: string, options: { platform: string }) => string
  expect(key('main', { platform: 'win32' })).toBe(key('linked', { platform: 'win32' }))
})

it('removes every available folder and names survivors when discovery fails', async () => {
  const removed: string[] = []
  await expect(cleanupFixtureResources({ markers: ['fixture'], roots: ['free', 'held', 'other'], selfPid: 1,
    list: () => ({ supported: false, reason: 'powershell.exe ETIMEDOUT' }),
    kill: () => { throw Error('must not kill without evidence') },
    remove: (root: string) => { if (root === 'held') throw Error('EPERM'); removed.push(root) },
  })).rejects.toThrow('fixture folder left at held: EPERM')
  expect(removed).toEqual(['free', 'other'])
})

it('continues cleanup after a refused kill and never kills the test process', async () => {
  const killed: number[] = []; const removed: string[] = []
  await expect(cleanupFixtureResources({ markers: ['fixture'], roots: ['root'], selfPid: 1,
    list: () => ({ supported: true, processes: [1, 2, 3].map(pid => ({ pid, command: 'fixture' })) }),
    kill: (pid: number) => { killed.push(pid); if (pid === 2) throw Error('EPERM') },
    remove: (root: string) => removed.push(root),
  })).rejects.toThrow('cannot stop fixture pid 2: EPERM')
  expect(killed).toEqual([2, 3]); expect(removed).toEqual(['root'])
})
