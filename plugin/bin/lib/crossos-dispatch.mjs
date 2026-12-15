import { commandIO } from './host/command-io.mjs'
import { EVIDENCE_FIELDS, ciBranchFor, matchesHostPath, verdictFromEvidence } from './crossos-verdict.mjs'
import { JOBS_PER_PAGE, readJobPages, workflowJobNames } from './crossos-evidence.mjs'
import { assertFreeDispatch, assertPushTarget, pushRepository } from './crossos-cost.mjs'
import { githubArgs } from './crossos-github.mjs'
import { checkedRunList, checkedRunView, dispatchToken, RUN_FIELDS } from './crossos-identity.mjs'
import { cancelSuperseded } from './crossos-supersession.mjs'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const LIST = '.github/cross-os-host-layer.json'
const RESULTS = { 0: 'green', 1: 'red', 2: 'error', 3: 'mismatch', 4: 'timeout', 5: 'pending' }
const failure = (message, code = 2) => Object.assign(new Error(message), { code })
const lines = (text) => text.trim().split('\n').filter(Boolean)
// Every run ID and commit read from storage or from gh output is checked before any gh or git argv uses it.
const RUN_ID = /^[1-9]\d*$/
const COMMIT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/
const validRunId = (id) => RUN_ID.test(String(id))
const DISPATCHER = fileURLToPath(new URL('../wt-crossos-dispatch.mjs', import.meta.url))
const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`

function extractFailedTests(log) {
  const failures = new Map()
  const ansi = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g')
  for (const raw of log.split('\n')) {
    const stripped = raw.replace(ansi, '')
    const firstTab = stripped.indexOf('\t')
    const secondTab = firstTab < 0 ? -1 : stripped.indexOf('\t', firstTab + 1)
    const text = secondTab < 0 ? '' : stripped.slice(secondTab + 1)
    const prefixed = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\s/.test(text)
    const step = prefixed ? stripped.slice(firstTab + 1, secondTab).trim() : '(unknown step)'
    const clean = (prefixed ? text : stripped).trim()
    const marker = clean.indexOf('FAIL ')
    if (marker < 0) continue
    const body = clean.slice(marker + 5).trim()
    const file = body.split(' ').find((token) => /\.test\.[cm]?[jt]sx?$/.test(token))
    if (!file || !body.includes(' > ')) continue
    const test = body.slice(body.indexOf(file)).split(' > ').map((part) => part.trim()).join(' > ')
    failures.set(`${step}\t${test}`, { step, test, gating: !step.startsWith('Diagnose ') })
  }
  return [...failures.values()]
}

function childValue(flag, value) {
  const forwarded = ['--merge', '--ref', '--base', '--remote', '--workflow', '--repo-slug']
  if (forwarded.includes(flag) && value.startsWith('-')) throw failure(`${flag} must not start with "-"`)
  return value
}

function options(argv) {
  const command = argv[0]
  if (!['decide', 'run', 'collect', 'release-check'].includes(command)) throw failure('usage: decide|run|collect|release-check [options]')
  const out = { command, remote: 'public', workflow: 'cross-os.yml', timeoutMin: 75 }
  const names = { '--merge': 'merge', '--repo': 'repo', '--paths-file': 'pathsFile', '--remote': 'remote', '--workflow': 'workflow', '--repo-slug': 'slug', '--timeout-min': 'timeoutMin', '--evidence-dir': 'evidenceDir', '--ref': 'ref', '--base': 'base' }
  for (let index = 1; index < argv.length; index++) {
    const flag = argv[index]
    if (flag === '--dry-run') { out.dryRun = true; continue }
    // Own properties only: `names` is a plain object, so `constructor` / `toString` would otherwise pass as options.
    if (!Object.hasOwn(names, flag) || !argv[index + 1]) throw failure(`unknown or missing option: ${flag}`)
    out[names[flag]] = childValue(flag, argv[++index])
  }
  if (['decide', 'run', 'collect'].includes(command) && !out.merge) throw failure('--merge is required')
  if (!Number.isFinite(Number(out.timeoutMin)) || Number(out.timeoutMin) <= 0) throw failure('--timeout-min must be positive')
  return out
}

function checked(io, cwd, program, args) {
  const result = io.run(program, args, { cwd })
  if (result.status !== 0) throw failure(`${program} ${args.join(' ')}: ${result.stderr.trim()}`)
  return result.stdout.trim()
}
const git = (ctx, ...args) => checked(ctx.io, ctx.cwd, 'git', args)
const ghText = (ctx, args) => checked(ctx.io, ctx.cwd, 'gh', githubArgs(ctx.slug, args))
const gh = (ctx, ...args) => JSON.parse(ghText(ctx, args))
const runView = (ctx, id, fields) => checkedRunView(gh(ctx, 'run', 'view', String(id), '--json', fields), id)
const shaOf = (ctx, ref) => checkDevelopAncestry(ctx, git(ctx, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`))
const recordPath = (ctx, sha) => ctx.io.join(ctx.store, `${sha}.json`)

