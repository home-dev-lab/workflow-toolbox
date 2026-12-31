import { appendTo } from '../../../test-support/captured-output.mjs'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parse } from 'yaml'
// @ts-expect-error host adapter is a JS module
import { commandIO } from '../../../../plugin/bin/lib/host/command-io.mjs'
// @ts-expect-error JS plugin entrypoint
import { dispatch as liveDispatch } from '../../../../plugin/bin/lib/crossos-dispatch.mjs'
// @ts-expect-error JS plugin module
import { ciBranchFor, verdictFromEvidence as liveVerdictFromEvidence } from '../../../../plugin/bin/lib/crossos-verdict.mjs'
// @ts-expect-error JS plugin module
import { workflowJobNames } from '../../../../plugin/bin/lib/crossos-evidence.mjs'
import { ancestryFixture } from './helpers/crossos-ancestry-fixture.js'
import { crossosGhDouble } from './helpers/crossos-gh-double.js'
import { gitWorld, worldPush, worldRun, type GitWorld } from './helpers/crossos-git-world.js'

vi.mock('node:fs', async () => {
  const native = await vi.importActual<typeof import('node:fs')>('node:fs')
  const { lotFilesystem } = await import('./helpers/lot-filesystem.js')
  return lotFilesystem(native)
})
vi.mock('node:os', async () => {
  const { hostDirectory } = await import('../../../test-support/host-volume.mjs')
  return { tmpdir: () => hostDirectory('/fixture/tmp') }
})
// The file-wide bound is kept as it was when these cases used real Git fixtures.
vi.setConfig({ testTimeout: 120_000 })

// Real Git, the installed pre-push hook and printed shell recipes are covered by crossos-dispatch.integration.test.ts.
// Here Git is the in-memory world of helpers/crossos-git-world.ts, and the dispatcher's files live in a private
// temporary directory per case.
const root = resolve(import.meta.dirname, '../../../..')
const fixtureDir = join(import.meta.dirname, 'fixtures/crossos-dispatch')
const temporary: string[] = []
const worlds = new Map<string, GitWorld>()
// Windows files have no execute bit, so a case that needs a non-executable file names it here instead of changing its mode.
const withoutExecuteBit = new Set<string>()
const historicalJobs = ['ubuntu-latest', 'windows-latest', 'macos-latest'].map((os) => `matrix (${os})`)
const historicalWindowsJobs = ['matrix (ubuntu-latest)', 'matrix (macos-latest)', 'matrix (windows-latest, 1)', 'matrix (windows-latest, 2)']
// Supply the independently fixed roster of the two historical pure-test fixtures.
// Current-roster regressions call the real verdict directly in crossos-evidence.test.ts.
function verdictFromEvidence(run: unknown, sha: string) {
  const evidence = run as { jobs?: { name?: string }[] } | null | undefined
  const jobs = evidence?.jobs
  const sharded = Array.isArray(jobs) && jobs.some((job) => job.name?.startsWith('matrix (windows-latest,'))
  return liveVerdictFromEvidence(run && typeof run === 'object' ? { ...run, expectedJobs: sharded ? historicalWindowsJobs : historicalJobs } : run, sha)
}
afterEach(() => { worlds.clear(); withoutExecuteBit.clear(); for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }) })
function publicHead(cwd: string) {
  const tracking = worlds.get(cwd)?.state.tracking
  if (!tracking) throw new Error(`no public/main tracking ref in ${cwd}`)
  return tracking
}
const { dispatch, fakeGh: fakeGhWith } = crossosGhDouble(publicHead)

// The dispatcher's io over the in-memory Git: every other program is refused, the clock advances one second per
// read, waits return at once and no process signal handler is installed. Files go to the real filesystem.
function worldIO(world: GitWorld) {
  const git = worldRun(world); let clock = 1_800_000_000_000
  return { ...commandIO, run(program: string, args: string[], opts: { cwd: string }) {
    if (program !== 'git') throw new Error(`unexpected program ${program}`)
    return git(args, opts.cwd)
  }, executable: (file: string) => existsSync(file) && !withoutExecuteBit.has(file), push: worldPush(world), now: () => clock += 1000, sleep: async () => {}, onSignal: () => () => {} }
}
const matrixWorkflow = JSON.stringify({ jobs: { matrix: { 'runs-on': '${{ matrix.os }}', strategy: {
  matrix: { include: ['ubuntu-latest', 'windows-latest', 'macos-latest'].map((os) => ({ os })) },
} } } })
function correlatedWorkflow(source: string) {
  return JSON.stringify({ ...parse(source), 'run-name': '${{ inputs.wt_dispatch_id }}',
    on: { workflow_dispatch: { inputs: { wt_dispatch_id: { type: 'string' } } } } })
}
// The installed guard's hook file: the dispatcher checks it exists, is executable and names the scope check.
function installHook(dir: string, text = '#!/bin/sh\nexec node wt-push-scope-check.mjs "$@"\n') {
  mkdirSync(join(dir, '.git/hooks'), { recursive: true })
  writeFileSync(join(dir, '.git/hooks/pre-push'), text)
}
function fixture(workflowSource = matrixWorkflow) {
  const dir = mkdtempSync(join(tmpdir(), 'crossos-unit-')); temporary.push(dir)
  installHook(dir)
  const world = gitWorld(dir); worlds.set(dir, world)
  const files = { '.github/cross-os-host-layer.json': readFileSync(join(root, '.github/cross-os-host-layer.json'), 'utf8'),
    '.github/workflows/cross-os.yml': correlatedWorkflow(workflowSource), 'README.md': 'base' }
  const base = world.commit(null, files, 'base')
  world.heads.set('develop', base)
  const host = world.commit(base, { ...files, 'plugin/bin/host.mjs': 'host' }, 'host change')
  const docs = world.commit(host, { ...world.filesOf(host), 'README.md': 'docs' }, 'documentation')
  world.heads.set('main', docs)
  return { dir, base, host, docs, world, io: worldIO(world) }
}
type Fixture = ReturnType<typeof fixture>
// The public remote holds main at the base commit and the tracking ref has been fetched.
function publicFixture() {
  const f = fixture()
  f.world.remote.set('refs/heads/main', f.base); f.world.state.tracking = f.base
  return f
}
const fakeGh = (f: Fixture, conclusion?: string, status?: string) => fakeGhWith(f, f.io, conclusion, status)
// The authorization file, relative to the fixture repository, exactly where the dispatcher writes it (<git dir>/wt-push-authorized.json).
const AUTH = '.git/wt-push-authorized.json'
const remoteBranch = (f: Fixture, sha = f.host) => f.world.remote.get(`refs/heads/card/ci-${sha.slice(0, 12)}`) ?? ''
// Setup only: a branch already on the public remote, as a guarded push would have left it.
const publishBranch = (f: Fixture) => f.world.remote.set(`refs/heads/card/ci-${f.host.slice(0, 12)}`, f.host)
function output() { const lines: string[] = []; return { lines, print: appendTo(lines) } }
function loggedGh(f: Fixture, log: string, failingJob = 'matrix (windows-latest)', conclusion = 'failure') {
  const fake = fakeGh(f, conclusion)
  const io = { ...fake.io, run(program: string, args: string[], opts: { cwd: string }) {
    if (program === 'gh' && args.includes('--job')) return { status: 0, stdout: log, stderr: '' }
    const result = fake.io.run(program, args, opts)
    if (program !== 'gh' || args[1] !== 'view') return result
    const run = JSON.parse(result.stdout)
    run.jobs = run.jobs.map((job: { name: string; conclusion: string }) => ({ ...job, conclusion: conclusion === 'failure' && job.name === failingJob ? 'failure' : 'success' }))
    return { ...result, stdout: JSON.stringify(run) }
  } }
  return io
}
// Narrows the authorized commit list to one wrong commit so the guard refuses. The range is matched by
// content, not position: options such as `--end-of-options` may precede it. `state.narrowed` proves it fired.
function narrowedRangeIO(fake: ReturnType<typeof fakeGh>, base: string) {
  const state = { narrowed: 0 }
  const io = { ...fake.io, run(program: string, args: string[], opts: { cwd: string }) {
    if (program !== 'git' || args[0] !== 'rev-list' || !args.some((arg) => arg.startsWith('public/main..'))) return fake.io.run(program, args, opts)
    state.narrowed++
    return { status: 0, stdout: `${base}\n`, stderr: '' }
  } }
  return { io, state }
}
const developCommands = [['decide'], ['run'], ['run', '--dry-run']].map((argv) => ({ command: argv.join(' '), argv }))
function advanceDevelop(f: Fixture, from: string) {
  const tip = f.world.commit(from, f.world.filesOf(from), 'advance develop')
  f.world.heads.set('develop', tip)
  return tip
}
const shellArgument = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

