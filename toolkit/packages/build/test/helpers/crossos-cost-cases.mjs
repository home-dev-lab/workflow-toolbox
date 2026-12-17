import assert from 'node:assert/strict'
import { join } from 'node:path'
import { dispatchable, projectGhJson } from './gh-json.mjs'

const sha = 'a'.repeat(40)
const base = 'b'.repeat(40)
const branch = `card/ci-${sha.slice(0, 12)}`
const expression = '${{ matrix.os }}'
const dispatched = '.github/workflows/cross-os.yml'
const ok = (value = '') => ({ status: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '' })
const failed = (stderr) => ({ status: 1, stdout: '', stderr })
const runRow = (databaseId, extra = {}) => ({ databaseId, event: 'workflow_dispatch', headBranch: branch,
  headSha: sha, workflowDatabaseId: 7, status: 'in_progress', conclusion: null, displayTitle: '', createdAt: '2026-01-01T00:00:00Z', url: 'https://example.test/run', ...extra })
const standard = { name: 'Cross OS', 'run-name': '${{ inputs.wt_dispatch_id }}',
  on: { workflow_dispatch: { inputs: { wt_dispatch_id: { type: 'string' } } } },
  jobs: { build: { 'runs-on': 'ubuntu-latest', steps: [{ run: 'true' }] } } }
const yaml = (workflow) => typeof workflow === 'string' ? workflow : JSON.stringify(workflow)
const gitHost = ['git', 'github.com'].join('@')
const tokenUserHost = [['token', 'user'].join('-'), 'github.com'].join('@')

function fakeGit(args, config) {
  if (args.includes('--absolute-git-dir')) return ok('/fixture/.git')
  if (args.includes('--git-common-dir')) return ok('.git')
  if (args[0] === 'rev-parse') return ok(args.at(-1).includes('develop') ? base : sha)
  if (args[0] === 'merge-base') return ok()
  if (args[0] === 'rev-list') return ok(args.includes('--parents') ? `${sha} ${base}` : sha)
  if (args[0] === 'diff') return ok('plugin/bin/host.mjs\0')
  return fakeGitRepository(args, config)
}

function fakeGitRepository(args, config) {
  if (args[0] === 'remote') return ok(config.pushUrl ?? 'https://github.com/owner/repo.git')
  if (args[0] === 'ls-tree') return ok(Object.keys(workflowFiles(config, args.includes(base))).map((file) => `${file}\0`).join(''))
  return fakeGitContent(args, config)
}

function workflowFiles(config, downstream = false) {
  return (downstream ? config.defaultFiles : config.files) ?? { [dispatched]: yaml(config.workflow ?? standard) }
}

function fakeGitContent(args, config) {
  if (args[0] === 'show') {
    const file = args[1].slice(args[1].indexOf(':') + 1)
    return file.endsWith('.yml') ? ok(workflowFiles(config, args[1].startsWith(base))[file]) : ok({ version: 1, entries: [{ glob: 'plugin/**', why: 'host' }] })
  }
  if (args[0] === 'config') return { ...ok(), status: 1 }
  if (['fetch', 'ls-remote'].includes(args[0])) return ok()
  throw new Error(`unexpected git ${args.join(' ')}`)
}

function visibilityAnswer(state, config) {
  state.visibilityReads += 1
  if (config.visibilityResults) return config.visibilityResults[Math.min(state.visibilityReads, config.visibilityResults.length) - 1]
  return config.visibilityResult ?? ok({ visibility: config.visibility ?? 'PUBLIC' })
}

function fakeGh(args, state, config) {
  if (args[0] === 'repo') return visibilityAnswer(state, config)
  if (args[0] === 'workflow') return fakeWorkflowDispatch(args, state, config)
  if (args[1] === 'list') return fakeRunList(state, config)
  if (args[1] === 'cancel') return fakeCancellation(config)
  if (args[0] === 'api' && args.some((arg) => arg.endsWith('/commits/HEAD'))) return ok({ sha: base })
  if (args[0] === 'api') return ok({ total_count: 1, jobs: [{ id: 42, name: 'build', conclusion: 'success' }] })
  if (args.includes('--job')) return ok()
  if (args[1] === 'view') return fakeRunView(args, state, config)
  throw new Error(`unexpected gh ${args.join(' ')}`)
}

const fakeCancellation = (config) => config.cancelResult ?? ok()

function fakeWorkflowDispatch(args, state, config) {
  if (!dispatchable(workflowFiles(config)[dispatched])) return failed('workflow is not dispatchable')
  state.dispatched = true; state.token = args.find((arg) => arg.startsWith('wt_dispatch_id='))?.split('=')[1]
  return ok()
}

function fakeRunList(state, config) {
  if (!state.dispatched) return ok(Object.hasOwn(config, 'beforeList') ? config.beforeList : state.prior)
  return ok(config.afterList ?? [...state.prior, runRow(23, { displayTitle: state.token })])
}