function checkDevelopAncestry(ctx, sha) {
  // Historical collection/release evidence remains valid after develop advances.
  if (!['decide', 'run'].includes(ctx.args.command)) return sha
  let develop
  try { develop = git(ctx, 'rev-parse', '--verify', '--end-of-options', 'refs/heads/develop^{commit}') }
  catch { throw failure('cannot resolve local develop ref refs/heads/develop; restore it with: git branch develop <current-develop-tip>; then retry with a preview merge') }
  const result = ctx.io.run('git', ['merge-base', '--is-ancestor', develop, sha], { cwd: ctx.cwd })
  if (result.status === 0) return sha
  if (result.status !== 1) throw failure(`cannot verify develop ancestry for ${sha}: git merge-base --is-ancestor failed (${result.status}): ${result.stderr.trim()}; repair local Git history and retry`)
  const repository = ctx.io.run('git', ['rev-parse', '--show-toplevel'], { cwd: ctx.cwd })
  // Git terminates this output with LF, including on Windows; a preceding CR belongs to the path.
  const root = repository.status === 0 ? shellQuote(repository.stdout.replace(/\n$/, '')) : '<repository>'
  const rootDiagnostic = repository.status === 0 ? '' : `\nCannot resolve selected repository root: ${repository.stderr.trim()}\nReplace <repository> with an absolute repository path, shell-quoted.`
  throw failure(`commit ${sha} does not contain current local develop tip ${develop}; refusing ${ctx.args.command}.${rootDiagnostic}
Build a preview merge containing develop and the feature branch, then dispatch that merge (POSIX shell; Git Bash on Windows):
Use an absolute path for <dir>, and shell-quote both replacements:
git -C ${root} worktree add --detach <dir> develop
git -C <dir> merge --no-ff <branch>
node ${shellQuote(DISPATCHER)} run --repo <dir> --merge HEAD`)
}

function reportSuccessfulDiagnostics(ctx, jobs) {
  for (const job of jobs) {
    let log
    try { log = ghText(ctx, ['run', 'view', '--job', String(job.databaseId), '--log']) }
    catch { continue }
    const diagnostic = extractFailedTests(log).filter((item) => !item.gating)
    if (diagnostic.length) ctx.print(`DIAGNOSTIC FAILURES (did not block): ${job.name}`)
    for (const item of diagnostic) ctx.print(`FAILED TEST [diagnostic step: ${item.step}] ${item.test}`)
  }
}
// `gh run view --job --log` refuses while the run is in progress (gh 2.45: "run N is still in progress; logs will be
// available when it is complete"), so an early log comes from the REST job endpoints. The raw log has no step column:
// each line goes to the step that ran during that second (step times have one-second precision). In the second where
// one step ends and the next starts, the EARLIER step wins: test runners print their failures last, and a failure
// misread as gating fails closed. The result is shaped like gh's own `job<TAB>step<TAB>line`, so extractFailedTests
// reads both. The final summary still reads gh's own log after completion.
function earlyJobLog(ctx, job) {
  const base = `repos/${ctx.slug}/actions/jobs/${job.databaseId}`
  const steps = (gh(ctx, 'api', base).steps ?? [])
    .filter((step) => step.conclusion !== 'skipped' && step.started_at)
    .map((step) => ({ name: step.name, start: Date.parse(step.started_at), end: step.completed_at ? Date.parse(step.completed_at) : Infinity }))
  return ghText(ctx, ['api', `${base}/logs`]).split('\n').map((line) => {
    const second = Math.floor(Date.parse(line.slice(0, line.indexOf(' '))) / 1000) * 1000
    const started = steps.filter((candidate) => candidate.start <= second)
    const step = (started.find((candidate) => candidate.end >= second) ?? started.at(-1))?.name ?? '(unknown step)'
    return `${job.name}\t${step}\t${line}`
  }).join('\n')
}

