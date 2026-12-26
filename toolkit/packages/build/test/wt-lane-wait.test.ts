import { describe, expect, it } from 'vitest'
// @ts-expect-error ESM runtime fixture
import { deadlineCases, runDeadlineCase } from './helpers/lane-wait-deadline-cases.mjs'
// @ts-expect-error ESM scenario executes the unchanged CLI with virtual host dependencies.
import { runningLane, runWaitScenario } from '../../../test-support/lane-wait-scenario.mjs'

const done = (exit: string, report = 'none', cause = '') => `LANE DONE exit=${exit}${cause} report=${report} log=/host/run.log\n`
const gone = { status: 'gone', worker: 'gone', child: 'gone' }
const terminal = (exit: number) => ({ ...runningLane, state: 'exited', exit })

it('decodes a terminal publication without a worker or log', () => {
  const record = JSON.parse('{"runId":"42-1","state":"exited","workerPid":42,"exit":7,"worktree":"/fixture"}')
  const result = runWaitScenario({ snapshots: [{ record }] })
  expect(result).toMatchObject({ status: 7, stdout: done('7'), stderr: '' })
  expect(result.calls).toContainEqual(['records', '/fixture', 0])
  expect(result.calls.some((call: unknown[]) => call[0] === 'classify')).toBe(false)
})
it('slices CLI argv and prints help without inspecting the host', () => {
  const result = runWaitScenario({ args: ['--help'] })
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('--timeout bounds this waiter only; it does not stop the lane.\n')
  expect(result.stderr).toBe('')
  expect(result.calls).toEqual([])
})

function completed(exit = 7, extra: Record<string, unknown> = {}) {
  return runWaitScenario({ snapshots: [{ record: runningLane }, { record: { ...terminal(exit), ...extra } }] })
}

describe('wt-lane-wait deadline outcomes', () => {
  it.each<{ title: string, status: number, output: string }>(deadlineCases)('$title', (scenario) => {
    expect(runDeadlineCase(scenario)).toEqual({ status: scenario.status, stdout: scenario.output })
  })
})

describe('wt-lane-wait host publication', () => {
  it.each([0, 7, 9, 125, 126, 130, 137, 143, 255])('propagates lane exit %i through the CLI entry', (exit) => {
    const result = completed(exit)
    expect(result).toMatchObject({ status: exit, stdout: done(String(exit)), stderr: '' })
    expect(result.calls).toContainEqual(['wait', 2])
  })

  it('never reads a log body while waiting for host publication', () => {
    const result = completed(7)
    expect(result).toMatchObject({ status: 7, stdout: done('7'), stderr: '' })
    expect(result.calls.filter((call: unknown[]) => call[0] === 'read')).toEqual([['read', '/host/pid', 'utf8']])
  })

  it.each([
    { status: 'gone', worker: 'gone', child: 'gone' },
    { status: 'running', worker: 'running', child: 'running' },
    { status: 'unknown', worker: 'unknown', child: 'unknown' },
  ])('accepts the terminal host record without inspecting $status processes or the worktree', (verdict) => {
    const result = runWaitScenario({ snapshots: [{ record: terminal(137), verdict }] })
    expect(result).toMatchObject({ status: 137, stdout: done('137'), stderr: '' })
    expect(result.calls.some((call: unknown[]) => call[0] === 'classify')).toBe(false)
  })
})

describe('wt-lane-wait publication races', () => {
  it('waits for terminal publication after worker and child exit', () => {
    const result = runWaitScenario({ snapshots: [
      { record: { ...runningLane, state: 'terminating' }, verdict: gone },
      { record: { ...terminal(126), state: 'abandoned' }, verdict: gone },
    ] })
    expect(result).toMatchObject({ status: 126, stdout: done('126'), stderr: '' })
    expect(result.calls).toContainEqual(['wait', 2])
  })

  it('waits briefly for publication after a running record loses its processes', () => {
    const result = runWaitScenario({ snapshots: [{ record: runningLane, verdict: gone }, { record: terminal(7) }] })
    expect(result).toMatchObject({ status: 7, stdout: done('7'), stderr: '' })
  })

  it('reports a dead lane without inventing an exit from its log', () => {
    const result = runWaitScenario({ snapshots: [{ record: runningLane, verdict: gone }] })
    expect(result).toMatchObject({ status: 1, stdout: 'LANE DIED exit=unknown\n', stderr: '' })
    expect(result.calls.filter((call: unknown[]) => call[0] === 'wait')).toHaveLength(5)
  })

  it('rejects log completion after the supervision record disappears', () => {
    const result = runWaitScenario({ snapshots: [{ record: runningLane }, { record: null }] })
    expect(result).toMatchObject({ status: 1, stdout: 'LANE DIED exit=unknown\n', stderr: '' })
  })
})