describe('cross-OS recovery path bytes', () => {
  it.each(['ordinary', 'carriage return', 'line feed'])('removes only Git LF from a %s root spelling', async (suffix) => {
    const f = ancestryFixture('host behind'); const out = output()
    const selected = `C:/selected ' $repo; &${suffix === 'carriage return' ? '\r' : suffix === 'line feed' ? '\n' : ''}`
    const io = { ...f.io, run(program: string, args: string[], opts: { cwd: string }) {
      if (program === 'git' && args.includes('--show-toplevel')) return { status: 0, stdout: `${selected}\n`, stderr: '' }
      return f.io.run(program, args, opts)
    } }
    expect(await liveDispatch(['decide', '--repo', f.dir, '--merge', f.host], { io, print: out.print })).toBe(2)
    expect(out.lines.join('\n')).toContain(`git -C ${shellArgument(selected)} worktree add --detach <dir> develop`)
  })
})

describe('cross-OS develop ancestry refusal', () => {
  const cases = developCommands.flatMap((command) => ['host behind', 'docs behind', 'diverged'].map((history) => ({ ...command, history })))
  it.each(cases)('$command refuses $history before dispatch or skip', async ({ argv, history }) => {
    const f = ancestryFixture(history); const out = output()
    const tip = f.tip
    const sha = history === 'docs behind' ? f.docs : f.host
    const code = await liveDispatch([...argv, '--merge', sha, '--repo', f.dir, '--repo-slug', 'owner/repo'], { io: f.io, print: out.print })
    expect(code, 'stale commit must be refused before deciding or dispatching').toBe(2)
    const text = out.lines.join('\n')
    expect(text).toContain(`does not contain current local develop tip ${tip}`)
    expect(text).toContain('worktree add --detach <dir> develop')
    expect(text).toContain('git -C <dir> merge --no-ff <branch>')
    expect(text).toContain('run --repo <dir> --merge HEAD')
    expect(out.lines.at(-1)).toBe('RESULT: error')
    expect(out.lines.some((line) => line.startsWith('DECISION:'))).toBe(false)
    expect(f.calls.map(({ args }) => args)).toHaveLength(6)
  })
  it.each(developCommands)('$command refuses a missing local develop even with a tag and remote refs', async ({ argv }) => {
    const f = ancestryFixture('missing'); const out = output()
    const code = await liveDispatch([...argv, '--merge', f.docs, '--repo', f.dir, '--repo-slug', 'owner/repo'], { io: f.io, print: out.print })
    expect(code, 'missing local develop must refuse').toBe(2)
    expect(out.lines.join('\n')).toContain('cannot resolve local develop ref refs/heads/develop')
    expect(out.lines.join('\n')).toContain('git branch develop <current-develop-tip>')
    expect(out.lines.at(-1)).toBe('RESULT: error')
    expect(f.calls.map(({ args }) => args)).toHaveLength(4)
  })
})

describe('cross-OS develop ancestry acceptance', () => {
  it.each(developCommands.flatMap((command) => ['equal', 'ancestor', 'second parent'].map((history) => ({ ...command, history }))))(
    '$command accepts develop as $history and keeps docs skip behavior', async ({ argv, history }) => {
      const f = ancestryFixture(history, false); const out = output()
      const io = { ...f.io, exists: () => false, mkdirp: () => {}, writeText: () => {} }
      const code = await liveDispatch([...argv, '--merge', f.docs, '--repo', f.dir, '--repo-slug', 'owner/repo'], { io, print: out.print })
      expect(code, out.lines.join('\n')).toBe(0)
      expect(out.lines.at(-1)).toBe('RESULT: skip')
    })
  it('keeps the host dry-run when a preview merge contains the current develop tip', async () => {
    const f = ancestryFixture('second parent'); const out = output()
    expect(await liveDispatch(['run', '--dry-run', '--merge', f.host, '--repo', f.dir, '--repo-slug', 'owner/repo'], { io: f.io, print: out.print }), out.lines.join('\n')).toBe(0)
    expect(out.lines.join('\n')).toContain(`DECISION: run merge=${f.host}`)
    expect(out.lines.at(-1)).toBe('RESULT: dry-run')
    expect(f.calls.map(({ args }) => args)).toHaveLength(9)
  })
})

describe('cross-OS develop ancestry Git errors', () => {
  it('refuses an ancestry check error rather than treating it as an ancestor or a stale tip', async () => {
    const f = ancestryFixture('error'); const out = output(); const io = f.io
    expect(await liveDispatch(['decide', '--merge', f.docs, '--repo', f.dir], { io, print: out.print })).toBe(2)
    expect(out.lines.join('\n')).toContain('cannot verify develop ancestry')
    expect(out.lines.join('\n')).toContain('history unavailable; repair local Git history and retry')
    expect(out.lines.some((line) => line.startsWith('DECISION:'))).toBe(false)
  })
})

describe('option-like child-process values', () => {
  const flags = ['--merge', '--ref', '--base', '--remote', '--workflow', '--repo-slug']
  it.each(flags.flatMap((flag) => ['--help', '-h', '--all', '--'].map((value) => [flag, value])))('%s %s is refused before any child runs', async (flag, value) => {
    const out = output()
    const io = { ...commandIO, run() { throw new Error('child must not run') } }
    expect(await dispatch(['release-check', flag, value], { io, print: out.print })).toBe(2)
    expect(out.lines.join('\n')).toContain(`${flag} must not start with "-"`)
  })
})

type Fake = ReturnType<typeof fakeGh>
type Out = ReturnType<typeof output>
const progressTestName = 'packages/build/test/sdk-pilot-lifecycle-server.test.ts > runner-hosted SDK pilot lifecycle > the shipped launcher keeps ordinary descendants in the terminated lane group [requires POSIX process groups and modes]'
// Step times recover the step. Every line falls in one second shared by three steps: a skipped step, the test step
// that ends there, and a diagnostic step that starts there. The lines belong to the test step, so they stay gating.
const progressSteps = { steps: [
  { name: 'Set up job', conclusion: 'success', started_at: '2026-09-26T19:00:00Z', completed_at: '2026-09-26T19:00:01Z' },
  { name: 'Typecheck', conclusion: 'skipped', started_at: '2026-09-26T19:56:27Z', completed_at: '2026-09-26T19:56:27Z' },
  { name: 'Test (macOS shard 2/2)', conclusion: 'failure', started_at: '2026-09-26T19:56:27Z', completed_at: '2026-09-26T19:56:27Z' },
  { name: 'Diagnose artifact-server fork (Windows)', conclusion: 'success', started_at: '2026-09-26T19:56:27Z', completed_at: '2026-09-26T19:56:30Z' },
] }
function progressJob(databaseId: number, name: string, conclusion: string, completedAt: string) {
  return { databaseId, name, status: conclusion ? 'completed' : 'in_progress', conclusion, completedAt }
}
// GitHub lists jobs in matrix order, not conclusion order: the first poll sees three concluded jobs out of order.
function progressPolls() {
  const early = [progressJob(41, 'matrix (windows-latest, 1)', 'success', '2026-10-02T07:33:34Z'), progressJob(42, 'matrix (ubuntu-latest)', 'failure', '2026-10-02T07:34:24Z'), progressJob(43, 'matrix (macos-latest)', 'success', '2026-10-02T07:34:35Z')]
  const pending = progressJob(44, 'matrix (windows-latest, 2)', '', '')
  return [
    { status: 'in_progress', conclusion: '', jobs: [early[2], early[1], early[0], pending] },
    { status: 'in_progress', conclusion: '', jobs: [early[2], early[1], early[0], pending] },
    { status: 'completed', conclusion: 'failure', jobs: [early[2], early[1], early[0], progressJob(44, 'matrix (windows-latest, 2)', 'success', '2026-10-02T07:38:06Z')] },
  ]
}
type Gh = { status: number; stdout: string; stderr: string }
function progressApi(args: string[], fetches: string[], rawLog: string): Gh {
  fetches.push(`api ${args[1]}`)
  if (args[1] === 'repos/owner/repo/actions/jobs/42') return { status: 0, stdout: JSON.stringify(progressSteps), stderr: '' }
  if (args[1] === 'repos/owner/repo/actions/jobs/42/logs') return { status: 0, stdout: rawLog, stderr: '' }
  return { status: 1, stdout: '', stderr: `unexpected ${args[1]}` }
}
function progressJobLog(args: string[], fetches: string[], log: string, inProgress: boolean): Gh {
  fetches.push(`view ${args[args.indexOf('--job') + 1]}`)
  // As gh 2.45 does: no job log at all while the run is in progress.
  if (inProgress) return { status: 1, stdout: '', stderr: 'run 23 is still in progress; logs will be available when it is complete' }
  return { status: 0, stdout: log, stderr: '' }
}
function progressIo(fake: Fake, out: Out, log: string) {
  // The REST log of the same job: `<timestamp> <text>` lines with no job or step column (GitHub prepends a byte-order mark).
  const rawLog = `\uFEFF${log.split('\n').filter(Boolean).map((line) => line.split('\t').slice(2).join('\t')).join('\n')}\n`
  const polls = progressPolls(); const fetches: string[] = []; let poll = 0
  const run = (program: string, args: string[], opts: { cwd: string }): Gh => {
    if (program === 'gh' && args[0] === 'api') return progressApi(args, fetches, rawLog)
    if (program === 'gh' && args.includes('--job')) return progressJobLog(args, fetches, log, poll < polls.length)
    const result = fake.io.run(program, args, opts)
    if (program !== 'gh' || args[1] !== 'view' || !result.stdout.includes('headSha')) return result
    const state = polls[Math.min(poll++, polls.length - 1)]
    return { ...result, stdout: JSON.stringify({ ...JSON.parse(result.stdout), ...state }) }
  }
  return { io: { ...fake.io, sleep: async () => { out.lines.push('SLEEP') }, run }, fetches }
}
function expectEarlyReportsInConclusionOrder(out: Out, draft: string) {
  const at = (line: string) => { const index = out.lines.indexOf(line); expect(index, `${line}\n---\n${out.lines.join('\n')}`).toBeGreaterThanOrEqual(0); return index }
  // Conclusion order, all printed on the first poll, before any wait for the second Windows shard.
  const ordered = [
    at('EARLY JOB matrix (windows-latest, 1): green (1/4 concluded)'),
    at('EARLY JOB matrix (ubuntu-latest): red conclusion=failure (2/4 concluded)'),
    at(`EARLY TEST matrix (ubuntu-latest) [gating step: Test (macOS shard 2/2)] ${progressTestName}`),
    at('EARLY JOB matrix (macos-latest): green (3/4 concluded)'),
    at('EARLY OS ubuntu: red (matrix (ubuntu-latest))'),
    at(`EARLY CARD DRAFT ubuntu: ${draft}`),
    at('EARLY OS macos: green (matrix (macos-latest))'),
    out.lines.indexOf('SLEEP'),
    // Windows is reported only once its last shard concludes, after the waits.
    at('EARLY JOB matrix (windows-latest, 2): green (4/4 concluded)'),
    at('EARLY OS windows: green (matrix (windows-latest, 1), matrix (windows-latest, 2))'),
    // The final summary is unchanged and reads gh's own log once the run has completed.
    at('JOB matrix (ubuntu-latest): failure'),
    at(`FAILED TEST [gating step: Test (macOS shard 2/2)] ${progressTestName}`),
    out.lines.length - 1,
  ]
  expect(ordered).toEqual([...ordered].sort((x, y) => x - y))
}
async function reportsProgressScenario(f: Fixture) {
  const fake = fakeGh(f); const out = output()
  const { io, fetches } = progressIo(fake, out, readFileSync(join(fixtureDir, 'sample-job-log-excerpt.txt'), 'utf8'))
  expect(await dispatch(['run', '--merge', f.host, '--repo', f.dir, '--repo-slug', 'owner/repo'], { io, print: out.print }), out.lines.join('\n')).toBe(1)
  return { out, fetches }
}

