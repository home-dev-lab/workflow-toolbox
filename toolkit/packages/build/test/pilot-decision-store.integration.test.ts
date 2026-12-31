// Integration: real concurrent node processes and a real SIGKILL are the purpose here — only separate processes can prove that the hard-link claim is atomic across processes and survives a crashed publisher.
import { spawn } from '../../../test-support/bounded-hook-spawn.mjs'
import * as fs from 'node:fs'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fileEvent } from './helpers/file-event.js'
import { childJson, startWhenReady } from './helpers/decision-race.js'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { decidePilotRun, initializePilotDecisionStore, readPilotDecisions, registerPilotDecisionRequest } from '../../../../plugin/bin/lib/host/pilot-decision-store.mjs'

const CLI = fileURLToPath(new URL('../../../../plugin/bin/wt-pilot-runner.mjs', import.meta.url))
const PROCESS = fileURLToPath(new URL('./fixtures/pilot-decision-process.mjs', import.meta.url))

describe('pilot parent decision store', () => {
  it('preserves both decisions from simultaneous CLI processes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-pilot-concurrent-'))
    const file = initializePilotDecisionStore('concurrent', { root })
    registerPilotDecisionRequest(file, { requestId: 'r', criteria: [1, 2], deadline: Date.now() + 60_000 })
    const run = (number: number) => new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, [CLI, 'decide', '--run', 'concurrent', '--request', 'r', '--dod', String(number), '--reading', `answer ${number}`, '--state-root', root])
      child.on('exit', resolve)
    })
    expect(await Promise.all([run(1), run(2)])).toEqual([0, 0])
    expect(readPilotDecisions(file).map((entry: { criterion: number }) => entry.criterion).sort()).toEqual([1, 2])
  })

})

describe('pilot parent decision store', () => {
  it('claims one winner across 16 parent processes and a fallback, fifty times', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-claim-race-'))
    for (let iteration = 0; iteration < (process.env.WT_DECISION_MUTANT ? 1 : 50); iteration++) {
      const runId = `race-${iteration}`
      const file = initializePilotDecisionStore(runId, { root })
      registerPilotDecisionRequest(file, { requestId: runId, criteria: [1], deadline: Date.now() + 120_000 })
      const gate = join(root, `start-${iteration}`)
      const children = Array.from({ length: 17 }, (_, index) => {
        const label = String(index)
        return childJson(spawn(process.execPath, [PROCESS, file, root, runId, index === 16 ? 'fallback' : 'parent', gate, label, process.env.WT_DECISION_MUTANT || '']), label)
      })
      const markersReady = () => Array.from({ length: 17 }, (_, index) => existsSync(`${gate}.${index}.ready`)).every(Boolean)
      const ready = fileEvent(root, markersReady)
      const pause = () => Promise.race([ready.promise, ...children.map(child => child.then(() => {}, () => {}))])
      try { await startWhenReady(markersReady, children, pause, () => writeFileSync(gate, '')) }
      finally { ready.close() }
      const results = await Promise.all(children)
      const winners = results.filter((result) => !result.loser)
      expect(winners, `iteration ${iteration}`).toHaveLength(1)
      const winner = winners[0]!
      expect(results.every((result) => result.source === winner.source), `iteration ${iteration}`).toBe(true)
      expect(fs.readdirSync(join(dirname(file), 'bindings')).filter((name) => name.endsWith('.json'))).toHaveLength(1)
      expect(readPilotDecisions(file).length).toBe(winner.source === 'parent' ? 1 : 0)
      if (winner.source === 'parent') expect(readPilotDecisions(file)[0].reading).toBe(winner.winner)
    }
  }, 300_000)

})

describe('pilot parent decision store', () => {
  it('a crashed publisher leaves only an orphan temp, never a binding to wait on', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-crash-'))
    const file = initializePilotDecisionStore('crash', { root })
    registerPilotDecisionRequest(file, { requestId: 'r', criteria: [1], deadline: Date.now() + 60_000 })
    const ready = join(root, 'ready')
    const child = spawn(process.execPath, [PROCESS, file, root, 'crash', 'ready', ready])
    const readyEvent = fileEvent(root, () => existsSync(ready), { child, description: ready })
    try { await readyEvent.promise } finally { readyEvent.close() }
    child.kill('SIGKILL')
    await new Promise((resolve) => child.on('exit', resolve))
    const start = Date.now()
    decidePilotRun({ runId: 'crash', requestId: 'r', criterion: 1, reading: 'survivor', root })
    expect(Date.now() - start).toBeLessThan(500)
    expect(readPilotDecisions(file)[0].reading).toBe('survivor')
  }, 10_000)
})