function fakeRunView(args, state, config) {
  if (args[2] !== '23') return config.priorViewResult ?? ok(state.prior.find((row) => String(row.databaseId) === args[2]))
  return config.currentViewResult ?? ok(runRow(23, { status: 'completed', conclusion: 'success', displayTitle: state.token }))
}

export function costFixture(config = {}) {
  const calls = []; const output = []; const files = new Map()
  const state = { dispatched: false, prior: config.prior ?? [], visibilityReads: 0 }
  const io = { join, now: () => 0, sleep: async () => {}, mkdirp() {}, executable: () => true,
    exists: (path) => path.endsWith('/hooks/pre-push') || files.has(path),
    readText: (path) => path.endsWith('/hooks/pre-push') ? 'wt-push-scope-check' : files.get(path),
    writeText: (path, text) => files.set(path, text), removeFile: (path) => files.delete(path),
    push(args) { calls.push(['git', ...args]); return ok('wt-push-scope-check: fixture — OK') },
    run(program, args) {
      calls.push([program, ...args])
      if (program === 'gh') return projectGhJson(args, fakeGh(args, state, config))
      if (args.includes('--git-path')) return ok('/fixture/.git/hooks/pre-push')
      return fakeGit(args, config)
    },
  }
  return { io, calls, output, print: (line) => output.push(line),
    argv: ['run', '--repo', '/fixture', '--merge', sha, '--repo-slug', 'owner/repo'] }
}

async function refuses(dispatch, config, reason) {
  const f = costFixture(config)
  const code = await dispatch(f.argv, f)
  assert.equal(code, 2, 'unsafe dispatch must refuse before push or dispatch')
  assert.match(f.output.join('\n'), reason)
  assert.equal(f.calls.some((args) => args.includes('push') || args.includes('workflow')), false)
  return f
}

const pushTriggered = (runner) => ({ [dispatched]: yaml(standard),
  '.github/workflows/signatures.yml': yaml({ on: { push: null }, jobs: { verify: { 'runs-on': runner } } }) })

export const costCases = [
  ['private repository', (dispatch) => refuses(dispatch, { visibility: 'PRIVATE' }, /owner\/repo.*PRIVATE/)],
  ['internal repository', (dispatch) => refuses(dispatch, { visibility: 'INTERNAL' }, /owner\/repo.*INTERNAL/)],
  ...[
    { status: 1, stdout: '', stderr: 'offline' }, ok(''), ok({}), ok('not JSON'), ok({ visibility: '' }),
  ].map((visibilityResult, index) => [`unreadable visibility ${index}`, (dispatch) =>
    refuses(dispatch, { visibilityResult }, /visibility.*owner\/repo.*could not be read/)]),
  ['paid runner', (dispatch) => refuses(dispatch, { workflow: { jobs: { build: { 'runs-on': 'ubuntu-24.04-16core' } } } }, /build.*ubuntu-24.04-16core/)],
  ['paid matrix include', (dispatch) => refuses(dispatch, { workflow: { jobs: { build: { 'runs-on': expression,
    strategy: { matrix: { include: [{ os: 'ubuntu-latest' }, { os: 'macos-15-large' }] } } } } } }, /build.*macos-15-large/)],
  ['paid matrix axis', (dispatch) => refuses(dispatch, { workflow: { jobs: { build: { 'runs-on': expression,
    strategy: { matrix: { os: ['ubuntu-latest', 'paid-runner'] } } } } } }, /build.*paid-runner/)],
  ['unresolved expression', (dispatch) => refuses(dispatch, { workflow: { jobs: { build: { 'runs-on': '${{ inputs.runner }}' } } } }, /inputs.runner/)],
  ['missing matrix value', (dispatch) => refuses(dispatch, { workflow: { jobs: { build: { 'runs-on': expression,
    strategy: { matrix: { include: [{ shard: 1 }] } } } } } }, /matrix.os/)],
  ['runner group', (dispatch) => refuses(dispatch, { workflow: { jobs: { build: { 'runs-on': { group: 'paid' } } } } }, /build.*runs-on/)],
  ['missing runs-on', (dispatch) => refuses(dispatch, { workflow: { jobs: { build: {} } } }, /build.*runs-on/)],
  ['reusable workflow', (dispatch) => refuses(dispatch, { workflow: { jobs: { build: { uses: './other.yml' } } } }, /build.*runs-on/)],
  ['empty workflow', (dispatch) => refuses(dispatch, { workflow: { jobs: {} } }, /no jobs/)],
  ['paid runner in a workflow the push starts', (dispatch) => refuses(dispatch, { files: pushTriggered('ubuntu-24.04-4core') },
    /signatures\.yml.*verify.*ubuntu-24\.04-4core/)],
  ['dispatched workflow absent from the commit', (dispatch) => refuses(dispatch, { files: {} }, /cross-os\.yml could not be read/)],
  ['push URL names another repository', (dispatch) => refuses(dispatch, { pushUrl: `${gitHost}:owner/private-copy.git` },
     /public pushes to github.com\/owner\/private-copy, not the checked repository github.com\/owner\/repo/)],
  ['several push URLs', (dispatch) => refuses(dispatch, { pushUrl: 'https://github.com/owner/repo.git\nhttps://github.com/owner/other.git' },
    /cannot identify the one GitHub repository remote public pushes to/)],
  ['push URL outside GitHub', (dispatch) => refuses(dispatch, { pushUrl: '/srv/mirror.git' }, /cannot identify the one GitHub repository/)],
]