const windowsMixedLog = [
  'matrix (windows-latest)\tTest (Windows)\t2026-09-28T10:00:00Z FAIL packages/build/test/launcher.test.ts > suite > first',
  'matrix (windows-latest)\tTest (Windows)\t2026-09-28T10:00:01Z FAIL packages/build/test/launcher.test.ts > suite > second',
  'matrix (windows-latest)\tDiagnose artifact-server fork (Windows)\t2026-09-28T10:01:00Z FAIL packages/build/test/artifact-server.test.ts > owner decision > timeout',
].join('\n')
function expectWindowsMixedDraft(draft: string) {
  const [blocking, diagnostic] = draft.split('Diagnostic failures (did not block):')
  expect(blocking).toContain('launcher.test.ts > suite > first')
  expect(blocking).toContain('launcher.test.ts > suite > second')
  expect(blocking).not.toContain('artifact-server.test.ts')
  expect(diagnostic).toContain('artifact-server.test.ts > owner decision > timeout')
}
function failingEarlyReportIo(fake: Fake) {
  let polls = 0
  return { ...fake.io, failEarlyPrintOnce: true, writeText(path: string, text: string, exclusive?: boolean) {
    if (path.endsWith('.ubuntu.card.md')) throw new Error('disk full')
    return commandIO.writeText(path, text, exclusive)
  }, run(program: string, args: string[], opts: { cwd: string }) {
    const result = fake.io.run(program, args, opts)
    if (program !== 'gh' || args[1] !== 'view' || args.includes('--job')) return result
    const run = JSON.parse(result.stdout)
    // A first in-progress poll lets the test inject a display failure in the early report.
    if (polls++ === 0) return { ...result, stdout: JSON.stringify({ ...run, status: 'in_progress', conclusion: '' }) }
    // Ubuntu, the first OS reported, fails too, and its early draft cannot be written.
    run.jobs = run.jobs.map((job: { name: string }) => (job.name.includes('ubuntu') ? { ...job, conclusion: 'failure' } : job))
    return { ...result, stdout: JSON.stringify(run) }
  } }
}
function unavailableViewIo(fake: Fake) {
  return { ...fake.io, run(program: string, argv: string[], opts: { cwd: string }) {
    if (program === 'gh' && argv[1] === 'view') return { status: 1, stdout: '', stderr: 'unavailable' }
    return fake.io.run(program, argv, opts)
  } }
}
function completedRunWithJobsIo(fake: Fake, f: Fixture, jobs: unknown[], conclusion = 'success') {
  return { ...fake.io, run(program: string, argv: string[], opts: { cwd: string }) {
    if (program === 'gh' && argv[1] === 'view' && !argv.includes('--job')) return { status: 0, stdout: JSON.stringify({ event: 'workflow_dispatch', headBranch: `card/ci-${f.host.slice(0, 12)}`, headSha: f.host, status: 'completed', conclusion, jobs }), stderr: '' }
    return fake.io.run(program, argv, opts)
  } }
}
// Records the authorization present at each deletion push in the fixture directory `dir`, then pushes through the
// in-memory guard.
function deletionScopeIo(io: Fake['io'], scopes: unknown[], dir: string, push: Fixture['io']['push']) {
  return { ...io, push(args: string[], cwd: string) {
    if (args.includes('--delete')) scopes.push(JSON.parse(readFileSync(join(dir, AUTH), 'utf8')))
    return push(args, cwd)
  } }
}
function timedOutBranchIo(fake: Fake, f: Fixture) {
  const state = { pending: true }; const authAtDelete: unknown[] = []
  let clock = 100000
  const scoped = deletionScopeIo(fake.io, authAtDelete, f.dir, f.io.push)
  const io = { ...scoped, now: () => clock += 1000, run(program: string, args: string[], opts: { cwd: string }) {
    const result = fake.io.run(program, args, opts)
    if (state.pending && program === 'gh' && args[1] === 'view' && !args.includes('--job')) return { ...result, stdout: JSON.stringify({ ...JSON.parse(result.stdout), status: 'in_progress', conclusion: '', jobs: [] }) }
    return result
  } }
  return { io, authAtDelete, state }
}
// Records every gh argv; answers `gh run list` with one new workflow_dispatch row whose databaseId is `id`.
function runListIdIO(f: Fixture, id: unknown) {
  const calls: string[][] = []
  let dispatched = false
  const fake = fakeGh(f)
  const io = { ...fake.io, run(program: string, args: string[], opts: { cwd: string }) {
    if (program === 'gh') calls.push(args)
    if (program === 'gh' && args[0] === 'workflow') dispatched = true
    if (program === 'gh' && args[1] === 'list') return { status: 0, stdout: JSON.stringify(dispatched ? [{ databaseId: id, url: `https://github.com/owner/repo/actions/runs/${String(id)}`, event: 'workflow_dispatch', headBranch: `card/ci-${f.host.slice(0, 12)}`, headSha: f.host, status: 'in_progress' }] : []), stderr: '' }
    return fake.io.run(program, args, opts)
  } }
  return { io, calls }
}
const runArgs = (f: Fixture, ...extra: string[]) => ['run', '--merge', f.host, '--repo', f.dir, '--repo-slug', 'owner/repo', ...extra]
const collectArgs = (f: Fixture, ...extra: string[]) => ['collect', '--merge', f.host, '--repo', f.dir, '--repo-slug', 'owner/repo', ...extra]
const releaseArgs = (f: Fixture, ref = f.docs) => ['release-check', '--repo', f.dir, '--repo-slug', 'owner/repo', '--base', f.base, '--ref', ref]
const storeOf = (f: Fixture) => { const store = join(f.dir, '.git/wt-crossos'); mkdirSync(store, { recursive: true }); return store }
const cardOf = (f: Fixture) => readFileSync(join(f.dir, '.git/wt-crossos', `${f.host}.card.md`), 'utf8')
const recordRun = (f: Fixture, fields: Record<string, unknown>) => writeFileSync(join(storeOf(f), `${f.host}.json`), JSON.stringify({ sha: f.host, runId: 23, ...fields }))
const collectableRecord = { workflow: 'cross-os.yml', url: 'https://github.com/owner/repo/actions/runs/23' }

