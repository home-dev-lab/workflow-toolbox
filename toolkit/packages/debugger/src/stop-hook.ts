// IMPURE entry for the Stop-hook auto-surfacing of the workflow audit report. Bundled by
// `pnpm debugger:build` into plugin/bin/wt-stop-hook.mjs and registered as the plugin's
// `Stop` hook. Held out of `pnpm test` (no .test.ts peer); every decision it makes is in
// the pure, unit-tested stop-detect.ts / stop-surface.ts.
//
// Contract: read the Stop payload from stdin, detect which background workflow runs just
// finished (diff against persisted per-session state), and — per the HYBRID design —
// ALWAYS print a systemMessage notice, plus a decision:"block" + compact reason ONLY when
// a finished run looks like trouble. The audit FOLDER is written only when
// $DWT_WORKFLOW_LOG_DIR is set. MUST NEVER break the session: any error → leave one stderr trace,
// print `{}`, exit 0.

import { findJournalByTaskId, transcriptDirFor } from './source.js'
import { naturalExit } from '../../../../plugin/bin/lib/natural-exit.mjs'
import { readHookPayload } from '../../../../plugin/bin/lib/host/read-hook-payload.mjs'
import { parseJournal, agentEvents } from './journal.js'
import { diagnoseRun } from './diagnose.js'
import { buildAuditReport } from './report.js'
import { formatAuditReportMarkdown } from './report-format.js'
import { resolveLogDir, writeAuditFolder, scanTranscripts } from './audit-folder.js'
import { parseStopPayload, planStopActions } from './stop-detect.js'
import {
  buildFullSurface,
  buildProvisionalSurface,
  decideSurface,
  mergeStopSurfaces,
  renderHookOutput,
  type StopSurface,
} from './stop-surface.js'
import {
  readStopState,
  writeStopState,
  readReportedRuns,
  writeReportedRuns,
  readGivenUpTasks,
  writeGivenUpTasks,
} from './stop-state.js'

function emit(output: string): void {
  process.stdout.write(output)
  naturalExit(0, process.stdin)
}

function readStopInput(input: Record<string, unknown> | null) {
  try {
    if (typeof input?.agent_id === 'string' && input.agent_id) {
      naturalExit(0, process.stdin)
      return null
    }
    return parseStopPayload(input)
  } catch {
    emit('{}')
    return null
  }
}

function surfaceStop(payload: ReturnType<typeof parseStopPayload>) {
  // No session id → we can't persist the diff state; surface nothing rather than risk a
  // stateless block-loop. (The launching session's `wt:report` still covers this run.)
  if (payload.sessionId === null) {
    emit('{}')
    return
  }
  const sessionId = payload.sessionId
  const cwd = payload.cwd ?? process.cwd()

  const state = readStopState(sessionId)
  // Durable, PROJECT-scoped set of runIds already surfaced — survives a mid-session sessionId
  // change (auto-compaction can spawn a new UUID, claude-code#65796), which would otherwise reset
  // the per-session `reported` set and replay every still-listed finished run.
  const reportedRuns = new Set(readReportedRuns(cwd))
  // Durable, PROJECT-scoped set of taskIds we gave up resolving because the journal was NEVER
  // readable (VANISHED runs). reported-runs keys on runId, which such a run never yields, so it
  // needs its own taskId-keyed set to suppress the cross-session provisional replay (#65796) —
  // WITHOUT permanently silencing it: resolution is still re-attempted every Stop, so a journal
  // that later becomes readable (a transient failure that healed) still surfaces its full report.
  const givenUpTasks = new Set(readGivenUpTasks(cwd))
  const changes = { reportedRuns: false, givenUpTasks: false }
  const { toResolve, running } = planStopActions(state.pending, payload.workflows)

  const surfaces: StopSurface[] = []
  const stillPending: string[] = []

  for (const id of toResolve) {
    resolveTask(id, { state, cwd, reportedRuns, givenUpTasks, changes, surfaces, stillPending, payload })
  }

  // When we are ALREADY inside a block-continuation, keep notices but drop the block.
  const finalSurfaces = payload.stopHookActive ? surfaces.map((s) => ({ ...s, block: false })) : surfaces
  state.pending = [...new Set([...running, ...stillPending])]
  writeStopState(sessionId, state)
  if (changes.reportedRuns) writeReportedRuns(cwd, [...reportedRuns])
  if (changes.givenUpTasks) writeGivenUpTasks(cwd, [...givenUpTasks])
  emit(renderHookOutput(mergeStopSurfaces(finalSurfaces)))
}

