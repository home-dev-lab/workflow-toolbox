import { appendTo } from '../../../test-support/captured-output.mjs'
import { afterEach, describe, expect, it, vi } from 'vitest'
// @ts-expect-error JS plugin entrypoint
import { dispatch } from '../../../../plugin/bin/lib/crossos-dispatch.mjs'
// @ts-expect-error JS plugin cost policy
import { assertStandardWorkflow, pushRepository } from '../../../../plugin/bin/lib/crossos-cost.mjs'
// @ts-expect-error JS plugin cancellation policy
import { cancelSuperseded } from '../../../../plugin/bin/lib/crossos-supersession.mjs'
// @ts-expect-error shared executable fake scenarios
import { acceptedPushUrls, allowedLabels, allowsStandard, cancelFailureKeepsTheNewRun, cancelFailures, cancelsSuperseded, costCases, costFixture, deletionNeedsNoVisibility } from './helpers/crossos-cost-cases.mjs'
// @ts-expect-error executable gh fixture
import { projectGhJson } from './helpers/gh-json.mjs'
// @ts-expect-error JS plugin run identity policy
import { checkedRunList } from '../../../../plugin/bin/lib/crossos-identity.mjs'

afterEach(() => vi.unstubAllEnvs())

// The scenario module is untyped JavaScript: name the shapes it exports so it.each can resolve its overload.
type Scenario = (run: unknown) => Promise<void>
const scenarios = costCases as [string, Scenario][]
const pushUrls = acceptedPushUrls as string[]
const failures = cancelFailures as [string, Record<string, unknown>][]
const labels = allowedLabels as string[]
const MIXED_CASE_SSH_URL = `ssh://${['git', 'GitHub.COM'].join('@')}:22/Owner/Repo.git`
const UNSUPPORTED_SSH_URL = `ssh://${['git', 'github.com'].join('@')}:2222/owner/repo.git`

describe('cross-OS free dispatch policy', () => {
  it.each(scenarios)('%s', async (_name, run) => { await run(dispatch) })
  it('allows standard runners in every workflow and checks before pushing', async () => { await allowsStandard(dispatch) })
  it.each(pushUrls)('accepts push URL form (row %#)', async (pushUrl) => { await allowsStandard(dispatch, { pushUrl }) })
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
      cancel: appendTo(cancelled), print() {} })
    expect(cancelled).toEqual([])
  })
  it('reports a failed cancellation and moves on to the next candidate', () => {
    const lines: string[] = []; const cancelled: number[] = []
    const second = { ...older, databaseId: 12 }
    cancelSuperseded({ prior: [older, second], current, branch: 'ci/batch', read: (id: number) => (id === 11 ? older : second),
      cancel(id: number) { if (id === 11) throw new Error('already completed'); cancelled.push(id) }, print: appendTo(lines) })
    expect(lines[0]).toBe('CANCEL SKIPPED run=11: already completed')
    expect(cancelled).toEqual([12])
  })
})

it('does not guess when workflow identity is missing', () => {
  const calls: string[] = []
  const row = { databaseId: 11, workflowDatabaseId: 7, event: 'workflow_dispatch', headBranch: 'ci/batch', status: 'in_progress' }
  cancelSuperseded({ prior: [row], current: { ...row, databaseId: 23, workflowDatabaseId: undefined }, branch: 'ci/batch',
    read() { calls.push('read'); return row }, cancel() { calls.push('cancel') }, print() {} })
  expect(calls).toEqual([])
})

it.each(['ghe.example', 'GHE.EXAMPLE'])('refuses GH_HOST=%s before any gh or push call', async (host) => {
  vi.stubEnv('GH_HOST', host)
  const f = costFixture()
  expect(await dispatch(f.argv, f)).toBe(2)
  expect(f.output.join('\n')).toContain(`GH_HOST=${host}`)
  expect(f.calls.filter((args: string[]) => args[0] === 'gh' || args.includes('push'))).toEqual([])
})

it.each(['github.com', 'GITHUB.COM'])('retains a full target with GH_HOST=%s', (host) => {
  vi.stubEnv('GH_HOST', host)
  expect(pushRepository(() => MIXED_CASE_SSH_URL, 'public')).toBe('github.com/Owner/Repo')
})

it('rejects a case-variant GH_HOST environment key as on Windows', () => {
  vi.stubEnv('gh_host', 'enterprise.example')
  expect(() => pushRepository(() => 'https://github.com/owner/repo.git', 'public')).toThrow('enterprise.example')
})