describe('cross-OS dispatch decisions', () => {
  it('decides host and docs commits from the list in each commit', async () => {
    const f = fixture(); const out = output()
    expect(await dispatch(['decide', '--merge', f.host, '--repo', f.dir], { io: f.io, print: out.print })).toBe(0)
    expect(out.lines.join('\n')).toContain('DECISION: run')
    expect(out.lines.at(-1)).toBe('RESULT: run')
    out.lines.length = 0
    expect(await dispatch(['decide', '--merge', f.docs, '--repo', f.dir], { io: f.io, print: out.print })).toBe(0)
    expect(out.lines.join('\n')).toContain('REASON: none of 1 changed files')
    expect(out.lines.at(-1)).toBe('RESULT: skip')
  })

  it('release-check applies the ref list to commits made before that list existed', async () => {
    const f = fixture(); const out = output(); const { world } = f
    const { '.github/cross-os-host-layer.json': list, ...unlisted } = world.filesOf(f.base)
    const removed = world.commit(f.base, unlisted, 'remove list')
    const old = world.commit(removed, { ...unlisted, 'plugin/bin/host.mjs': 'old host' }, 'old host')
    const ref = world.commit(old, { ...world.filesOf(old), '.github/cross-os-host-layer.json': list! }, 'restore list')
    const code = await dispatch(['release-check', '--repo', f.dir, '--repo-slug', 'owner/repo', '--base', f.base, '--ref', ref], { io: f.io, print: out.print })
    expect(code, out.lines.join('\n')).toBe(0)
    expect(out.lines).toContain(`UNCHECKED ${old} old host`)
  })

  it('keeps push triggers confined to main and release tags, with ref-scoped non-cancelling concurrency', () => {
    const workflow = readFileSync(join(root, '.github/workflows/cross-os.yml'), 'utf8')
    expect(workflow).toContain('branches: [main]')
    expect(workflow).toContain("tags: ['workflow-toolbox--v*']")
    expect(workflow).toContain('group: cross-os-${{ github.ref }}')
    expect(workflow).toContain('cancel-in-progress: false')
    expect(workflow).toContain('names beginning "Diagnose " are diagnostic and never gate the job')
    expect(workflow).toContain('- name: Diagnose artifact-server fork (Windows)')
  })
})

describe('cross-OS dispatch failed-test extraction', () => {
  it('parses a colored prefix before the last log tab', async () => {
    const f = publicFixture(); const fake = fakeGh(f, 'failure'); const out = output()
    const io = { ...fake.io, run(program: string, args: string[], opts: { cwd: string }) {
      if (program === 'gh' && args.includes('--job')) return { status: 0, stdout: "job\t\u001b[31mstep\u001b[0m\t2026-09-28T10:00:00Z FAIL packages/build/test/example.test.ts > suite > case", stderr: '' }
      return fake.io.run(program, args, opts)
    } }
    expect(await dispatch(runArgs(f), { io, print: out.print })).toBe(1)
    expect(out.lines).toContain('FAILED TEST [gating step: step] packages/build/test/example.test.ts > suite > case')
  })

  it('labels Windows gating tests as blockers and a diagnostic-only test as non-blocking', async () => {
    const f = publicFixture(); const out = output()
    expect(await dispatch(runArgs(f), { io: loggedGh(f, windowsMixedLog), print: out.print })).toBe(1)
    expect(out.lines.filter((line) => line.startsWith('FAILED TEST [gating'))).toEqual([
      'FAILED TEST [gating step: Test (Windows)] packages/build/test/launcher.test.ts > suite > first',
      'FAILED TEST [gating step: Test (Windows)] packages/build/test/launcher.test.ts > suite > second',
    ])
    expect(out.lines).toContain('DIAGNOSTIC FAILURES (did not block): matrix (windows-latest)')
    expect(out.lines).toContain('FAILED TEST [diagnostic step: Diagnose artifact-server fork (Windows)] packages/build/test/artifact-server.test.ts > owner decision > timeout')
    const blocker = out.lines.find((line) => line.startsWith('BLOCKER:'))
    expect(blocker).toContain('launcher.test.ts > suite > first')
    expect(blocker).toContain('launcher.test.ts > suite > second')
    expect(blocker).not.toContain('artifact-server')
    expectWindowsMixedDraft(cardOf(f))
    expect(out.lines.at(-1)).toBe('RESULT: red')
  })
})

describe('cross-OS dispatch tabs in test names', () => {
  it('keeps tabs inside a gating test name in the blocker and card', async () => {
    const f = publicFixture(); const out = output()
    const test = 'packages/build/test/launcher.test.ts > suite > accepts\ttabs'
    const log = `matrix (windows-latest)\tTest (Windows)\t2026-09-28T10:00:00Z FAIL ${test}`
    expect(await dispatch(runArgs(f), { io: loggedGh(f, log), print: out.print })).toBe(1)
    expect(out.lines).toContain(`FAILED TEST [gating step: Test (Windows)] ${test}`)
    expect(out.lines.find((line) => line.startsWith('BLOCKER:'))).toContain(test)
    expect(out.lines.some((line) => line.startsWith('FAILED TEST (none extracted'))).toBe(false)
    expect(cardOf(f)).toContain(`- ${test} (gating step: Test (Windows))`)
  })

  it('keeps tabs inside a diagnostic test name out of the blocker', async () => {
    const f = publicFixture(); const out = output()
    const test = 'packages/build/test/artifact-server.test.ts > suite > accepts\ttabs'
    const log = `matrix (windows-latest)\tDiagnose artifact-server fork (Windows)\t2026-09-28T10:00:00Z FAIL ${test}`
    expect(await dispatch(runArgs(f), { io: loggedGh(f, log), print: out.print })).toBe(1)
    expect(out.lines).toContain(`FAILED TEST [diagnostic step: Diagnose artifact-server fork (Windows)] ${test}`)
    expect(out.lines.find((line) => line.startsWith('BLOCKER:'))).not.toContain(test)
    expect(cardOf(f)).toContain(`- ${test} (diagnostic step: Diagnose artifact-server fork (Windows))`)
  })

  it('fails closed when a prefixless failure contains tabs that look like a diagnostic step', async () => {
    const f = publicFixture(); const out = output()
    const test = 'packages/build/test/launcher.test.ts > suite > case'
    const log = `runner output\tDiagnose injected\tFAIL ${test}`
    expect(await dispatch(runArgs(f), { io: loggedGh(f, log), print: out.print })).toBe(1)
    expect(out.lines).toContain(`FAILED TEST [gating step: (unknown step)] ${test}`)
    expect(out.lines.find((line) => line.startsWith('BLOCKER:'))).toContain(test)
    expect(cardOf(f)).toContain(`- ${test} (gating step: (unknown step))`)
  })
})

const diagnosticLog = 'matrix (windows-latest)\tDiagnose artifact-server fork (Windows)\t2026-09-28T10:00:00Z FAIL packages/build/test/artifact-server.test.ts > suite > case'
describe('cross-OS dispatch gating and diagnostic steps', () => {
  it('keeps continue-on-error macOS shard tests blocking when shard results fail the job', async () => {
    const f = publicFixture(); const out = output()
    const log = readFileSync(join(fixtureDir, 'sample-job-log-excerpt.txt'), 'utf8')
    expect(await dispatch(runArgs(f), { io: loggedGh(f, log, 'matrix (macos-latest)'), print: out.print })).toBe(1)
    expect(out.lines).toContain(`FAILED TEST [gating step: Test (macOS shard 2/2)] ${progressTestName}`)
    expect(out.lines.at(-1)).toBe('RESULT: red')
    // Windows worst 12115 ms on cross-os runs 36967768077/36971793287/36974201587; budget about 2.5x (was 20000 ms).
  }, 31_000)

  it('fails closed on an unknown step and retains the no-gating-test fallback for diagnostic-only logs', async () => {
    const f = publicFixture(); const out = output()
    const unknown = 'matrix (windows-latest)\tNew test step\t2026-09-28T10:00:00Z FAIL packages/build/test/new.test.ts > suite > case'
    expect(await dispatch(runArgs(f), { io: loggedGh(f, unknown), print: out.print })).toBe(1)
    expect(out.lines).toContain('FAILED TEST [gating step: New test step] packages/build/test/new.test.ts > suite > case')
    out.lines.length = 0
    expect(await dispatch(runArgs(f), { io: loggedGh(f, diagnosticLog), print: out.print })).toBe(1)
    expect(out.lines).toContain('FAILED TEST (none extracted — read https://github.com/owner/repo/actions/runs/23/job/44)')
    expect(out.lines.filter((line) => line.startsWith('FAILED TEST [gating'))).toEqual([])
    expect(out.lines).toContain('FAILED TEST [diagnostic step: Diagnose artifact-server fork (Windows)] packages/build/test/artifact-server.test.ts > suite > case')
    expect(cardOf(f)).toContain('Blocking failed tests (gating steps):\n- None extracted; read the failed job logs.')
  })

  it('keeps a successful job green despite a diagnostic-step failure in its log', async () => {
    const f = publicFixture(); const out = output()
    const io = loggedGh(f, diagnosticLog, 'matrix (windows-latest)', 'success')
    expect(await dispatch(runArgs(f), { io, print: out.print })).toBe(0)
    expect(out.lines).toContain('DIAGNOSTIC FAILURES (did not block): matrix (windows-latest)')
    expect(out.lines).toContain('FAILED TEST [diagnostic step: Diagnose artifact-server fork (Windows)] packages/build/test/artifact-server.test.ts > suite > case')
    expect(out.lines.at(-1)).toBe('RESULT: green')
    expect(out.lines.some((line) => line.startsWith('BLOCKER:'))).toBe(false)
    expect(existsSync(join(f.dir, '.git/wt-crossos', `${f.host}.card.md`))).toBe(false)
  })
})