describe('wt-lane-wait pending states', () => {
  it.each(['terminating', 'launch-failed', 'exited', 'abandoned'])('waits for an exit value on a %s record', (state) => {
    const result = runWaitScenario({ snapshots: [
      { record: { ...runningLane, state } }, { record: terminal(7) },
    ] })
    expect(result).toMatchObject({ status: 7, stdout: done('7'), stderr: '' })
    expect(result.calls).toContainEqual(['wait', 2])
  })
})

describe('wt-lane-wait exact receipts', () => {
  it.each(['linux', 'darwin', 'win32'])('prints the recorded OOM cause on %s', (platform) => {
    const result = runWaitScenario({ platform, snapshots: [{ record: { ...terminal(137), killedBy: { cause: 'kernel-oom', signal: 'SIGKILL' } } }] })
    const cause = platform === 'win32' ? ' cause=unavailable-on-this-platform signal=unavailable' : ' cause=kernel-oom signal=SIGKILL'
    expect(result).toMatchObject({ status: 137, stdout: done('137', 'none', cause), stderr: '' })
  })

  it.each([256, -1])('refuses unsupported integer exit %s without throwing', (exit) => {
    expect(completed(exit)).toMatchObject({ status: 1, stdout: done(String(exit)), stderr: '' })
  })

  it.each([Infinity, '9'.repeat(400), null, 1.5])('refuses non-integer host exit %s', (exit) => {
    expect(completed(0, { exit })).toMatchObject({ status: 1, stdout: 'LANE DIED exit=unknown\n', stderr: '' })
  })
})

describe('wt-lane-wait report metadata', () => {
  it.each([
    { path: '/fixture/.lane/report.md', size: 6, field: '6' },
    { path: '/fixture/.lane/round-report.md', size: 5, field: '5 reportPath=/fixture/.lane/round-report.md' },
    { path: '/fixture/.lane/report.md', size: 0, field: '0' },
  ])('reports exact bytes for $path ($size)', ({ path, size, field }) => {
    const result = runWaitScenario({ snapshots: [{ record: terminal(0) }], report: { status: 'found', path, size } })
    expect(result).toMatchObject({ status: 0, stdout: done('0', field), stderr: '' })
    expect(result.calls).toContainEqual(['report', '/fixture', 1000])
    expect(result.calls).toContainEqual(['stat', path])
  })
})

describe('wt-lane-wait report availability', () => {
  it('names a report older than the run instead of reporting its bytes', () => {
    const result = runWaitScenario({ snapshots: [{ record: terminal(0) }], report: { status: 'none', older: '/fixture/.lane/old-report.md' } })
    expect(result.stdout).toBe(done('0', 'none older=/fixture/.lane/old-report.md'))
  })

  it('preserves an unavailable report verdict', () => {
    const result = runWaitScenario({ snapshots: [{ record: terminal(0) }], report: { status: 'unknown' } })
    expect(result.stdout).toBe(done('0', 'unknown'))
  })

  it.each(['darwin', 'win32'])('accepts unknown portable identity on %s without signaling the lane', (platform) => {
    const verdict = { status: 'unknown', worker: 'unknown', child: 'unknown', reason: 'identity-unreadable' }
    const result = runWaitScenario({ platform, snapshots: [{ record: runningLane, verdict }] })
    expect(result).toMatchObject({ status: 125, stdout: 'WAIT BUDGET ENDED: lane pid 42 liveness unknown (identity-unreadable)\n', stderr: '' })
  })
})
