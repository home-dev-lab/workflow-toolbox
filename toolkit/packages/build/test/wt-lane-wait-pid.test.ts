import { describe, expect, it } from 'vitest'
// @ts-expect-error ESM runtime fixture
import { pidCases, runPidCase, runWaiterHelp, WAITER_DOCS } from './helpers/lane-wait-pid-cases.mjs'

interface PidCase {
  title: string; status: number; waits: number; numbers?: number[]; done?: boolean; noDone?: boolean; died?: boolean
  suggest?: number | null; stdout?: RegExp; probes?: number[][]; minProbes?: number; pid?: number
}
interface WaiterRun { status: number; waits: number; stdout: string; stderr: string; probes: number[][] }

function expectRefusalLine(scenario: PidCase, result: WaiterRun): void {
  if (!scenario.numbers) return
  expect.soft(result.stdout, 'a refusal prints no outcome line').toBe('')
  const lines = result.stderr.trim().split('\n')
  expect.soft(lines).toHaveLength(1)
  for (const pid of scenario.numbers) expect.soft(lines[0]).toMatch(new RegExp(`\\b${pid}\\b`))
  if (scenario.suggest === null) expect.soft(lines[0]).not.toMatch(/--pid \d+/)
  else if (scenario.suggest !== undefined) expect.soft(lines[0]).toMatch(new RegExp(`--pid ${scenario.suggest}\\b`))
}

function expectProbes(scenario: PidCase, result: WaiterRun): void {
  if (scenario.probes) expect.soft(result.probes).toEqual(scenario.probes)
  if (scenario.minProbes) {
    expect.soft(result.probes.length).toBeGreaterThanOrEqual(scenario.minProbes)
    for (const probe of result.probes) expect.soft(probe).toEqual([scenario.pid, 0])
  }
}

describe('lane-wait pid validation', () => {
  it.each<PidCase>(pidCases)('$title', (scenario) => {
    const result: WaiterRun = runPidCase(scenario)
    if (scenario.noDone) expect.soft(result.stdout).not.toMatch(/LANE DONE/)
    if (scenario.done) expect.soft(result.stdout).toMatch(/^LANE DONE exit=7\b/)
    if (scenario.died) expect.soft(result.stdout).toMatch(/^LANE DIED exit=unknown/)
    if (scenario.stdout) expect.soft(result.stdout).toMatch(scenario.stdout)
    expectRefusalLine(scenario, result)
    expectProbes(scenario, result)
    expect.soft(result.waits).toBe(scenario.waits)
    expect(result.status).toBe(scenario.status)
  })

  it('usage documents the pid refusal and its own exit status', () => {
    const help: WaiterRun = runWaiterHelp()
    expect(help.status).toBe(0)
    expect(help.stdout).toMatch(/--pid[^\n]*refused[^\n]*exit 3/)
    expect(help.stdout).toMatch(/\b3 pid refused\b/)
  })

  it.each<{ file: string; text: string }>(WAITER_DOCS)('$file documents the pid refusal exit', ({ text }) => {
    expect(text).toMatch(/refused[^.]*exit 3/)
    expect(text).toMatch(/LANE DONE exit=3/)
  })
})