describe('cross-OS dispatch run identity and branch lifetime', () => {
  it('rejects mismatched evidence and multiple new dispatches and deletes their branches', async () => {
    for (const kind of ['headSha', 'multiple']) {
      const f = publicFixture(); const fake = fakeGh(f); const out = output()
      const io = { ...fake.io, run(program: string, args: string[], opts: { cwd: string }) {
        const result = fake.io.run(program, args, opts)
        if (program !== 'gh' || args[1] !== 'list' || !JSON.parse(result.stdout).length) return result
        const runs = JSON.parse(result.stdout)
        if (kind === 'headSha') runs[0].headSha = f.docs
        else runs.push({ ...runs[0], databaseId: 24 })
        return { ...result, stdout: JSON.stringify(runs) }
      } }
      expect(await dispatch(runArgs(f), { io, print: out.print }), out.lines.join('\n')).toBe(3)
      expect(out.lines.at(-1)).toBe('RESULT: mismatch')
      expect(remoteBranch(f)).toBe('')
    }
  })

  it('retains a timed-out branch for collect, then deletes it with deletion-only authorization', async () => {
    const f = publicFixture(); const out = output()
    const { io, authAtDelete, state } = timedOutBranchIo(fakeGh(f), f)
    expect(await dispatch(runArgs(f, '--timeout-min', '0.000001'), { io, print: out.print })).toBe(4)
    expect(JSON.parse(readFileSync(join(f.dir, '.git/wt-crossos', `${f.host}.json`), 'utf8')).status).toBe('timed_out')
    expect(remoteBranch(f)).not.toBe('')
    state.pending = false
    expect(await dispatch(collectArgs(f), { io, print: out.print })).toBe(0)
    expect(authAtDelete).toEqual([{ maxCount: 0 }])
    expect(existsSync(join(f.dir, AUTH))).toBe(false)
    expect(remoteBranch(f)).toBe('')
  })

  it('deletes a successful run with maxCount zero and removes its authorization', async () => {
    const f = publicFixture(); const deletionScopes: unknown[] = []
    const io = deletionScopeIo(fakeGh(f).io, deletionScopes, f.dir, f.io.push)
    const out = output()
    expect(await dispatch(runArgs(f), { io, print: out.print })).toBe(0)
    expect(deletionScopes).toEqual([{ maxCount: 0 }])
    expect(existsSync(join(f.dir, AUTH))).toBe(false)
    expect(remoteBranch(f)).toBe('')
  })
})

describe('cross-OS dispatch push guard receipt and authorization', () => {
  it('refuses a push whose hook exited 0 without the scope-check receipt, and removes the branch it created', async () => {
    const f = publicFixture(); const out = output()
    // A hook that names the guard but never runs it: the push succeeds, so only the receipt can tell.
    installHook(f.dir, '#!/bin/sh\n# wt-push-scope-check is not called here\nexit 0\n'); f.world.state.receipt = false
    expect(await dispatch(runArgs(f), { io: fakeGh(f).io, print: out.print })).toBe(2)
    expect(out.lines.join('\n')).toContain('guard did not run')
    expect(out.lines.at(-1)).toBe('RESULT: error')
    expect(remoteBranch(f)).toBe('')
    expect(existsSync(join(f.dir, AUTH))).toBe(false)
  })

  it('refuses to delete a branch outside the generated CI namespace', async () => {
    const f = publicFixture()
    recordRun(f, { branch: 'main', url: 'https://example.test/run/23' })
    const out = output()
    expect(await dispatch(collectArgs(f), { io: fakeGh(f).io, print: out.print })).toBe(2)
    expect(out.lines.join('\n')).toContain('refusing branch deletion: main')
  })

  it('removes its authorization after the hook refuses a push', async () => {
    const f = publicFixture(); const out = output()
    const { io, state } = narrowedRangeIO(fakeGh(f), f.base)
    expect(await dispatch(runArgs(f), { io, print: out.print })).toBe(2)
    expect(state.narrowed).toBe(1)
    expect(out.lines.join('\n')).toContain('git push public')
    expect(existsSync(join(f.dir, AUTH))).toBe(false)
  })

  it('refuses an existing authorization with its metadata and does not remove it', async () => {
    const f = publicFixture(); const { io } = fakeGh(f); const out = output()
    const path = join(f.dir, AUTH)
    writeFileSync(path, JSON.stringify({ commits: [f.base, f.host] }))
    expect(await dispatch(runArgs(f), { io, print: out.print })).toBe(2)
    expect(out.lines.join('\n')).toContain('already-on-public/main=1')
    expect(out.lines.join('\n')).toContain(`rm '${path}'`)
    expect(readFileSync(path, 'utf8')).toContain(f.host)
  })
})

describe('cross-OS dispatch pre-push hook file', () => {
  it.each(['missing', 'not executable', 'not the scope guard'])('refuses before any push when the hook is %s', async (kind) => {
    const f = publicFixture(); const out = output(); const hook = join(f.dir, '.git/hooks/pre-push')
    if (kind === 'missing') rmSync(hook)
    if (kind === 'not executable') withoutExecuteBit.add(hook)
    if (kind === 'not the scope guard') installHook(f.dir, '#!/bin/sh\nexit 0\n')
    expect(await dispatch(runArgs(f), { io: fakeGh(f).io, print: out.print })).toBe(2)
    expect(out.lines).toContain(`ERROR: pre-push scope guard missing or not executable at ${hook}`)
    expect(out.lines.at(-1)).toBe('RESULT: error')
    expect(f.world.pushes).toEqual([])
    expect(existsSync(join(f.dir, AUTH))).toBe(false)
  })
})

describe('cross-OS dispatch host adapter', () => {
  it('reads the execute bit of a file, or its presence on Windows, where files have no such bit', () => {
    const dir = mkdtempSync(join(tmpdir(), 'crossos-unit-')); temporary.push(dir)
    const file = join(dir, 'pre-push'); writeFileSync(file, '#!/bin/sh\n')
    chmodSync(file, 0o644)
    expect(commandIO.executable(file)).toBe(process.platform === 'win32')
    chmodSync(file, 0o755)
    expect(commandIO.executable(file)).toBe(true)
    expect(commandIO.executable(join(dir, 'missing'))).toBe(false)
  })
})

describe('cross-OS dispatch early reports', () => {
  it('reports each job and each OS as it concludes, before the slowest Windows shard, and keeps the final result', async () => {
    const f = publicFixture()
    const { out, fetches } = await reportsProgressScenario(f)
    const draft = join(f.dir, '.git/wt-crossos', `${f.host}.ubuntu.card.md`)
    expectEarlyReportsInConclusionOrder(out, draft)
    expect(out.lines.filter((line) => line.startsWith('EARLY OS ')).length).toBe(3)
    expect(readFileSync(draft, 'utf8')).toContain(progressTestName)
    expect(existsSync(join(f.dir, '.git/wt-crossos', `${f.host}.macos.card.md`))).toBe(false)
    expect(fetches).toEqual(['api repos/owner/repo/actions/jobs/42', 'api repos/owner/repo/actions/jobs/42/logs', 'view 42'])
    expect(out.lines.join('\n')).toContain(`BLOCKER: host-layer merge ${f.host} is red on cross-os run 23; gating failed tests: ${progressTestName} [Test (macOS shard 2/2)]`)
    expect(out.lines.at(-1)).toBe('RESULT: red')
  })

  it('keeps the verdict and deletes the branch when an early report fails', async () => {
    const f = publicFixture(); const out = output()
    const io = failingEarlyReportIo(fakeGh(f, 'failure'))
    expect(await dispatch(runArgs(f), { io, print: out.print }), out.lines.join('\n')).toBe(1)
    expect(out.lines.filter((line) => line.startsWith('EARLY REPORT UNAVAILABLE: '))).toHaveLength(1)
    expect(out.lines).toContain('EARLY REPORT UNAVAILABLE ubuntu: disk full')
    // One OS that cannot be reported never stops the others.
    expect(out.lines).toContain('EARLY OS windows: green (matrix (windows-latest))')
    expect(out.lines).toContain('EARLY OS macos: red (matrix (macos-latest))')
    expect(existsSync(join(f.dir, '.git/wt-crossos', `${f.host}.macos.card.md`))).toBe(true)
    expect(out.lines.join('\n')).toContain('BLOCKER: host-layer merge')
    expect(out.lines.at(-1)).toBe('RESULT: red')
    expect(remoteBranch(f)).toBe('')
  })
})