const OS_NAMES = ['ubuntu', 'windows', 'macos']
const concluded = (job) => (job.status ? job.status === 'completed' : Boolean(job.conclusion))
const byCompletion = (a, b) => String(a.completedAt ?? '').localeCompare(String(b.completedAt ?? ''))

function announceJob(ctx, record, job, count, total) {
  const verdict = job.conclusion === 'success' ? 'green' : `red conclusion=${job.conclusion}`
  ctx.print(`EARLY JOB ${job.name}: ${verdict} (${count}/${total} concluded)`)
  if (job.conclusion === 'success') return []
  let gating = []
  try { gating = extractFailedTests(earlyJobLog(ctx, job)).filter((item) => item.gating) }
  catch (error) { ctx.print(`EARLY LOG UNAVAILABLE ${job.name}: ${error.message}`) }
  if (!gating.length) ctx.print(`EARLY TEST ${job.name} (none extracted — read ${record.url}/job/${job.databaseId})`)
  for (const item of gating) ctx.print(`EARLY TEST ${job.name} [gating step: ${item.step}] ${item.test}`)
  return gating
}

function announceOs(ctx, record, os, jobs, failures) {
  const failed = jobs.filter((job) => job.conclusion !== 'success')
  ctx.print(`EARLY OS ${os}: ${failed.length ? 'red' : 'green'} (${jobs.map((job) => job.name).join(', ')})`)
  if (!failed.length) return
  const tests = failed.flatMap((job) => failures.get(job.databaseId) ?? [])
  const jobLines = failed.map((job) => '- ' + job.name + ': ' + job.conclusion).join('\n')
  const testLines = tests.map((item) => '- ' + item.test + ' (gating step: ' + item.step + ')').join('\n') || '- None extracted; read the failed job logs.'
  const draft = `# Cross-OS failure on ${record.sha} (${os})\n\nEarly draft, written when ${os} concluded; the complete draft is ${record.sha}.card.md, written when the run completes.\n\nRun: ${record.url}\n\n${jobLines}\n\nBlocking failed tests (gating steps):\n${testLines}\n`
  const path = ctx.io.join(ctx.store, `${record.sha}.${os}.card.md`)
  ctx.io.mkdirp(ctx.store)
  ctx.io.writeText(path, draft)
  ctx.print(`EARLY CARD DRAFT ${os}: ${path}`)
}

// Reports each job, then each OS, the moment it concludes, so a slow OS never delays reading the others. Every line is
// advisory: one OS that cannot be reported never stops the others, and the final summary is unchanged.
function announceConcluded(ctx, record, run, seen) {
  const jobs = run.jobs ?? []
  const fresh = jobs.filter((job) => concluded(job) && !seen.jobs.has(job.databaseId)).sort(byCompletion)
  for (const job of fresh) {
    seen.jobs.add(job.databaseId)
    seen.failures.set(job.databaseId, announceJob(ctx, record, job, seen.jobs.size, jobs.length))
  }
  for (const os of OS_NAMES) {
    const osJobs = jobs.filter((job) => String(job.name).toLowerCase().includes(os))
    if (seen.os.has(os) || !osJobs.length || !osJobs.every(concluded)) continue
    seen.os.add(os)
    try { announceOs(ctx, record, os, osJobs, seen.failures) } catch (error) { ctx.print(`EARLY REPORT UNAVAILABLE ${os}: ${error.message}`) }
  }
}

