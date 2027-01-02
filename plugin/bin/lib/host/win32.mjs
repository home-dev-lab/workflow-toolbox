import { processSnapshotFailure } from './process-snapshot-failure.mjs'

const PROCESS_TABLE_SCRIPT = [
  '$now = Get-Date;',
  'Get-CimInstance Win32_Process | ForEach-Object {',
  '  [ordered]@{ pid = $_.ProcessId; ppid = $_.ParentProcessId;',
  "    processGroup = [ordered]@{ status = 'unsupported'; nearestConcept = 'process tree rooted at a PID' };",
  "    state = if ($null -eq $_.ExecutionState) { 'not_reported' } else { [string]$_.ExecutionState };",
  '    elapsedSeconds = if ($null -eq $_.CreationDate) { $null } else { [math]::Round(($now - $_.CreationDate).TotalSeconds, 3) };',
  '    executableName = $_.Name }',
  '} | ConvertTo-Json -Depth 4 -Compress',
].join(' ')
const PROCESS_READ_TIMEOUT_MS = 5_000
const PROCESS_SNAPSHOT_SCRIPT = "$now = Get-Date; Get-CimInstance Win32_Process | ForEach-Object { $elapsed = if ($null -eq $_.CreationDate) { -1 } else { [math]::Round(($now - $_.CreationDate).TotalMilliseconds) }; $start = if ($null -eq $_.CreationDate) { -1 } else { [DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds() }; '{0} {1} {2} {3} {4}' -f $_.ProcessId,$_.ParentProcessId,$elapsed,$start,$_.CommandLine }"
export const processRelationshipOperation = { command: 'pwsh', args: ['-NoProfile', '-NonInteractive', '-Command', PROCESS_TABLE_SCRIPT] }
export const processSnapshotOperation = { command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', PROCESS_SNAPSHOT_SCRIPT] }

export function parseProcessRelationships(result) {
  if (result.status !== 0) return { status: 'unavailable', processes: [], reason: `process table command exited ${String(result.status)}` }
  try {
    const parsed = String(result.stdout ?? '').trim() ? JSON.parse(result.stdout) : []
    const rows = Array.isArray(parsed) ? parsed : [parsed]
    const processes = rows.map((row) => ({
      pid: Number(row.pid), parentPid: Number(row.ppid), processGroupId: null,
      state: String(row.state), elapsedSeconds: row.elapsedSeconds === null ? null : Number(row.elapsedSeconds),
      executableName: String(row.executableName),
    })).filter((row) => Number.isSafeInteger(row.pid) && Number.isSafeInteger(row.parentPid))
    return { status: 'known', processes }
  } catch {
    return { status: 'unavailable', processes: [], reason: 'process table output was not valid JSON' }
  }
}

export function readProcessRelationships(invoke) {
  return parseProcessRelationships(invoke.run(processRelationshipOperation.command, processRelationshipOperation.args, { timeout: PROCESS_READ_TIMEOUT_MS }))
}

export function readProcessSnapshot(invoke, options = {}) {
  const result = readSnapshotCommand(invoke, options)
  const failure = processSnapshotFailure(result, processSnapshotOperation.command)
  if (failure) return failure
  const processes = String(result.stdout ?? '').split(/\r?\n/).flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(.+)$/.exec(line)
    return match && Number(match[3]) >= 0 && Number(match[4]) >= 0
      ? [{ pid: Number(match[1]), ppid: Number(match[2]), elapsedMs: Number(match[3]), startTime: Number(match[4]), startIdentity: Number(match[4]), command: match[5] }]
      : []
  })
  return { supported: true, processes }
}

// The first attempt always gets the full read timeout. A timeout, and nothing else, is tried again while the
// caller's shared budget lasts. An extra attempt gets the remaining allowance: repeatedly capping it at
// five seconds prevents a slow listing from ever finishing. Several listings share the charged object.
function readSnapshotCommand(invoke, { retryBudget = { remainingMs: 0 } } = {}) {
  const now = invoke.now ?? (() => performance.now())
  const attempt = (timeout) => invoke.run(processSnapshotOperation.command, processSnapshotOperation.args, { timeout })
  let result = attempt(PROCESS_READ_TIMEOUT_MS)
  while (result.error?.code === 'ETIMEDOUT' && retryBudget.remainingMs >= 1) {
    const timeout = Math.floor(retryBudget.remainingMs)
    const started = now()
    result = attempt(timeout)
    const elapsed = now() - started
    // A timed-out attempt costs at least its timeout, so a clock that stands still cannot retry forever.
    retryBudget.remainingMs -= result.error?.code === 'ETIMEDOUT' ? Math.max(timeout, elapsed) : elapsed
  }
  return result
}

export const resolveCanonicalPath = (invoke, input) => invoke.realpath(input)
// The captured native tree operation is forced: console processes have no
// portable graceful tree termination equivalent on Windows.
export const endProcessFamily = (invoke, pid) => invoke.killTree(pid, true)
export const forceEndProcessFamily = (invoke, pid) => invoke.killTree(pid, true)