const writeRecord = (store: string) => (sha: string, runId: number, conclusion: string) =>
  writeFileSync(join(store, `${sha}.json`), JSON.stringify({ sha, runId, workflow: 'cross-os.yml', status: 'completed', conclusion }))
describe('cross-OS dispatch release verdicts', () => {
  it('marks an unfinished newest recorded host commit pending, and a later success supersedes a red', async () => {
    const f = publicFixture(); const out = output()
    recordRun(f, { workflow: 'cross-os.yml', status: 'in_progress' })
    const fake = fakeGh(f, 'failure', 'completed')
    expect(await dispatch(releaseArgs(f), { io: fake.io, print: out.print })).toBe(1)
    expect(out.lines.at(-1)).toBe('RESULT: red run=23')
    out.lines.length = 0
    expect(await dispatch(releaseArgs(f), { io: fakeGh(f, '', 'in_progress').io, print: out.print })).toBe(5)
    expect(out.lines.at(-1)).toBe('RESULT: pending run=23')
    out.lines.length = 0
    rmSync(join(storeOf(f), `${f.host}.json`))
    expect(await dispatch(releaseArgs(f), { io: fake.io, print: out.print })).toBe(0)
    expect(out.lines).toContain(`UNCHECKED ${f.host} host change`)
    expect(out.lines.at(-1)).toContain('RESULT: unchecked')
  })

  it('uses the newest host-layer run as the release verdict, regardless of an older green or red', async () => {
    const f = publicFixture(); const out = output(); const record = writeRecord(storeOf(f))
    const latest = f.world.commit(f.docs, { ...f.world.filesOf(f.docs), 'plugin/bin/host.mjs': 'second host change' }, 'second host change')
    record(f.host, 10, 'success'); record(latest, 11, 'failure')
    expect(await dispatch(releaseArgs(f, latest), { io: fakeGh(f, 'failure').io, print: out.print })).toBe(1)
    expect(out.lines.at(-1)).toBe('RESULT: red run=11')
    out.lines.length = 0
    record(f.host, 10, 'failure'); record(latest, 11, 'success')
    expect(await dispatch(releaseArgs(f, latest), { io: fakeGh(f).io, print: out.print })).toBe(0)
    expect(out.lines.at(-1)).toBe('RESULT: green run=11')
  })

  it('ignores a verdict recorded for another workflow', async () => {
    const f = publicFixture()
    recordRun(f, { workflow: 'other.yml' })
    const out = output()
    expect(await dispatch(releaseArgs(f), { io: fakeGh(f).io, print: out.print })).toBe(0)
    expect(out.lines.at(-1)).toContain('RESULT: unchecked')
  })
})

describe('cross-OS dispatch remotes and dry-runs', () => {
  it('refuses a non-public remote before pushing even when it points to the public repository', async () => {
    const f = publicFixture(); const out = output()
    expect(await dispatch(runArgs(f, '--remote', 'other'), { io: fakeGh(f).io, print: out.print })).toBe(2)
    expect(f.world.pushes).toEqual([])
    expect(f.world.calls).toEqual([])
    expect(out.lines.join('\n')).toContain('only public')
  })

  it('refuses collection through a non-public remote without deleting a branch', async () => {
    const f = publicFixture(); const out = output()
    expect(await dispatch(collectArgs(f, '--remote', 'other'), { io: fakeGh(f).io, print: out.print })).toBe(2)
    expect(f.world.pushes).toEqual([])
    expect(out.lines.join('\n')).toContain('only public')
  })

  it('never creates a record for a dry-run when none exists', async () => {
    const f = publicFixture(); const out = output()
    expect(await dispatch(runArgs(f, '--dry-run'), { io: fakeGh(f).io, print: out.print })).toBe(0)
    expect(existsSync(join(f.dir, '.git/wt-crossos', `${f.host}.json`))).toBe(false)
  })

  it('does not overwrite run evidence on skip or dry-run', async () => {
    const f = publicFixture(); const store = storeOf(f)
    for (const [sha, flags] of [[f.docs, []], [f.host, ['--dry-run']]] as const) {
      const path = join(store, `${sha}.json`); writeFileSync(path, JSON.stringify({ sha, runId: 23 }))
      expect(await dispatch(['run', '--merge', sha, '--repo', f.dir, '--repo-slug', 'owner/repo', ...flags], { io: fakeGh(f).io, print: output().print })).toBe(0)
      expect(JSON.parse(readFileSync(path, 'utf8')).runId).toBe(23)
    }
  })
})

const incompleteJobs: Array<[string, unknown[]]> = [
  ['empty jobs', []],
  ['missing windows', [{ name: 'ubuntu', conclusion: 'success' }, { name: 'macos', conclusion: 'success' }]],
  ['skipped job', [{ name: 'ubuntu', conclusion: 'success' }, { name: 'macos', conclusion: 'success' }, { name: 'windows', conclusion: 'skipped' }]],
]
const oneFailedJob = [
  { name: 'matrix (ubuntu-latest)', conclusion: 'success' },
  { name: 'matrix (windows-latest)', conclusion: 'failure' },
  { name: 'matrix (macos-latest)', conclusion: 'success' },
]
describe('cross-OS dispatch matrix completeness', () => {
  it('always refreshes cached success and reports failure, pending, or a gh error', async () => {
    const f = publicFixture()
    recordRun(f, { workflow: 'cross-os.yml', status: 'completed', conclusion: 'success' })
    expect(await dispatch(releaseArgs(f), { io: fakeGh(f, 'failure').io, print: output().print })).toBe(1)
    expect(await dispatch(releaseArgs(f), { io: fakeGh(f, '', 'in_progress').io, print: output().print })).toBe(5)
    expect(await dispatch(releaseArgs(f), { io: unavailableViewIo(fakeGh(f)), print: output().print })).toBe(2)
  })

  it.each(incompleteJobs)('rejects a successful conclusion with %s in release-check and collect', async (_reason, jobs) => {
    const f = publicFixture()
    recordRun(f, { ...collectableRecord, branch: `card/ci-${f.host.slice(0, 12)}` })
    const out = output()
    const io = completedRunWithJobsIo(fakeGh(f), f, jobs)
    expect(await dispatch(releaseArgs(f), { io, print: out.print })).toBe(1)
    expect(out.lines.join('\n')).toContain('MATRIX INCOMPLETE:')
    publishBranch(f)
    expect(await dispatch(collectArgs(f), { io, print: output().print })).toBe(1)
  })

  it('a complete matrix with one failed job is COMPLETE, not incomplete, in release-check and collect', async () => {
    const f = publicFixture()
    recordRun(f, { ...collectableRecord, branch: `card/ci-${f.host.slice(0, 12)}` })
    const io = completedRunWithJobsIo(fakeGh(f), f, oneFailedJob, 'failure'); const out = output()
    expect(await dispatch(releaseArgs(f), { io, print: out.print })).toBe(1)
    expect(out.lines.join('\n')).toContain('MATRIX COMPLETE: 1 of 3 jobs failed (matrix (windows-latest))')
    expect(out.lines.join('\n')).not.toContain('MATRIX INCOMPLETE')
    publishBranch(f)
    const out2 = output()
    expect(await dispatch(collectArgs(f), { io, print: out2.print })).toBe(1)
    expect(out2.lines.join('\n')).toContain('MATRIX COMPLETE: 1 of 3 jobs failed (matrix (windows-latest))')
    expect(out2.lines.join('\n')).not.toContain('MATRIX INCOMPLETE')
  })
})

