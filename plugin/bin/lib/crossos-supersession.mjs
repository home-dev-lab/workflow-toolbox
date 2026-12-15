const validId = (id) => /^[1-9]\d*$/.test(String(id))
const active = (run) => ['queued', 'in_progress', 'waiting', 'pending', 'requested'].includes(run.status)
const sameDispatch = (run, current, branch) => run.event === 'workflow_dispatch' && current.event === 'workflow_dispatch'
  && run.headBranch === branch && current.headBranch === branch && run.workflowDatabaseId === current.workflowDatabaseId

function superseded(run, current, branch) {
  if (!validId(run?.databaseId) || !validId(current?.databaseId) || !validId(current.workflowDatabaseId)) return false
  return BigInt(run.databaseId) < BigInt(current.databaseId) && active(run)
    && sameDispatch(run, current, branch)
}

function cancelOne(candidate, { current, branch, read, cancel, print }) {
  const fresh = read(candidate.databaseId)
  if (fresh?.databaseId !== candidate.databaseId || !superseded(fresh, current, branch)) return
  cancel(candidate.databaseId)
  print(`CANCELLED superseded run=${candidate.databaseId} branch=${branch} newer=${current.databaseId}`)
}

// Only runs observed before dispatch can be superseded. Re-read each candidate
// immediately before cancellation; foreign, completed and ambiguous runs stay alone.
// Cancelling is a saving, never a verdict: a failed read or cancel is reported and skipped,
// so it can neither fail the new run nor delete its branch.
export function cancelSuperseded({ prior, current, branch, read, cancel, print }) {
  for (const candidate of prior) {
    if (!superseded(candidate, current, branch)) continue
    try { cancelOne(candidate, { current, branch, read, cancel, print }) }
    catch (error) { print(`CANCEL SKIPPED run=${candidate.databaseId}: ${error instanceof Error ? error.message : String(error)}`) }
  }
}
