import { describe, expect, it } from 'vitest'
// @ts-expect-error ESM fixture runs the real entry in a virtual process host.
import { runLoadScenario } from '../../test-support/process-load-scenario.mjs'

describe('process-enumeration load orchestration', () => {
  it('waits for six worker receipts before forwarding the literal command and isolated environment', async () => {
    const result = await runLoadScenario({ code: 0 })
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('process-enumeration-load: ready workers=6 children=6 held_fds=48\n')
    const spawns = result.calls.filter((call: unknown[]) => call[0] === 'spawn')
    expect(spawns.slice(0, 6)).toEqual(Array.from({ length: 6 }, () => [
      'spawn', '/node', ['/harness', '--worker'], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
    ]))
    expect(spawns[6]).toEqual(['spawn', '/command', ['literal & arg'], {
      stdio: 'inherit', env: { ONLY: 'fixture', WT_PROCESS_LOAD_COUNT: '6' },
    }])
    expect(result.calls.filter((call: unknown[]) => call[0] === 'clear')).toEqual(Array.from({ length: 6 }, () => ['clear', 15000]))
    expect(result.calls.filter((call: unknown[]) => call[0] === 'send')).toEqual(Array.from({ length: 6 }, (_, index) => ['send', 100 + index, 'stop']))
  })

  it.each([0, 7, 130, 143, 255])('preserves command status %i', async (code) => {
    expect((await runLoadScenario({ code })).status).toBe(code)
  })

  it.each([
    { signal: 'SIGTERM', status: 1 }, { signal: null, status: 0 },
  ])('maps null command status with $signal to $status', async ({ signal, status }) => {
    expect((await runLoadScenario({ signal })).status).toBe(status)
  })

  it.each([['SIGTERM', 143], ['SIGINT', 130]])('stops every worker before exiting on %s', async (signal, exit) => {
    const result = await runLoadScenario({ code: 0, interrupt: signal })
    expect(result.calls.slice(-1)).toEqual([['exit', exit]])
    expect(result.calls.filter((call: unknown[]) => call[0] === 'send')).toHaveLength(12)
    const escalation = result.timers.filter((timer: { ms: number }) => timer.ms === 1000)
    expect(escalation).toHaveLength(12)
    for (const timer of escalation) timer.callback()
    expect(result.calls.filter((call: unknown[]) => call[0] === 'kill')).toEqual([
      ...Array.from({ length: 6 }, (_, index) => ['kill', -(100 + index), 'SIGKILL']),
      ...Array.from({ length: 6 }, (_, index) => ['kill', -(100 + index), 'SIGKILL']),
    ])
  })
})
