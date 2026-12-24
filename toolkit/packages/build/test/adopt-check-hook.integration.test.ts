// Integration: the case's purpose is that the remedy the hook prints runs in a real shell and repairs the file.
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { ACT, cleanupRoots, fixture, makeHookCopy, remedyWord, runHook, specCopy } from './helpers/adopt-check-fixtures.js'

afterEach(cleanupRoots)

describe('adopt-check hook remedy', () => {
  it('offers a runnable per-file stale-head remedy beside flat/nested duplicates', () => {
    const f = fixture('stale-head-static-duplicate')
    const plugin = makeHookCopy()
    const flat = join(f.cfg, 'rules')
    const nested = join(flat, 'wt')
    specCopy(flat, plugin.installer)
    mkdirSync(nested)
    cpSync(join(flat, ACT), join(nested, ACT))
    const specFile = join(plugin.rulesDir, 'wt-task-tracking-at-act.spec.json')
    const spec = JSON.parse(readFileSync(specFile, 'utf8'))
    spec['on-demand'].triggers.push({ kind: 'tool', tool: '^NewTool$' })
    writeFileSync(specFile, JSON.stringify(spec))
    const context = runHook(f.proj, f.env, plugin.hook).context
    const command = `node ${remedyWord(plugin.installer)} --set rules --install --refresh-triggers --file ${remedyWord(ACT)} --dir ${remedyWord(flat)}`
    expect(context).toContain(`${ACT}: DOUBLE-LOAD`)
    expect(context).toContain(command)
    if (process.platform !== 'win32') {
      const result = spawnSync('sh', ['-c', command], { encoding: 'utf8', env: { PATH: process.env.PATH, ...f.env } })
      expect(result.status, result.stdout + result.stderr).toBe(0)
      expect(result.stdout).toContain('TRIGGERS REFRESHED')
    }
  })
})
