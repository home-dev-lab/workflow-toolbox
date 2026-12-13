import { expect } from 'vitest'
import { constants } from 'node:fs'
import path from 'node:path'
import { inProcessCli } from './in-process-cli.mjs'

export function ownedLaneFixture(outcomes: Array<{ status?: number | null, signal?: string, error?: Error, stderr?: string }>) {
  const calls: unknown[][] = [], files = new Set<string>()
  let index = 0
  const result = inProcessCli(new URL('./owned-lane-process.ts', import.meta.url), { modules: {
    'node:path': path,
    'node:fs': {
      constants,
      realpathSync: (file: string) => { expect(file).toBe('/bin/sh'); return '/fixture/shell' },
      copyFileSync: (source: string, target: string, flag: number) => {
        calls.push(['copy', source, target, flag])
        if (source === '/fixture/missing') throw new Error('ENOENT missing candidate')
        files.add(target)
      },
      chmodSync: (file: string, mode: number) => { expect(files.has(file)).toBe(true); calls.push(['chmod', file, mode]) },
      rmSync: (file: string, options: unknown) => { calls.push(['remove', file, options]); files.delete(file) },
    },
    'node:child_process': { spawnSync: (bin: string, args: string[], options: unknown) => {
      expect(bin).toBe('/fixture/opencode')
      expect(options).toEqual({ encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] })
      calls.push(['probe', bin, args])
      if (index >= outcomes.length) throw new Error('unscripted probe')
      return outcomes[index++]
    } },
  } })
  const prepare = result.exports.prepareFakeLane as (root: string, name?: string, candidates?: unknown[]) => { executable: string, args: string[], source: string }
  return { prepare, calls, files, defaults: result.exports.defaultFakeLaneCandidates }
}