it.each(['https://ghe.example/owner/repo.git', 'C:\\work\\repo.git', UNSUPPORTED_SSH_URL])('refuses an unsupported push URL (row %#)', (url) => {
  expect(() => pushRepository(() => url, 'public')).toThrow('set a single github.com push URL and retry')
})

it('refuses paid workflow_run work on the default branch before pushing', async () => {
  const downstream = { name: 'Followup', on: { workflow_run: { workflows: ['Cross OS'], types: ['completed'] } },
    jobs: { paid: { 'runs-on': 'ubuntu-24.04-16core' } } }
  const f = costFixture({ defaultFiles: { '.github/workflows/followup.yml': JSON.stringify(downstream) } })
  expect(await dispatch(f.argv, f)).toBe(2)
  expect(f.output.join('\n')).toContain('followup.yml: job paid: runs-on ubuntu-24.04-16core')
  expect(f.calls.some((args: string[]) => args.includes('push') || args.includes('workflow'))).toBe(false)
})

// Each case is wrapped: vitest spreads an array case into arguments, which would turn [{}] into {}.
it.each([[{}], [null], [[{}]], [[{ databaseId: 11 }]]])('rejects malformed run-list baseline %j before dispatch', async (beforeList) => {
  const f = costFixture({ beforeList })
  expect(await dispatch(f.argv, f)).toBe(2)
  expect(f.output.join('\n')).toContain('invalid gh run list identity')
  expect(f.calls.some((args: string[]) => args[1] === 'workflow')).toBe(false)
})

it('rejects a later view that changes the identified run id', async () => {
  const f = costFixture({ currentViewResult: { status: 0, stdout: JSON.stringify({ databaseId: 99 }), stderr: '' } })
  expect(await dispatch(f.argv, f)).toBe(2)
  expect(f.output.join('\n')).toContain('run id mismatch: expected 23, received 99')
})

it('gh JSON double projects requested fields and refuses unknown ones', () => {
  const result = { status: 0, stdout: '{"databaseId":23,"headSha":"abc"}', stderr: '' }
  expect(JSON.parse(projectGhJson(['run', 'list', '--json', 'databaseId'], result).stdout)).toEqual({ databaseId: 23 })
  expect(projectGhJson(['run', 'list', '--json', 'madeUp'], result).status).toBe(1)
})

it('cost gh double projects identity fields and refuses unknown JSON fields', () => {
  const f = costFixture({ prior: [{ databaseId: 11, headSha: 'a'.repeat(40) }] })
  const listed = f.io.run('gh', ['run', 'list', '--json', 'databaseId'])
  expect(JSON.parse(listed.stdout)).toEqual([{ databaseId: 11 }])
  expect(f.io.run('gh', ['run', 'list', '--json', 'madeUp']).status).toBe(1)
})

it('cost gh double refuses an undispatchable workflow fixture', () => {
  const f = costFixture({ workflow: { jobs: { build: { 'runs-on': 'ubuntu-latest' } } } })
  expect(f.io.run('gh', ['workflow', 'run', 'cross-os.yml']).status).toBe(1)
})

it.each(['databaseId', 'status', 'conclusion', 'event', 'headBranch', 'headSha', 'workflowDatabaseId', 'displayTitle', 'createdAt', 'url'])('rejects run-list rows missing requested %s', (field) => {
  const row: Record<string, unknown> = { databaseId: 23, status: 'queued', conclusion: null, event: 'workflow_dispatch', headBranch: 'ci/test',
    headSha: 'a'.repeat(40), workflowDatabaseId: 7, displayTitle: '', createdAt: '2026-01-01T00:00:00Z', url: 'https://example.test/run' }
  delete row[field]
  expect(() => checkedRunList([row])).toThrow('invalid gh run list identity')
})

it('correlates the dispatcher to this invocation instead of an unrelated new run', async () => {
  const f = costFixture(); const original = f.io.run
  let dispatched = false; let lists = 0
  f.io.run = (program: string, args: string[]) => {
    const result = original(program, args)
    if (program === 'gh' && args[0] === 'workflow') dispatched = true
    if (program !== 'gh' || args[1] !== 'list' || !dispatched) return result
    const rows = JSON.parse(result.stdout)
    const foreign = { ...rows.at(-1), databaseId: 22, displayTitle: 'concurrent caller' }
    return { ...result, stdout: JSON.stringify(++lists === 1 ? [foreign] : [foreign, ...rows]) }
  }
  expect(await dispatch(f.argv, f), f.output.join('\n')).toBe(0)
  expect(f.output.some((line: string) => line.startsWith('RUN id=23 '))).toBe(true)
  expect(f.output.some((line: string) => line.startsWith('RUN id=22 '))).toBe(false)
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