type ResolutionContext = {
  state: ReturnType<typeof readStopState>
  cwd: string
  reportedRuns: Set<string>
  givenUpTasks: Set<string>
  changes: { reportedRuns: boolean; givenUpTasks: boolean }
  surfaces: StopSurface[]
  stillPending: string[]
  payload: ReturnType<typeof parseStopPayload>
}

function resolveTask(id: string, context: ResolutionContext) {
    const { state, cwd, reportedRuns, givenUpTasks, surfaces, payload } = context
    if (state.reported.includes(id)) return
    const tries = (state.tries[id] ?? 0) + 1
    state.tries[id] = tries

    const resolved = findJournalByTaskId(id, { cwd })
    const runId = resolved?.runId ?? null
    // Cross-session guard: this run was already conclusively surfaced (possibly under a different
    // sessionId, before an auto-compaction UUID change) — don't replay it. Keyed on the stable
    // runId, so a fresh (post-UUID-change) per-session state can't re-announce it.
    if (runId !== null && reportedRuns.has(runId)) {
      state.reported.push(id)
      delete state.tries[id]
      return
    }
    const { journal, diagnosis } = diagnoseResolved(resolved)
    // Durable VANISHED-run guard: we already conclusively gave up on this taskId in a PRIOR session
    // (its journal was never readable). If it is STILL unresolvable, suppress the provisional replay
    // — that cross-session re-announce is the #65796 noise. But if the journal has since become
    // readable (a transient read failure that healed), fall through and surface the full report: the
    // give-up must never permanently silence a run that can now be audited.
    if (diagnosis === null && givenUpTasks.has(id)) {
      state.reported.push(id)
      delete state.tries[id]
      return
    }
    const decision = decideSurface(diagnosis, tries)

    appendSurface(decision, resolved, journal, diagnosis, id, payload, surfaces)

    finishTask(decision.conclusive, id, runId, context)
}

function diagnoseResolved(resolved: ReturnType<typeof findJournalByTaskId>) {
  const journal = resolved ? parseJournal(resolved.text) : null
  const diagnosis = journal ? diagnoseRun(journal) : null
  return { journal, diagnosis }
}

function finishTask(conclusive: boolean, id: string, runId: string | null, context: ResolutionContext) {
  const { state, reportedRuns, givenUpTasks, changes, stillPending } = context
  if (conclusive) {
    state.reported.push(id)
    delete state.tries[id]
    recordConclusive(id, runId, reportedRuns, givenUpTasks, changes)
  } else {
    stillPending.push(id)
  }
}

function appendSurface(
  decision: ReturnType<typeof decideSurface>,
  resolved: ReturnType<typeof findJournalByTaskId>,
  journal: ReturnType<typeof parseJournal> | null,
  diagnosis: ReturnType<typeof diagnoseRun> | null,
  id: string, payload: ResolutionContext['payload'], surfaces: StopSurface[],
) {
  if (decision.surface === 'full' && resolved && journal && diagnosis) {
    surfaces.push(fullSurface(resolved, journal, diagnosis))
  } else if (decision.surface === 'provisional') {
    const task = payload.workflows.find((w) => w.id === id)
    surfaces.push(buildProvisionalSurface({ id, name: task?.name ?? null }))
  }
}