function save(ctx, record) {
  const text = `${JSON.stringify(record, null, 2)}\n`
  ctx.io.mkdirp(ctx.store)
  ctx.io.writeText(recordPath(ctx, record.sha), text)
  if (ctx.args.evidenceDir) {
    ctx.io.mkdirp(ctx.args.evidenceDir)
    ctx.io.writeText(ctx.io.join(ctx.args.evidenceDir, `${record.sha}.json`), text)
  }
}
// A record whose runId is not a positive integer reads as a missing record: it never reaches `gh run view`.
function readRecord(ctx, sha) {
  const file = recordPath(ctx, sha)
  if (!ctx.io.exists(file)) return null
  const record = JSON.parse(ctx.io.readText(file))
  if (record?.sha !== sha) throw failure(`record SHA mismatch: requested=${sha} recorded=${record?.sha}`, 3)
  return record?.runId === undefined || validRunId(record.runId) ? record : null
}

function decide(ctx, sha, announce = true, listSource) {
  const parents = lines(git(ctx, 'rev-list', '--parents', '-n', '1', sha)).at(0).split(' ')
  if (parents.length < 2) throw failure(`commit ${sha} has no parent`)
  const changed = git(ctx, 'diff', '--name-only', '--no-renames', '-z', parents[1], sha).split('\0').filter(Boolean)
  const source = listSource?.source ?? ctx.args.pathsFile ?? `${sha}:${LIST}`
  let data
  if (listSource) {
    data = listSource.data
  } else if (ctx.args.pathsFile) {
    if (!ctx.io.exists(source)) throw failure(`missing paths list ${source}; default is ${sha}:${LIST}`)
    data = ctx.io.readText(source)
  } else {
    const shown = ctx.io.run('git', ['show', source], { cwd: ctx.cwd })
    if (shown.status !== 0) throw failure(`missing ${source}; override with --paths-file <file>`)
    data = shown.stdout
  }
  const parsed = JSON.parse(data)
  if (parsed.version !== 1 || !Array.isArray(parsed.entries) || !parsed.entries.length || parsed.entries.some((e) => !e.glob || !e.why)) throw failure(`invalid paths list ${source}`)
  const matches = changed.flatMap((file) => parsed.entries.filter((entry) => matchesHostPath(file, entry.glob)).map((entry) => ({ file, glob: entry.glob })))
  const decision = matches.length ? 'run' : 'skip'
  if (announce) {
    ctx.print(`DECISION: ${decision} merge=${sha} parent=${parents[1]} changed=${changed.length} matched=${matches.length} list=${source}`)
    if (matches.length) for (const match of matches) ctx.print(`MATCH ${match.file} <- ${match.glob}`)
    else {
      ctx.print(`REASON: none of ${changed.length} changed files matches any of ${parsed.entries.length} host-layer globs`)
      for (const file of changed.slice(0, 20)) ctx.print(`CHANGED ${file}`)
    }
  }
  return { decision, sha, parent: parents[1], changed, matches, source }
}

function slugFor(ctx) {
  if (ctx.args.command === 'run') return ctx.args.slug
  return checkedTarget(ctx)
}

function checkedTarget(ctx) {
  const readGit = (args) => git(ctx, ...args)
  return ctx.args.slug ? assertPushTarget(readGit, ctx.args.remote, ctx.args.slug) : pushRepository(readGit, ctx.args.remote)
}

function hookGuard(ctx) {
  const config = ctx.io.run('git', ['config', '--get', 'core.hooksPath'], { cwd: ctx.cwd })
  if (config.status === 0 && config.stdout.trim()) throw failure(`core.hooksPath is set: ${config.stdout.trim()}; refusing push`)
  const hook = git(ctx, 'rev-parse', '--git-path', 'hooks/pre-push')
  const resolved = isAbsolute(hook) ? hook : ctx.io.join(ctx.cwd, hook)
  if (!ctx.io.exists(resolved) || !ctx.io.executable(resolved) || !ctx.io.readText(resolved).includes('wt-push-scope-check')) {
    throw failure(`pre-push scope guard missing or not executable at ${resolved}`)
  }
}