describe('cross-OS dispatch storage failures', () => {
  it('deletes a completed branch even when evidence persistence fails', async () => {
    const f = publicFixture(); const fake = fakeGh(f); const out = output()
    const io = { ...fake.io, writeText(path: string, text: string, exclusive?: boolean) {
      if (path.endsWith(`${f.host}.json`)) throw new Error('evidence write failed')
      return commandIO.writeText(path, text, exclusive)
    } }
    // Start from a recorded run and a remotely existing branch.
    publishBranch(f)
    recordRun(f, { branch: `card/ci-${f.host.slice(0, 12)}`, url: 'https://github.com/owner/repo/actions/runs/23' })
    expect(await dispatch(collectArgs(f), { io, print: out.print })).toBe(2)
    expect(out.lines.join('\n')).toContain('evidence write failed')
    expect(remoteBranch(f)).toBe('')
  })

  it('cleans up an authorization created by a failed exclusive write', async () => {
    const f = publicFixture(); const auth = join(f.dir, AUTH)
    const fake = fakeGh(f)
    const io = { ...fake.io, writeText(path: string, text: string, exclusive?: boolean) {
      commandIO.writeText(path, text, exclusive)
      if (path === auth && exclusive) throw new Error('write failed after create')
    } }
    expect(await dispatch(runArgs(f), { io, print: output().print })).toBe(2)
    expect(existsSync(auth)).toBe(false)
  })
})

describe('cross-OS historical collection', () => {
  it.each(['advanced', 'absent'])('collects a timed-out run with develop %s and deletion-only authorization', async (develop) => {
    const f = publicFixture(); const out = output()
    const { io, authAtDelete, state } = timedOutBranchIo(fakeGh(f), f)
    expect(await dispatch(runArgs(f, '--timeout-min', '0.000001'), { io, print: out.print })).toBe(4)
    if (develop === 'advanced') {
      const tip = advanceDevelop(f, f.docs)
      expect(f.world.ancestors(f.host).has(tip)).toBe(false)
    } else f.world.heads.delete('develop')
    state.pending = false; out.lines.length = 0
    expect(await dispatch(collectArgs(f), { io, print: out.print }), out.lines.join('\n')).toBe(0)
    expect(out.lines.join('\n')).not.toMatch(/does not contain current local develop|cannot resolve local develop/)
    expect(out.lines.at(-1)).toBe('RESULT: green run=23')
    expect(authAtDelete).toEqual([{ maxCount: 0 }])
    expect(existsSync(join(f.dir, AUTH))).toBe(false)
    expect(remoteBranch(f)).toBe('')
  })
})

describe('cross-OS historical release verdict', () => {
  it.each(['advanced', 'absent'])('uses the newest host-layer run with develop %s regardless of an older green or red', async (develop) => {
    const f = publicFixture(); const out = output(); const record = writeRecord(storeOf(f))
    const latest = f.world.commit(f.docs, { ...f.world.filesOf(f.docs), 'plugin/bin/host.mjs': 'second host change' }, 'second host change')
    if (develop === 'advanced') {
      const tip = advanceDevelop(f, latest)
      expect(f.world.ancestors(latest).has(tip)).toBe(false)
    } else f.world.heads.delete('develop')
    record(f.host, 10, 'success'); record(latest, 11, 'failure')
    expect(await dispatch(releaseArgs(f, latest), { io: fakeGh(f, 'failure').io, print: out.print }), out.lines.join('\n')).toBe(1)
    expect(out.lines.join('\n')).not.toMatch(/does not contain current local develop|cannot resolve local develop/)
    expect(out.lines.at(-1)).toBe('RESULT: red run=11')
    out.lines.length = 0
    record(f.host, 10, 'failure'); record(latest, 11, 'success')
    expect(await dispatch(releaseArgs(f, latest), { io: fakeGh(f).io, print: out.print }), out.lines.join('\n')).toBe(0)
    expect(out.lines.join('\n')).not.toMatch(/does not contain current local develop|cannot resolve local develop/)
    expect(out.lines.at(-1)).toBe('RESULT: green run=11')
  })
})

// Stored and listed run IDs, and the authorized commit list.
describe('cross-OS dispatch: stored and listed IDs', () => {
  it.each(['--help', '--help=true'])('a stored run id %s is never passed to gh and reads as a missing record', async (runId) => {
    const f = publicFixture()
    const missing = output()
    const missingCode = await dispatch(collectArgs(f), { io: fakeGh(f).io, print: missing.print })
    recordRun(f, { runId, ...collectableRecord, branch: `card/ci-${f.host.slice(0, 12)}` })
    const fake = fakeGh(f); const out = output()
    expect(await dispatch(collectArgs(f), { io: fake.io, print: out.print })).toBe(missingCode)
    expect(out.lines).toEqual(missing.lines)
    expect(fake.calls.some((argv) => argv.some((arg) => arg.startsWith('--help')))).toBe(false)
  })

  it('rejects a gh run list row whose id is not a positive integer, and never views it', async () => {
    const f = publicFixture(); const out = output()
    const { io, calls } = runListIdIO(f, '-x')
    expect(await dispatch(runArgs(f), { io, print: out.print })).toBe(2)
    expect(calls.some((argv) => argv[1] === 'view' && argv.includes('-x'))).toBe(false)
    expect(out.lines.join('\n')).toContain('invalid gh run list identity')
  })

  it('never passes a non-commit entry of the authorization file to git, and refuses it as stale', async () => {
    const f = publicFixture(); const out = output(); const path = join(f.dir, AUTH)
    writeFileSync(path, JSON.stringify({ commits: ['--help'] }))
    const fake = fakeGh(f); const gitCalls: string[][] = []
    const io = { ...fake.io, run(program: string, args: string[], opts: { cwd: string }) {
      if (program === 'git') gitCalls.push(args)
      return fake.io.run(program, args, opts)
    } }
    expect(await dispatch(runArgs(f), { io, print: out.print })).toBe(2)
    expect(gitCalls.some((argv) => argv.includes('--help'))).toBe(false)
    expect(out.lines.join('\n')).toContain('authorization exists')
    expect(readFileSync(path, 'utf8')).toContain('--help')
  })
})
describe('green only from positive evidence', () => {
  const sha = 'a'.repeat(40)
  const positive = () => ({
    event: 'workflow_dispatch', headBranch: ciBranchFor(sha), headSha: sha, status: 'completed', conclusion: 'success',
    jobs: ['ubuntu-latest', 'windows-latest', 'macos-latest'].map((os) => ({ name: `matrix (${os})`, conclusion: 'success' })),
  })
  // Every way the evidence can be absent, partial, foreign or stale: one field replaced at a time.
  const variants: Record<string, unknown[]> = {
    event: [undefined, null, 'push', 'schedule', ''],
    headBranch: [undefined, null, 'main', 'card/ci-' + 'b'.repeat(12), ''],
    headSha: [undefined, null, 'b'.repeat(40), sha.slice(0, 12), ''],
    status: [undefined, null, 'queued', 'in_progress', 'waiting', ''],
    conclusion: [undefined, null, 'failure', 'cancelled', 'skipped', 'timed_out', 'neutral', ''],
    jobs: [undefined, null, [], [{ name: 'matrix (ubuntu-latest)', conclusion: 'success' }]],
  }
  it('the control is green, so a non-green below is the evidence, not a broken judge', () => {
    expect(verdictFromEvidence(positive(), sha).verdict).toBe('green')
  })
  it('no absent, partial or mismatched field yields green', () => {
    for (const [field, values] of Object.entries(variants)) {
      for (const value of values) {
        const run = { ...positive(), [field]: value }
        expect(verdictFromEvidence(run, sha).verdict, `${field}=${JSON.stringify(value)}`).not.toBe('green')
      }
    }
    for (const missing of [undefined, null, {}, 'success', 0]) expect(verdictFromEvidence(missing, sha).verdict).not.toBe('green')
  })
  it('no single job that is missing or not successful yields green', () => {
    for (let index = 0; index < 3; index += 1) {
      const dropped = positive(); dropped.jobs.splice(index, 1)
      expect(verdictFromEvidence(dropped, sha).verdict).not.toBe('green')
      for (const conclusion of ['failure', 'cancelled', 'skipped', null, undefined]) {
        const run = positive(); run.jobs[index] = { ...run.jobs[index], conclusion } as never
        expect(verdictFromEvidence(run, sha).verdict).not.toBe('green')
      }
    }
  })
  it('random combinations of two or more degraded fields never yield green', () => {
    let seed = 20260927
    const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed }
    const fields = Object.keys(variants)
    for (let round = 0; round < 500; round += 1) {
      const run: Record<string, unknown> = positive()
      const count = 2 + (next() % (fields.length - 1))
      for (let k = 0; k < count; k += 1) { const field = fields[next() % fields.length] as string; const values = variants[field] as unknown[]; run[field] = values[next() % values.length] }
      expect(verdictFromEvidence(run, sha).verdict, JSON.stringify(run)).not.toBe('green')
    }
  })
  it('a complete matrix with a failed job is red but explicitly not incomplete', () => {
    const run = positive(); run.jobs[1] = { ...run.jobs[1], conclusion: 'failure' } as never
    const result = verdictFromEvidence({ ...run, conclusion: 'failure' }, sha)
    expect(result.verdict).toBe('red')
    expect(result.incomplete).toBe(false)
    expect(result.reason).toBe('1 of 3 jobs failed (matrix (windows-latest))')
  })
  it('a Windows run split into shard jobs is green only when every shard succeeded', () => {
    const sharded = () => {
      const run = positive()
      run.jobs = ['matrix (ubuntu-latest)', 'matrix (macos-latest)', 'matrix (windows-latest, 1)', 'matrix (windows-latest, 2)']
        .map((name) => ({ name, conclusion: 'success' }))
      return run
    }
    expect(verdictFromEvidence(sharded(), sha).verdict).toBe('green')
    const failed = sharded(); failed.jobs[3] = { name: 'matrix (windows-latest, 2)', conclusion: 'failure' }
    const result = verdictFromEvidence(failed, sha)
    expect(result.verdict).toBe('red')
    expect(result.incomplete).toBe(false)
    expect(result.reason).toBe('1 of 4 jobs failed (matrix (windows-latest, 2))')
  })
  it('a genuinely missing job is still incomplete, never read as a job failure', () => {
    const dropped = positive(); dropped.jobs.splice(1, 1)
    const result = verdictFromEvidence(dropped, sha)
    expect(result.verdict).toBe('red')
    expect(result.incomplete).toBe(true)
  })
  it('a stored record claiming success is not evidence: release-check reads the platform', () => {
    // Stored evidence for another commit is foreign even when everything else is perfect.
    expect(verdictFromEvidence({ ...positive(), headSha: 'c'.repeat(40), headBranch: ciBranchFor('c'.repeat(40)) }, sha).verdict).toBe('unchecked')
  })
})

