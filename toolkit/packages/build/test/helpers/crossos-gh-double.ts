import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
// @ts-expect-error JS plugin entrypoint
import { dispatch as liveDispatch } from '../../../../../plugin/bin/lib/crossos-dispatch.mjs'

// The gh side of the cross-OS dispatcher scenarios, shared by the unit file (in-memory Git) and its integration twin
// (real Git and the real pre-push hook). Every non-gh call goes to the io the caller supplies.
export type Gh = { status: number; stdout: string; stderr: string }
export type Run = (program: string, args: string[], opts: { cwd: string }) => Gh
export type DispatchIO = { run: Run; [key: string]: unknown }
export type GhFixture = { dir: string; host: string }

const fixtureDir = join(import.meta.dirname, '../fixtures/crossos-dispatch')
const historicalRunId = 36267006216

const isWorkflowDispatch = (program: string, args: string[]) => program === 'gh' && args[0] === 'workflow'
const historicalToken = (args: string[]) => args.find((arg) => arg.startsWith('wt_dispatch_id='))?.slice('wt_dispatch_id='.length) ?? ''
const isRunJobsApi = (program: string, args: string[]) => program === 'gh' && args[0] === 'api' && args.some((arg) => arg.includes('/actions/runs/'))
const adaptedArgs = (program: string, legacy: string[], args: string[]) => program === 'gh' ? legacy : args
const isPushUrl = (program: string, args: string[]) => program === 'git' && args[0] === 'remote' && args.includes('--push')