function authorizedPush(ctx, args, content, verifyReceipt) {
  const auth = ctx.io.join(ctx.gitDir, 'wt-push-authorized.json')
  let owned = false
  try {
    ctx.io.writeText(auth, content, true)
    owned = true
  } catch (error) {
    if (error.code !== 'EEXIST') {
      if (ctx.io.exists(auth)) ctx.io.removeFile(auth)
      throw error
    }
    const stale = ctx.io.readText(auth)
    const commits = JSON.parse(stale).commits ?? []
    const ancestor = (sha) => COMMIT_ID.test(sha) && ctx.io.run('git', ['merge-base', '--is-ancestor', sha, `${ctx.args.remote}/main`], { cwd: ctx.cwd }).status === 0
    const already = commits.filter(ancestor).length
    throw failure(`authorization exists: ${auth} mtime=${ctx.io.mtime(auth)} commits=${commits.join(',')} already-on-${ctx.args.remote}/main=${already}; remove with: rm '${auth}'`)
  }
  const cleanup = () => { if (owned && ctx.io.exists(auth) && ctx.io.readText(auth) === content) ctx.io.removeFile(auth) }
  const unregister = ctx.io.onSignal?.(() => { cleanup(); process.exit(2) })
  try {
    const result = (ctx.io.push ?? ((argv, cwd) => ctx.io.run('git', argv, { cwd })))(args, ctx.cwd)
    if (result.status !== 0) throw failure(`git ${args.join(' ')} failed: ${result.stderr}`)
    if (verifyReceipt && !/wt-push-scope-check: .*— OK/.test(result.stdout + result.stderr)) throw failure('push succeeded but the wt-push-scope-check guard did not run')
  } finally { unregister?.(); cleanup() }
}

function removeBranch(ctx, record) {
  if (!new RegExp('^card/ci-[0-9a-f]{12}$').test(record.branch)) throw failure(`refusing branch deletion: ${record.branch}`)
  hookGuard(ctx)
  authorizedPush(ctx, ['push', ctx.args.remote, '--delete', record.branch], JSON.stringify({ maxCount: 0 }), false)
  record.branchDeleted = true
  save(ctx, record)
}

function runList(ctx, branch) {
  return checkedRunList(gh(ctx, 'run', 'list', '--workflow', ctx.args.workflow, '--branch', branch, '--json', RUN_FIELDS))
}

function freshEvidence(ctx, runId, sha) {
  const run = runView(ctx, runId, `databaseId,${EVIDENCE_FIELDS}`)
  // Leave malformed identity evidence to the verdict's existing mismatch checks.
  if (!COMMIT_ID.test(run.headSha)) return run
  // A foreign run must not supply the workflow roster or jobs used for collection.
  if (sha && verdictFromEvidence(run, sha).verdict === 'unchecked') return run
  const source = git(ctx, 'show', `${run.headSha}:.github/workflows/${ctx.args.workflow}`)
  run.expectedJobs = workflowJobNames(source)
  // Fetch each REST page with version-independent gh arguments, then validate the
  // complete count and unique identities before judging the run.
  run.jobs = readJobPages((page) => gh(ctx, 'api', `repos/${ctx.slug}/actions/runs/${runId}/jobs?filter=latest&per_page=${JOBS_PER_PAGE}&page=${page}`))
  return run
}

async function discoverRun(ctx, record) {
  const previous = runList(ctx, record.branch)
  const prior = new Set(previous.map((run) => run.databaseId))
  const token = dispatchToken()
  ghText(ctx, ['workflow', 'run', ctx.args.workflow, '--ref', record.branch, '-f', `wt_dispatch_id=${token}`])
  let fresh = []
  for (let attempt = 0; attempt < 90; attempt++) {
    fresh = runList(ctx, record.branch).filter((run) => !prior.has(run.databaseId) && run.event === 'workflow_dispatch' && run.displayTitle === token)
    if (fresh.length) break
    await ctx.io.sleep(2000)
  }
  if (fresh.length !== 1) throw failure(`expected exactly one new workflow_dispatch run, found ${fresh.length}`, 3)
  const run = fresh[0]
  ctx.print(`RUN id=${run.databaseId} url=${run.url} event=${run.event} headBranch=${run.headBranch} headSha=${run.headSha}`)
  if (run.headBranch !== record.branch || run.headSha !== record.sha) throw failure(`run evidence mismatch: headBranch=${run.headBranch} expected=${record.branch}; headSha=${run.headSha} expected=${record.sha}`, 3)
  Object.assign(record, { runId: run.databaseId, workflow: ctx.args.workflow, url: run.url, event: run.event, headBranch: run.headBranch, headSha: run.headSha, status: run.status })
  save(ctx, record)
  cancelSuperseded({ prior: previous, current: run, branch: record.branch,
    read: (id) => runView(ctx, id, 'databaseId,event,headBranch,status,workflowDatabaseId'),
    cancel: (id) => ghText(ctx, ['run', 'cancel', String(id)]), print: ctx.print })
}

