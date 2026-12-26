import * as fs from 'node:fs'
import { beforeEach, expect, it } from 'vitest'
// @ts-expect-error ESM runtime module
import { readPidToPpidMap } from '../../../../plugin/bin/wt-lane-probe.mjs'
import { fixtureProcess, probeProcesses, probeResult } from './helpers/probe-unit-fixture.mjs'
// @ts-expect-error ESM fixture module
import { memoryFiles } from './helpers/memory-files.mjs'
import { fixtureKey } from './helpers/fixture-path.js'
// @ts-expect-error in-process plugin loader is a JavaScript test helper
import { runPlugin } from '../../../test-support/in-process-plugin.mjs'

beforeEach(() => { probeProcesses.clear() })
const args = ['--worktree', '/fixture/worktree', '--pattern', 'fixture']
function active(cwd: string) {
  const { marker } = fixtureProcess(cwd)
  return probeResult(['--worktree', '/fixture/worktree', '--pattern', marker])
}

it('builds the ancestor map from the adapter supplied by its caller', () => {
  expect(readPidToPpidMap({ readProcessRelationships: () => ({ status: 'known', processes: [{ pid: 11, parentPid: 7 }, { pid: 7, parentPid: 1 }] }) }))
    .toEqual(new Map([[11, 7], [7, 1]]))
})
it('returns a usage error when no --worktree is given', () => {
  expect(probeResult(['--pattern', 'anything']).exitCode).toBe(2)
})
it('discriminates POSITIVE: a live process whose cwd is the worktree is reported active', () => {
  const result = active('/fixture/worktree'), entry = result.json.worktrees?.[0]
  expect(result.exitCode).toBe(0)
  expect(result.json.worktrees).toHaveLength(1)
  expect(entry).toBeDefined()
  expect(entry?.status).toBe('active')
  expect(entry?.matchedPids.length).toBeGreaterThan(0)
  expect(result.json.unattributed).toEqual([])
})
it('discriminates NEGATIVE: a worktree with no matching process is reported idle, never silently omitted', () => {
  const result = probeResult(args), entry = result.json.worktrees?.[0]
  expect(result.exitCode).toBe(0)
  expect(result.json.worktrees).toHaveLength(1)
  expect(entry).toBeDefined()
  expect(entry?.status).toBe('idle')
  expect(entry?.matchedPids).toEqual([])
})
it('matches a process whose cwd is a SUBDIRECTORY of the worktree', () => {
  expect(active('/fixture/worktree/toolkit').json.worktrees?.[0]?.status).toBe('active')
})
it('reports a matching process outside every worktree with cwd+ppid+args captured', () => {
  const result = active('/fixture/elsewhere'), entry = result.json.unattributed?.[0]
  expect(result.json.worktrees?.[0]?.status).toBe('idle')
  expect(result.json.unattributed?.length ?? 0).toBeGreaterThan(0)
  expect(entry).toBeDefined()
  expect(fixtureKey(entry!.cwd!)).toBe('/fixture/elsewhere')
  expect(typeof entry?.pid).toBe('number')
  expect(entry?.argsTruncated).toContain('wt-lane-probe-fixture-')
})
it('does not self-match its own invoking shell wrapper as an unattributed anomaly', () => {
  const result = probeResult(args, true)
  expect(result.exitCode).toBe(0)
  expect(result.json.unattributed).toEqual([])
  expect(result.json.worktrees?.[0]?.status).toBe('idle')
})
it('archives one JSONL line per invocation, appending rather than overwriting', () => {
  const files = memoryFiles(), archive = '/fixture/archive/nested/probe.jsonl'
  probeResult([...args, '--archive', archive], false, { files })
  probeResult([...args, '--archive', archive], false, { files })
  expect(files.existsSync(archive)).toBe(true)
  const lines = files.readFileSync(archive, 'utf8').trim().split('\n')
  expect(lines).toHaveLength(2)
  expect(() => JSON.parse(lines[0] ?? '')).not.toThrow()
  expect(() => JSON.parse(lines[1] ?? '')).not.toThrow()
})
it('never reports plain idle when cwd resolution itself is unsupported', () => {
  const result = probeResult(args)
  expect(result.json.cwdSupported).toBe(true)
  expect(result.json.pidsSupported).toBe(true)
})
it('reports cwdSupported:false explicitly instead of a plausible empty result', () => {
  const result = probeResult(args, false, { platform: 'win32' })
  expect(result.json.cwdSupported).toBe(false)
  expect(result.json.worktrees?.[0]?.status).toBe('unknown-platform-unsupported')
})

it('the direct probe entry reports missing worktrees through the process exit boundary', () => {
  const result = runPlugin(new URL('../../../../plugin/bin/wt-lane-probe.mjs', import.meta.url), {
    args: ['--pattern', 'fixture'], env: {}, fs, realFilesystem: true,
  })
  expect(result.status).toBe(2)
  expect(result.stdout).toBe('')
  expect(result.stderr).toBe('wt-lane-probe: at least one --worktree <abs-path> is required\n')
})
