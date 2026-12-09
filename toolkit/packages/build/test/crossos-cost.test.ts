import { describe, expect, it } from 'vitest'
// @ts-expect-error JS plugin entrypoint
import { dispatch } from '../../../../plugin/bin/lib/crossos-dispatch.mjs'
// @ts-expect-error JS plugin cost policy
import { assertStandardWorkflow } from '../../../../plugin/bin/lib/crossos-cost.mjs'
// @ts-expect-error JS plugin cancellation policy
import { cancelSuperseded } from '../../../../plugin/bin/lib/crossos-supersession.mjs'
// @ts-expect-error shared executable fake scenarios
import { acceptedPushUrls, allowedLabels, allowsStandard, cancelFailureKeepsTheNewRun, cancelFailures, cancelsSuperseded, costCases, deletionNeedsNoVisibility } from './helpers/crossos-cost-cases.mjs'

// The scenario module is untyped JavaScript: name the shapes it exports so it.each can resolve its overload.
type Scenario = (run: unknown) => Promise<void>
const scenarios = costCases as [string, Scenario][]
const pushUrls = acceptedPushUrls as string[]
const failures = cancelFailures as [string, Record<string, unknown>][]
const labels = allowedLabels as string[]

describe('cross-OS free dispatch policy', () => {
  it.each(scenarios)('%s', async (_name, run) => { await run(dispatch) })
  it('allows standard runners in every workflow and checks before pushing', async () => { await allowsStandard(dispatch) })
  it.each(pushUrls)('accepts the push URL form %s', async (pushUrl) => { await allowsStandard(dispatch, { pushUrl }) })
  it('cancels only identified older active dispatches on the exact same branch', async () => { await cancelsSuperseded(dispatch) })
  it.each(failures)('keeps the new run when %s', async (_name, failure) => { await cancelFailureKeepsTheNewRun(dispatch, failure) })
  it('deletes the branch without re-reading visibility', async () => { await deletionNeedsNoVisibility(dispatch) })
})

describe('supersession revalidation', () => {
  const current = { databaseId: 23, workflowDatabaseId: 7, event: 'workflow_dispatch', headBranch: 'ci/batch' }
  const older = { ...current, databaseId: 11, status: 'in_progress' }
  it.each([
    { status: 'completed' }, { headBranch: 'ci/other' }, { workflowDatabaseId: 8 }, { databaseId: 12 },
  ])('does not cancel after fresh evidence changes: %j', (change) => {
    const cancelled: number[] = []
    cancelSuperseded({ prior: [older], current, branch: 'ci/batch', read: () => ({ ...older, ...change }),
      cancel: (id: number) => cancelled.push(id), print() {} })
    expect(cancelled).toEqual([])
  })
  it('reports a failed cancellation and moves on to the next candidate', () => {
    const lines: string[] = []; const cancelled: number[] = []
    const second = { ...older, databaseId: 12 }
    cancelSuperseded({ prior: [older, second], current, branch: 'ci/batch', read: (id: number) => (id === 11 ? older : second),
      cancel(id: number) { if (id === 11) throw new Error('already completed'); cancelled.push(id) }, print: (line: string) => lines.push(line) })
    expect(lines[0]).toBe('CANCEL SKIPPED run=11: already completed')
    expect(cancelled).toEqual([12])
  })
  it('does not guess when workflow identity is missing', () => {
    cancelSuperseded({ prior: [older], current: { ...current, workflowDatabaseId: undefined }, branch: 'ci/batch',
      read() { throw new Error('must not read') }, cancel() { throw new Error('must not cancel') }, print() {} })
  })
})

describe('standard runner resolution', () => {
  it.each(labels)('allows documented standard label %s', (label) => {
    expect(() => assertStandardWorkflow(JSON.stringify({ jobs: { test: { 'runs-on': label } } }))).not.toThrow()
  })
  it.each([
    { include: [{ os: 'ubuntu-latest' }, { os: 'windows-latest' }] },
    { os: ['ubuntu-latest', 'macos-14'] },
    { os: ['ubuntu-latest'], include: [{ shard: 2 }, { os: 'macos-15' }] },
  ])('resolves static matrix values %j', (matrix) => {
    const job = { 'runs-on': '${{ matrix.os }}', strategy: { matrix } }
    expect(() => assertStandardWorkflow(JSON.stringify({ jobs: { test: job } }))).not.toThrow()
  })
  it('checks every job and every runner label', () => {
    const jobs = { first: { 'runs-on': 'ubuntu-latest' }, second: { 'runs-on': ['ubuntu-latest', 'self-hosted'] } }
    expect(() => assertStandardWorkflow(JSON.stringify({ jobs }))).toThrow(/second.*self-hosted/)
  })
})
