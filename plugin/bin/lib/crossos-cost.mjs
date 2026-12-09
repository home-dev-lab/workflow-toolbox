import { parse } from './vendor/yaml.mjs'
import { assertGithubHost, defaultBranchHead, githubArgs } from './crossos-github.mjs'
import { assertDispatchCorrelation } from './crossos-identity.mjs'

// Standard GitHub-hosted labels, free on public repositories ("Use of the standard GitHub-hosted runners is free
// and unlimited on public repositories"): the workflow-label table of
// https://docs.github.com/en/actions/how-tos/write-workflows/choose-where-workflows-run/choose-the-runner-for-a-job
// plus macos-14. Larger runners are never inferred from an OS prefix: they are billed even on public repositories.
const STANDARD = new Set(['ubuntu-slim', 'ubuntu-latest', 'ubuntu-26.04', 'ubuntu-24.04', 'ubuntu-22.04',
  'ubuntu-26.04-arm', 'ubuntu-24.04-arm', 'ubuntu-22.04-arm', 'windows-latest', 'windows-2025', 'windows-2025-vs2026',
  'windows-2022', 'windows-11-arm', 'windows-11-vs2026-arm', 'macos-latest', 'macos-26', 'macos-15', 'macos-14',
  'macos-26-intel', 'macos-15-intel', 'xcode-27'])
const WORKFLOWS = '.github/workflows'
const GITHUB_URL = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com(?::22)?\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i

const unreadable = (repository) => new Error(`visibility for repository ${repository} could not be read; run gh repo view ${repository} --json visibility and retry`)

export function assertPublicRepository(read, repository, remedy = 'target a PUBLIC repository') {
  let visibility
  try { visibility = JSON.parse(read(githubArgs(repository, ['repo', 'view', repository, '--json', 'visibility'])))?.visibility }
  catch { throw unreadable(repository) }
  if (typeof visibility !== 'string' || !visibility) throw unreadable(repository)
  if (visibility !== 'PUBLIC') throw new Error(`repository ${repository} visibility=${visibility}; refusing paid CI; ${remedy}`)
}

function matrixLabels(job, key, id, expression) {
  const matrix = job.strategy?.matrix
  if (!matrix || typeof matrix !== 'object' || Array.isArray(matrix)) throw new Error(`job ${id}: unresolved runs-on ${expression}`)
  const axis = matrix[key]
  const include = matrix.include
  checkMatrixList(axis, id, expression)
  checkMatrixList(include, id, expression)
  const values = [...(axis ?? []), ...(include ?? []).map((entry) => entry?.[key] ?? (axis ? [] : undefined)).flat()]
  if (!values.length || values.some((value) => typeof value !== 'string')) throw new Error(`job ${id}: unresolved runs-on ${expression}`)
  return values
}

function checkMatrixList(value, id, expression) {
  if (value !== undefined && (!Array.isArray(value) || !value.length)) throw new Error(`job ${id}: unresolved runs-on ${expression}`)
}

const nonemptyJobs = (jobs) => jobs && typeof jobs === 'object' && !Array.isArray(jobs) && Object.keys(jobs).length

function runnerLabels(value, job, id) {
  if (Array.isArray(value)) {
    if (!value.length) throw new Error(`job ${id}: unsupported runs-on []`)
    return value.flatMap((label) => runnerLabels(label, job, id))
  }
  if (typeof value !== 'string') throw new Error(`job ${id}: unsupported runs-on ${JSON.stringify(value)}`)
  if (!value.includes('${{')) return [value]
  const match = /^\$\{\{\s*matrix\.([A-Za-z_][A-Za-z0-9_-]*)\s*\}\}$/.exec(value)
  if (!match) throw new Error(`job ${id}: unresolved runs-on ${value}`)
  return matrixLabels(job, match[1], id, value)
}