function fullSurface(
  resolved: NonNullable<ReturnType<typeof findJournalByTaskId>>,
  journal: NonNullable<ReturnType<typeof parseJournal>>,
  diagnosis: NonNullable<ReturnType<typeof diagnoseRun>>,
) {
      // best-effort transcript present-set + sources, then optional disk folder. Token usage is
      // read ONLY when the full report.md will be rendered (a disk folder is configured) — the
      // compact Stop surface doesn't show the breakdown, so skip the reads otherwise.
      const tdir = transcriptDirFor(resolved.path, resolved.runId)
      const agentIds = agentEvents(journal)
        .map((a) => a.agentId)
        .filter((id): id is string => typeof id === 'string')
      const logDir = resolveLogDir(process.env)
      // Always scan for tool denials AND auto-compaction (a silently-degraded or over-scoped run
      // reads `completed-ok` in the journal — the transcript is the only on-disk signal; the read
      // already happens for denials, so compaction is free). Token usage stays gated on a
      // configured log dir since it's only rendered into the disk report.md.
      const { presentTranscripts, transcriptSources, usageByAgent, denialsByAgent, compactionByAgent, delegationByAgent } =
        scanTranscripts(tdir, agentIds, {
          withUsage: logDir !== null,
          withDenials: true,
          withCompaction: true,
          withDelegation: true,
        })
      const report = buildAuditReport(journal, {
        presentTranscripts,
        usageByAgent,
        denialsByAgent,
        compactionByAgent,
        delegationByAgent,
      })

      const diskDir = auditDiskDir(logDir, report, resolved, transcriptSources)
      return buildFullSurface({ runId: resolved.runId, report, diagnosis, diskDir })
}

function auditDiskDir(
  logDir: ReturnType<typeof resolveLogDir>,
  report: ReturnType<typeof buildAuditReport>,
  resolved: NonNullable<ReturnType<typeof findJournalByTaskId>>,
  transcriptSources: Parameters<typeof writeAuditFolder>[0]['transcriptSources'],
) {
      let diskDir: string | null = null
      if (logDir) {
        // Same report.md body wt:report writes — only built when a disk folder is configured.
        const markdown = formatAuditReportMarkdown(report, { journalPath: resolved.path })
        const result = writeAuditFolder({
          baseDir: logDir.baseDir,
          runId: resolved.runId,
          markdown,
          journalText: resolved.text,
          transcriptSources,
        })
        if (result.written && result.dir) diskDir = result.dir
      }

      return diskDir
}

function recordConclusive(
  id: string, runId: string | null, reportedRuns: Set<string>, givenUpTasks: Set<string>,
  changes: ResolutionContext['changes'],
) {
      // Record the run durably so a later sessionId change can't replay it. A resolved run is keyed
      // by its stable runId; a run we gave up on (never-readable journal, runId null) is keyed by
      // taskId in the given-up set instead — otherwise it re-announces once per UUID change.
      if (runId !== null) {
        if (!reportedRuns.has(runId)) {
          reportedRuns.add(runId)
          changes.reportedRuns = true
        }
      } else if (!givenUpTasks.has(id)) {
        givenUpTasks.add(id)
        changes.givenUpTasks = true
      }
}

async function main(): Promise<void> {
  let input
  try {
    input = await readHookPayload(process.stdin) as Record<string, unknown> | null
  } catch {
    emit('{}')
    return
  }
  const payload = readStopInput(input)
  if (payload === null) return
  surfaceStop(payload)
}

const stopHookSelfTest = process.env.WT_FAIL_OPEN_TRACE_SELF_TEST
const stopHookEntry = stopHookSelfTest === '*' || stopHookSelfTest === 'wt-stop-hook.mjs'
  ? Promise.reject(new Error('forced fail-open self-test for wt-stop-hook.mjs'))
  : main()

stopHookEntry.catch((error) => {
  try {
    process.stderr.write(`wt-stop-hook.mjs: FAILED OPEN - ${error instanceof Error ? error.message : String(error)}\n`)
  } catch {
    // Writing the trace must not itself become the reason the hook fails closed.
  }
  process.stdout.write('{}')
  naturalExit(0, process.stdin)
})