// Polls GitHub until the run completes; returns the run, or null once the deadline passed (record marked timed_out).
async function pollUntilCompleted(ctx, record) {
  const deadline = ctx.io.now() + Number(ctx.args.timeoutMin) * 60000
  const seen = { jobs: new Set(), os: new Set(), failures: new Map() }
  for (;;) {
    const run = freshEvidence(ctx, record.runId, record.sha)
    const identity = verdictFromEvidence(run, record.sha)
    if (identity.verdict === 'unchecked') {
      if (run.status === 'completed') return run
      throw failure(`run ${record.runId} ${identity.reason}`, 3)
    }
    // Early lines are advisory: a failure here must never change the verdict nor strand the temporary branch.
    try { announceConcluded(ctx, record, run, seen) } catch (error) { ctx.print(`EARLY REPORT UNAVAILABLE: ${error.message}`) }
    if (run.status === 'completed') return run
    if (ctx.io.now() >= deadline) {
      record.status = 'timed_out'; save(ctx, record)
      ctx.print(`TIMEOUT: branch kept; collect with (POSIX shell; Git Bash on Windows):\nnode ${shellQuote(DISPATCHER)} collect --repo ${shellQuote(resolve(ctx.cwd))} --merge ${record.sha} --repo-slug ${shellQuote(ctx.slug.replace(/^github\.com\//, ''))} --workflow ${shellQuote(ctx.args.workflow)}`)
      return null
    }
    await ctx.io.sleep(30000)
  }
}

// Prints the failed jobs and their extracted tests; returns the gating and diagnostic failures.
function reportFailedJobs(ctx, record, failingJobs) {
  const tests = []
  const diagnostics = []
  for (const job of failingJobs) {
    const url = `${record.url}/job/${job.databaseId}`
    ctx.print(`FAILED JOB ${job.name}: ${url}`)
    let log = ''
    try { log = ghText(ctx, ['run', 'view', '--job', String(job.databaseId), '--log']) }
    catch (error) { ctx.print(`JOB LOG UNAVAILABLE ${job.name}: ${error.message}`) }
    const found = extractFailedTests(log)
    const gating = found.filter((item) => item.gating)
    if (!gating.length) ctx.print(`FAILED TEST (none extracted — read ${url})`)
    for (const item of gating) { ctx.print(`FAILED TEST [gating step: ${item.step}] ${item.test}`); tests.push(item) }
    const diagnostic = found.filter((item) => !item.gating)
    if (diagnostic.length) ctx.print(`DIAGNOSTIC FAILURES (did not block): ${job.name}`)
    for (const item of diagnostic) { ctx.print(`FAILED TEST [diagnostic step: ${item.step}] ${item.test}`); diagnostics.push(item) }
  }
  return { tests, diagnostics }
}

function reportRedRun(ctx, record, failingJobs) {
  const { tests, diagnostics } = reportFailedJobs(ctx, record, failingJobs)
  const blockingNames = tests.map((item) => `${item.test} [${item.step}]`).join('; ') || '(none extracted)'
  const blocker = `BLOCKER: host-layer merge ${record.sha} is red on cross-os run ${record.runId}; gating failed tests: ${blockingNames}; open a card and fix before release`
  ctx.print(blocker)
  const jobLines = failingJobs.map((job) => '- ' + job.name).join('\n')
  const testLines = tests.map((item) => `- ${item.test} (gating step: ${item.step})`).join('\n')
  const diagnosticLines = diagnostics.map((item) => `- ${item.test} (diagnostic step: ${item.step})`).join('\n')
  const draft = `# Cross-OS failure on ${record.sha}\n\nRun: ${record.url}\n\n${jobLines}\n\nBlocking failed tests (gating steps):\n${testLines || '- None extracted; read the failed job logs.'}\n\nDiagnostic failures (did not block):\n${diagnosticLines || '- None.'}\n`
  ctx.io.writeText(ctx.io.join(ctx.store, `${record.sha}.card.md`), draft)
}