export function assertStandardWorkflow(source) {
  const workflow = parse(source)
  const jobs = workflow?.jobs
  if (!nonemptyJobs(jobs)) throw new Error('Workflow has no jobs')
  for (const [id, job] of Object.entries(jobs)) {
    if (!job || job.uses) throw new Error(`job ${id}: unsupported runs-on in reusable workflow`)
    for (const label of runnerLabels(job['runs-on'], job, id)) {
      if (!STANDARD.has(label)) throw new Error(`job ${id}: runs-on ${label} is not a standard GitHub-hosted runner; replace it with an allowed standard label and retry`)
    }
  }
}

function checkWorkflowFile(readGit, sha, file) {
  let source
  try { source = readGit(['show', `${sha}:${file}`]) }
  catch { throw new Error(`workflow ${file} could not be read at ${sha}; commit it and retry`) }
  try { assertStandardWorkflow(source) }
  catch (error) { throw new Error(`workflow ${file}: ${error.message}`) }
}

// A push starts every workflow of the pushed commit whose trigger matches, not only the one dispatched afterwards,
// so every top-level workflow file at that commit is checked. GitHub reads no workflow from a subdirectory.
export function assertStandardWorkflows({ readGit, sha, dispatched }) {
  if (dispatched !== undefined && !/^[\w.-]+\.ya?ml$/.test(dispatched)) throw new Error(`unsupported workflow ${dispatched}; select a workflow filename such as cross-os.yml`)
  const files = readGit(['ls-tree', '-z', '--name-only', sha, '--', `${WORKFLOWS}/`]).split('\0')
    .filter((file) => /\.ya?ml$/.test(file))
  if (dispatched !== undefined && !files.includes(`${WORKFLOWS}/${dispatched}`)) {
    throw new Error(`workflow ${dispatched} could not be read at ${sha}; commit ${WORKFLOWS}/${dispatched} and retry`)
  }
  for (const file of files) checkWorkflowFile(readGit, sha, file)
}

export function assertFreeDispatch({ readGh, readGit, repository, workflow, sha, remedy, remote = 'public' }) {
  assertPublicRepository(readGh, repository, remedy)
  assertStandardWorkflows({ readGit, sha, dispatched: workflow })
  if (workflow) assertDispatchCorrelation(readGit(['show', `${sha}:${WORKFLOWS}/${workflow}`]))
  assertDownstreamWorkflows({ readGh, readGit, repository, remote })
}

export function assertDownstreamWorkflows({ readGh, readGit, repository, remote }) {
  const sha = defaultBranchHead(readGh, repository)
  readGit(['fetch', '--no-tags', remote, sha])
  const files = readGit(['ls-tree', '-z', '--name-only', sha, '--', `${WORKFLOWS}/`]).split('\0').filter((file) => /\.ya?ml$/.test(file))
  for (const file of files) {
    const source = readGit(['show', `${sha}:${file}`])
    const trigger = parse(source)?.on
    // Every workflow_run is conservatively checked, including chained downstream workflows.
    if (trigger === 'workflow_run' || (Array.isArray(trigger) ? trigger.includes('workflow_run') : trigger && Object.hasOwn(trigger, 'workflow_run'))) checkWorkflowFile(readGit, sha, file)
  }
}

function githubRepository(url) {
  const slug = GITHUB_URL.exec(String(url).trim())?.[1]
  return slug ? `github.com/${slug}` : null
}

// The repository a push really reaches: the push URL (pushurl when set), never the fetch URL.
export function pushRepository(readGit, remote) {
  assertGithubHost()
  const urls = readGit(['remote', 'get-url', '--push', '--all', remote]).split(/\r?\n/).map((url) => url.trim()).filter(Boolean)
  const repository = urls.length === 1 ? githubRepository(urls[0]) : null
  if (!repository) throw new Error(`cannot identify the one GitHub repository remote ${remote} pushes to (push URLs: ${urls.join(', ') || 'none'}); set a single github.com push URL and retry`)
  return repository
}

export function assertPushTarget(readGit, remote, repository) {
  const target = pushRepository(readGit, remote)
  const checked = repository.includes('github.com/') ? repository : `github.com/${repository}`
  if (target.toLowerCase() !== checked.toLowerCase()) {
    throw new Error(`remote ${remote} pushes to ${target}, not the checked repository ${checked}; refusing paid CI; make --repo-slug and the push URL name the same repository`)
  }
  return target
}