// Older scenarios assert legacy argv locally; the round-five cost fixtures assert the full public target.
export function legacyGhArgs(args: string[]) {
  const legacy = args.map((arg) => arg.replace(/^github\.com\//, '').replace('repos/github.com/', 'repos/'))
  const host = legacy.indexOf('--hostname')
  if (host >= 0) legacy.splice(host, 2)
  return legacy
}

function needsHistoricalId(args: string[], value: { databaseId?: number } | null) {
  return args[1] === 'view' && !args.includes('--job') && value && (value.databaseId === undefined || value.databaseId === historicalRunId)
}

function historicalGhIdentity(args: string[], result: Gh, token: string) {
  if (result.status !== 0 || !args.includes('--json')) return result
  let value
  try { value = JSON.parse(result.stdout) } catch { return result }
  if (args[1] === 'list' && Array.isArray(value)) value = value.map((row) => ({
    workflowDatabaseId: 7, conclusion: null, createdAt: '2026-01-01T00:00:00Z', displayTitle: token, ...row }))
  if (needsHistoricalId(args, value)) value.databaseId = Number(args[2])
  // Keep historical job payloads available to the adapter while it converts them to REST pages.
  return { ...result, stdout: JSON.stringify(value) }
}

export function crossosGhDouble(headOf: (cwd: string) => string) {
  function defaultHeadAnswer(program: string, args: string[], cwd: string) {
    if (program !== 'gh' || !args.some((arg) => arg.endsWith('/commits/HEAD'))) return null
    return { status: 0, stdout: JSON.stringify({ sha: headOf(cwd) }), stderr: '' }
  }
  function publicVisibilityIO<T extends DispatchIO>(io: T): T {
    let token = ''
    return { ...io, run(program: string, args: string[], opts: { cwd: string }) {
      if (program === 'gh' && args[0] === 'repo') return { status: 0, stdout: '{"visibility":"PUBLIC"}', stderr: '' }
      const head = defaultHeadAnswer(program, args, opts.cwd)
      if (head) return head
      if (isWorkflowDispatch(program, args)) token = historicalToken(args)
      // The local remote stands in for the GitHub repository every scenario names with --repo-slug owner/repo.
      if (isPushUrl(program, args)) return { status: 0, stdout: 'https://github.com/owner/repo.git\n', stderr: '' }
      const result = io.run(program, adaptedArgs(program, legacyGhArgs(args), args), opts)
      return program === 'gh' ? historicalGhIdentity(args, result, token) : result
    } }
  }
  return { publicVisibilityIO, dispatch: historicalDispatch(publicVisibilityIO), fakeGh: fakeGhFor(publicVisibilityIO) }
}

// The historical scenarios predate the current matrix: adapt their gh view fixture to REST pages while retaining each
// scenario's injected job outcomes.
function historicalDispatch(publicVisibilityIO: <T extends DispatchIO>(io: T) => T) {
  return async (argv: string[], options: { io: DispatchIO; print: (line: string) => void }) => {
    const io = publicVisibilityIO(options.io)
    let lastJobs: Record<string, unknown>[] = []
    let displayFailed = false
    const print = (line: string) => {
      if (io.failEarlyPrintOnce && !displayFailed && line.startsWith('EARLY JOB ')) { displayFailed = true; throw new Error('display unavailable') }
      options.print(line)
    }
    return liveDispatch(argv, { ...options, print, io: { ...io, run(program: string, args: string[], opts: { cwd: string }) {
      if (isRunJobsApi(program, args)) {
        const jobs = lastJobs.map((job, index) => ({ ...job, id: job.databaseId ?? index + 1, completed_at: job.completedAt }))
        return { status: 0, stdout: JSON.stringify({ total_count: jobs.length, jobs }), stderr: '' }
      }
      const result = io.run(program, program === 'gh' && args[0] === 'api' ? legacyGhArgs(args) : args, opts)
      if (program === 'gh' && args[1] === 'view' && !args.includes('--job') && result.status === 0) lastJobs = JSON.parse(result.stdout).jobs ?? []
      return result
    } } }) as Promise<number>
  }
}

// The platform reports the run's own head: the commit whose record names this run id, else the fixture's host commit.
function recordedHead(f: GhFixture, runId: number) {
  const store = join(f.dir, '.git/wt-crossos')
  const owner = existsSync(store) ? readdirSync(store).filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(readFileSync(join(store, name), 'utf8'))).find((record) => record.runId === runId) : undefined
  return (owner?.sha ?? f.host) as string
}

function runView(f: GhFixture, args: string[], conclusion: string, status: string) {
  const sample = JSON.parse(readFileSync(join(fixtureDir, 'sample-run-view.json'), 'utf8'))
  const headSha = recordedHead(f, Number(args[2]))
  return { ...sample, event: 'workflow_dispatch', headBranch: `card/ci-${headSha.slice(0, 12)}`, headSha, status, conclusion, jobs: [
    { databaseId: 42, name: 'matrix (macos-latest)', conclusion },
    { databaseId: 43, name: 'matrix (ubuntu-latest)', conclusion: 'success' },
    { databaseId: 44, name: 'matrix (windows-latest)', conclusion: 'success' },
  ] }
}

function runList(f: GhFixture, dispatched: boolean, status: string) {
  return dispatched ? [{ databaseId: 23, url: 'https://github.com/owner/repo/actions/runs/23', event: 'workflow_dispatch', headBranch: `card/ci-${f.host.slice(0, 12)}`, headSha: f.host, status }] : []
}

function fakeGhFor(publicVisibilityIO: <T extends DispatchIO>(io: T) => T) {
  return <T extends DispatchIO>(f: GhFixture, base: T, conclusion = 'success', status = 'completed') => {
    const calls: string[][] = []
    let dispatched = false
    const gh = (args: string[]): Gh => {
      calls.push(args)
      if (!args.includes('-R') || args[args.indexOf('-R') + 1] !== 'owner/repo') throw new Error('gh must pin -R')
      if (args[0] === 'workflow') { dispatched = true; return { status: 0, stdout: '', stderr: '' } }
      if (args.includes('--job')) return { status: 0, stdout: readFileSync(join(fixtureDir, 'sample-job-log-excerpt.txt'), 'utf8'), stderr: '' }
      const value = args[1] === 'list' ? runList(f, dispatched, status) : runView(f, args, conclusion, status)
      return { status: 0, stdout: JSON.stringify(value), stderr: '' }
    }
    const io = { ...base, run(program: string, args: string[], opts: { cwd: string }) {
      return program === 'gh' ? gh(args) : base.run(program, args, opts)
    }, sleep: async () => {} }
    return { io: publicVisibilityIO(io), calls }
  }
}