function printRunSummary(ctx, run, incomplete, matrixIncomplete) {
  for (const job of run.jobs ?? []) ctx.print(`JOB ${job.name}: ${job.conclusion}`)
  if (incomplete) ctx.print(`${matrixIncomplete ? 'MATRIX INCOMPLETE' : 'MATRIX COMPLETE'}: ${incomplete}`)
  else reportSuccessfulDiagnostics(ctx, run.jobs ?? [])
}

function concludeRun(ctx, record, run) {
  const { verdict, reason, incomplete: matrixIncomplete } = verdictFromEvidence(run, record.sha)
  if (verdict === 'unchecked') throw failure(`run ${record.runId} ${reason}`, 3)
  record.status = run.status; record.conclusion = run.conclusion
  save(ctx, record)
  const incomplete = verdict === 'green' ? null : reason
  printRunSummary(ctx, run, incomplete, matrixIncomplete)
  if (incomplete) reportRedRun(ctx, record, (run.jobs ?? []).filter((job) => job.conclusion !== 'success'))
  save(ctx, record)
  return incomplete ? 1 : 0
}

async function collect(ctx, record) {
  if (!record.runId) throw failure(`no run id recorded for ${record.sha}`)
  const run = await pollUntilCompleted(ctx, record)
  if (!run) return 4
  let originalError
  let result
  try {
    result = concludeRun(ctx, record, run)
  } catch (error) {
    originalError = error
  } finally {
    // Once GitHub has completed, never strand the temporary branch on a storage error.
    try { removeBranch(ctx, record) }
    catch (error) { originalError ??= error }
  }
  if (originalError) throw originalError
  return result
}

// Every check that keeps the run free, before the first fetch, push or dispatch: the repository the push URL
// reaches is the one whose visibility is read, and no workflow the push can start uses a paid runner.
function assertFreeRun(ctx, sha) {
  const readGit = (args) => git(ctx, ...args)
  assertFreeDispatch({ repository: ctx.slug, workflow: ctx.args.workflow, sha, readGit,
    readGh: (args) => checked(ctx.io, ctx.cwd, 'gh', args), remedy: 'select a PUBLIC repository with --repo-slug <owner/repo>' })
}

function prepareRun(ctx, sha) {
  ctx.slug = ctx.args.dryRun && ctx.args.slug ? `github.com/${ctx.args.slug.replace(/^github\.com\//, '')}` : checkedTarget(ctx)
  if (!ctx.args.dryRun) assertFreeRun(ctx, sha)
  if (!ctx.args.dryRun) git(ctx, 'fetch', ctx.args.remote, 'main')
  const branch = ciBranchFor(sha)
  if (!ctx.args.dryRun && git(ctx, 'ls-remote', '--heads', ctx.args.remote, `refs/heads/${branch}`)) throw failure(`branch already exists: ${branch}`)
  const commits = lines(git(ctx, 'rev-list', '--end-of-options', `${ctx.args.remote}/main..${sha}`, '--'))
  const auth = ctx.io.join(ctx.gitDir, 'wt-push-authorized.json')
  if (ctx.args.dryRun) {
    ctx.print(`DRY-RUN branch=${branch} commits=${commits.join(',')} auth=${auth}`)
    ctx.print(`DRY-RUN git push ${ctx.args.remote} ${sha}:refs/heads/${branch}`)
    ctx.print(`DRY-RUN gh workflow run ${ctx.args.workflow} -R ${ctx.slug} --ref ${branch}`)
    return { branch, commits }
  }
  hookGuard(ctx)
  return { branch, commits }
}

async function run(ctx, sha) {
  const decision = decide(ctx, sha)
  const record = { sha, decision: decision.decision }
  if (decision.decision === 'skip') {
    if (!readRecord(ctx, sha)?.runId && !ctx.args.dryRun) save(ctx, record)
    return 'skip'
  }
  const { branch, commits } = prepareRun(ctx, sha)
  if (ctx.args.dryRun) return 'dry-run'
  record.branch = branch
  try {
    authorizedPush(ctx, ['push', ctx.args.remote, `${sha}:refs/heads/${branch}`], JSON.stringify({ commits }), true)
    await discoverRun(ctx, record)
    return await collect(ctx, record)
  } catch (error) {
    if (git(ctx, 'ls-remote', '--heads', ctx.args.remote, `refs/heads/${branch}`)) removeBranch(ctx, record)
    throw error
  }
}