export const allowedLabels = ['ubuntu-slim', 'ubuntu-latest', 'ubuntu-26.04', 'ubuntu-24.04', 'ubuntu-22.04',
  'ubuntu-26.04-arm', 'ubuntu-24.04-arm', 'ubuntu-22.04-arm', 'windows-latest', 'windows-2025', 'windows-2025-vs2026',
  'windows-2022', 'windows-11-arm', 'windows-11-vs2026-arm', 'macos-latest', 'macos-26', 'macos-15', 'macos-14',
  'macos-26-intel', 'macos-15-intel', 'xcode-27']

const indexOf = (f, match) => f.calls.findIndex(match)

export async function allowsStandard(dispatch, config = {}) {
  const f = costFixture({ files: pushTriggered('ubuntu-latest'), ...config })
  assert.equal(await dispatch(f.argv, f), 0, f.output.join('\n'))
  assert.ok(f.calls.some((args) => args[0] === 'gh' && args[1] === 'workflow'))
  const shown = f.calls.filter((args) => args[0] === 'git' && args[1] === 'show' && args[2].endsWith('.yml')).map((args) => args[2])
  // Collection reads the dispatched workflow again for its job roster, so compare the set of files read.
  assert.ok(shown.includes(`${sha}:.github/workflows/cross-os.yml`) && shown.includes(`${sha}:.github/workflows/signatures.yml`))
  const visibility = indexOf(f, (args) => args[1] === 'repo')
  const pushTarget = indexOf(f, (args) => args[1] === 'remote' && args.includes('--push'))
  const push = indexOf(f, (args) => args.includes('push') && !args.includes('--delete'))
  assert.ok(visibility >= 0 && pushTarget >= 0 && push >= 0, 'visibility, push target and push must all be observed')
  assert.ok(visibility < push && pushTarget < push, 'both checks precede the push')
}

export const acceptedPushUrls = ['https://github.com/owner/repo.git', 'https://github.com/Owner/Repo', `https://${tokenUserHost}/owner/repo.git`,
  `${gitHost}:owner/repo.git`, `ssh://${gitHost}/owner/repo.git`, 'https://github.com/owner/repo/']

export async function cancelsSuperseded(dispatch) {
  const prior = [runRow(11), runRow(12, { status: 'completed' }), runRow(13, { headBranch: 'other' }),
    runRow(14, { event: 'push' }), runRow(15, { workflowDatabaseId: 8 }), runRow(30)]
  const f = costFixture({ prior })
  assert.equal(await dispatch(f.argv, f), 0, f.output.join('\n'))
  assert.deepEqual(f.calls.filter((args) => args[2] === 'cancel'), [['gh', 'run', 'cancel', '11', '-R', 'github.com/owner/repo']])
  assert.ok(indexOf(f, (args) => args[2] === 'cancel') > indexOf(f, (args) => args[1] === 'workflow'))
}

// A cancellation that fails must leave the new run green, its branch deleted only by collection, and say why.
export async function cancelFailureKeepsTheNewRun(dispatch, failure) {
  const f = costFixture({ prior: [runRow(11)], ...failure })
  assert.equal(await dispatch(f.argv, f), 0, f.output.join('\n'))
  assert.match(f.output.join('\n'), /CANCEL SKIPPED run=11: .*gone/)
  assert.match(f.output.join('\n'), /RESULT: green/)
  assert.equal(f.calls.filter((args) => args.includes('--delete')).length, 1, 'only collection deletes the branch, once')
  assert.ok(indexOf(f, (args) => args.includes('--delete')) > indexOf(f, (args) => args[1] === 'api'), 'deletion follows collection')
}

export const cancelFailures = [
  ['cancel refused', { cancelResult: failed('run 11 already completed: gone') }],
  ['re-read failed', { priorViewResult: failed('run 11 gone') }],
]

// The repository was checked before the branch existed; deleting that branch never re-reads visibility.
export async function deletionNeedsNoVisibility(dispatch) {
  const f = costFixture({ visibilityResults: [ok({ visibility: 'PUBLIC' }), failed('offline')] })
  assert.equal(await dispatch(f.argv, f), 0, f.output.join('\n'))
  assert.equal(f.calls.filter((args) => args[0] === 'gh' && args[1] === 'repo').length, 1)
  assert.equal(f.calls.filter((args) => args.includes('--delete')).length, 1)
}