function pagedWorkflowScenario(defect: string) {
  const source = parse(readFileSync(join(root, '.github/workflows/cross-os.yml'), 'utf8')) as { jobs: Record<string, unknown> }
  const names: string[] = workflowJobNames(JSON.stringify(source))
  if (defect === 'paginated') {
    for (let index = 1; index <= 100; index++) {
      names.push(`extra-${index}`)
      source.jobs[`extra-${index}`] = { 'runs-on': 'ubuntu-latest', steps: [{ run: 'true' }] }
    }
  }
  const f = fixture(JSON.stringify(source))
  writeFileSync(join(storeOf(f), `${f.host}.json`), JSON.stringify({ sha: f.host, runId: 23, workflow: 'cross-os.yml' }))
  // Working-tree edits must not supply the roster of an already dispatched SHA.
  mkdirSync(join(f.dir, '.github/workflows'), { recursive: true }); writeFileSync(join(f.dir, '.github/workflows/cross-os.yml'), 'jobs: {}')
  const selected = names.filter((name) => defect === 'all Ubuntu' ? !name.startsWith('matrix (ubuntu') : name !== defect)
  const jobs = selected.map((name, index) => ({ id: index + 1, name, conclusion: 'success' }))
  const fake = fakeGh(f)
  const io = { ...fake.io, run(program: string, args: string[], opts: { cwd: string }) {
    if (program !== 'gh' || args[0] !== 'api') return fake.io.run(program, args, opts)
    if (defect === 'legacy gh' && args.includes('--slurp')) return { status: 1, stdout: '', stderr: 'unknown flag: --slurp' }
    const page = Number(new URL(args[3]!, 'https://api.github.com/').searchParams.get('page'))
    expect(args).toEqual(['api', '--hostname', 'github.com', `repos/owner/repo/actions/runs/23/jobs?filter=latest&per_page=100&page=${page}`])
    const listed = defect === 'partial page' ? jobs.slice(0, 3) : jobs.slice((page - 1) * 100, page * 100)
    return { status: 0, stdout: JSON.stringify({ total_count: jobs.length, jobs: listed }), stderr: '' }
  } }
  return { f, io }
}

function recordedCollection() {
  const f = publicFixture(); const store = storeOf(f)
  const path = join(store, `${f.host}.json`)
  const record = { sha: f.host, runId: 23, workflow: 'cross-os.yml', branch: ciBranchFor(f.host), url: 'https://github.com/owner/repo/actions/runs/23', status: 'timed_out' }
  writeFileSync(path, JSON.stringify(record))
  const deletes: string[][] = []
  const io = { ...fakeGh(f).io, push(args: string[]) { deletes.push(args); return { status: 0, stdout: '', stderr: '' } } }
  return { f, store, path, record, io, deletes, args: collectArgs(f) }
}

describe('cross-OS collection identity', () => {
  const fields = ['headSha', 'headBranch', 'event']
  it.each(fields.flatMap((field) => ['completed', 'in_progress'].map((status) => ({ field, status }))))(
    'refuses foreign $field on a $status run before reporting jobs or writing cards', async ({ field, status }) => {
      const c = recordedCollection(); const out = output(); const evidenceReads: string[][] = []; let clock = 0
      const io = { ...c.io, now: () => clock += 1000, run(program: string, args: string[], opts: { cwd: string }) {
        if ((program === 'git' && args[0] === 'show') || (program === 'gh' && (args[0] === 'api' || args.includes('--job')))) evidenceReads.push(args)
        const result = c.io.run(program, args, opts)
        if (program !== 'gh' || args[1] !== 'view' || args.includes('--job')) return result
        const run = JSON.parse(result.stdout)
        const foreign = { headSha: c.f.docs, headBranch: ciBranchFor(c.f.docs), event: 'push' }
        return { ...result, stdout: JSON.stringify({ ...run, [field]: foreign[field as keyof typeof foreign], status, conclusion: 'failure', jobs: [
          { databaseId: 43, name: 'matrix (ubuntu-latest)', status: 'completed', conclusion: 'failure' },
        ] }) }
      } }
      const code = await dispatch([...c.args, '--timeout-min', '0.000001'], { io, print: out.print })
      expect(readdirSync(c.store).filter((name) => name.endsWith('.card.md')), 'foreign runs must not write failure cards').toEqual([])
      expect(code, out.lines.join('\n')).toBe(3)
      expect(out.lines.at(-1)).toBe('RESULT: mismatch')
      expect(out.lines.join('\n')).toContain(`evidence is not about ${c.f.host}`)
      expect(out.lines.some((line) => /^(EARLY JOB|EARLY OS|BLOCKER|FAILED JOB)/.test(line))).toBe(false)
      expect(evidenceReads, 'foreign runs must not supply workflow rosters, jobs, or logs').toEqual([])
      expect(JSON.parse(readFileSync(c.path, 'utf8')).status).toBe('timed_out')
      expect(c.deletes).toEqual(status === 'completed' ? [['push', 'public', '--delete', c.record.branch]] : [])
    })
})

describe('cross-OS stored record identity', () => {
  it.each(['foreign', 'missing', 'malformed'])('refuses a %s embedded record SHA before contacting GitHub', async (kind) => {
    const c = recordedCollection(); const out = output(); const calls: string[][] = []
    const sha = kind === 'foreign' ? c.f.docs : kind === 'missing' ? undefined : 'not-a-commit'
    const text = JSON.stringify({ ...c.record, sha }); writeFileSync(c.path, text)
    const io = { ...c.io, run(program: string, args: string[], opts: { cwd: string }) {
      if (program === 'gh') calls.push(args)
      return c.io.run(program, args, opts)
    } }
    expect(await dispatch(c.args, { io, print: out.print }), 'record SHA must match the requested commit').toBe(3)
    expect(out.lines.join('\n')).toContain(`record SHA mismatch: requested=${c.f.host} recorded=${sha}`)
    expect(out.lines.at(-1)).toBe('RESULT: mismatch')
    expect(calls).toEqual([])
    expect(c.deletes).toEqual([])
    expect(readFileSync(c.path, 'utf8')).toBe(text)
    expect(readdirSync(c.store)).toEqual([`${c.f.host}.json`])
  })
})

describe('live dispatcher roster and paginated jobs', () => {
  it.each(['none', 'matrix (ubuntu-latest, 2)', 'matrix (macos-latest, 2)', 'matrix (windows-latest, 3, 75)', 'ubuntu-coverage', 'all Ubuntu', 'partial page', 'legacy gh', 'paginated'])(
    'reads the dispatched SHA and every jobs page: %s', async (defect) => {
      const { f, io } = pagedWorkflowScenario(defect)
      const out = output()
      const code = await liveDispatch(['release-check', '--repo', f.dir, '--repo-slug', 'owner/repo', '--base', f.base, '--ref', f.docs], { io, print: out.print })
      const green = ['none', 'legacy gh', 'paginated'].includes(defect)
      expect(code, out.lines.join('\n')).toBe(green ? 0 : defect === 'partial page' ? 2 : 1)
      if (defect === 'partial page') expect(out.lines.join('\n')).toContain('Incomplete jobs listing: expected')
      else expect(out.lines.join('\n')).toContain(green ? 'RESULT: green' : 'MATRIX INCOMPLETE: missing job')
    })
})