function releaseCheck(ctx) {
  const base = ctx.args.base ?? `${ctx.args.remote}/main`
  const ref = ctx.args.ref ?? 'HEAD'
  const source = ctx.args.pathsFile ?? `${shaOf(ctx, ref)}:${LIST}`
  let data
  if (ctx.args.pathsFile) {
    if (!ctx.io.exists(source)) throw failure(`missing paths list ${source}; default is ${ref}:${LIST}`)
    data = ctx.io.readText(source)
  } else {
    const shown = ctx.io.run('git', ['show', source], { cwd: ctx.cwd })
    if (shown.status !== 0) throw failure(`missing ${source}; override with --paths-file <file>`)
    data = shown.stdout
  }
  const commits = lines(git(ctx, 'rev-list', '--topo-order', '--end-of-options', `${base}..${ref}`, '--'))
  let verdict = null
  for (const sha of commits) {
    const decision = decide(ctx, sha, false, { source, data })
    if (decision.decision !== 'run') continue
    const record = readRecord(ctx, sha)
    if (!verdict && record?.runId && record.workflow === ctx.args.workflow) { verdict = record; continue }
    if (!verdict) ctx.print(`UNCHECKED ${sha} ${git(ctx, 'show', '-s', '--format=%s', sha)}`)
  }
  if (!verdict) { ctx.print('RESULT: unchecked no recorded host-layer run; missing run is not a regression'); return 0 }
  const state = freshEvidence(ctx, verdict.runId)
  const judged = verdictFromEvidence(state, verdict.sha)
  if (judged.verdict === 'green') { ctx.print(`RESULT: green run=${verdict.runId}`); return 0 }
  if (judged.verdict === 'pending') { ctx.print(`RESULT: pending run=${verdict.runId}`); return 5 }
  if (judged.verdict === 'unchecked') { ctx.print(`EVIDENCE MISMATCH: ${judged.reason}`); ctx.print(`RESULT: mismatch run=${verdict.runId}`); return 3 }
  ctx.print(`${judged.incomplete ? 'MATRIX INCOMPLETE' : 'MATRIX COMPLETE'}: ${judged.reason}`)
  ctx.print(`BLOCKER: host-layer merge ${verdict.sha} cross-os run ${verdict.runId} conclusion=${state.conclusion}`)
  ctx.print(`RESULT: red run=${verdict.runId}`)
  return 1
}

export async function dispatch(argv, { io = commandIO, print = console.log } = {}) {
  let ctx
  try {
    const args = options(argv)
    if (['run', 'collect'].includes(args.command) && args.remote !== 'public') throw failure(`only public is protected by the pre-push hook; refusing remote ${args.remote}`)
    const cwd = args.repo ?? process.cwd()
    ctx = { args, cwd, io, print }
    ctx.gitDir = git(ctx, 'rev-parse', '--absolute-git-dir')
    const common = git(ctx, 'rev-parse', '--git-common-dir')
    ctx.store = io.join(isAbsolute(common) ? common : io.join(cwd, common), 'wt-crossos')
    const sha = args.merge && shaOf(ctx, args.merge)
    if (args.command === 'decide') {
      const decision = decide(ctx, sha)
      print(`RESULT: ${decision.decision}`)
      return 0
    }
    ctx.slug = slugFor(ctx)
    if (args.command === 'release-check') return releaseCheck(ctx)
    if (args.command === 'collect') {
      const record = readRecord(ctx, sha)
      if (!record) throw failure(`missing run record for ${sha}`)
      const code = await collect(ctx, record)
      print(`RESULT: ${RESULTS[code]} run=${record.runId}`)
      return code
    }
    const result = await run(ctx, sha)
    const code = typeof result === 'number' ? result : 0
    print(`RESULT: ${typeof result === 'string' ? result : RESULTS[code]}`)
    return code
  } catch (error) {
    const output = ctx?.print ?? print
    output(`ERROR: ${error.message}`)
    const code = error.code && Number.isInteger(error.code) ? error.code : 2
    output(`RESULT: ${RESULTS[code] ?? 'error'}`)
    return code
  }
}
