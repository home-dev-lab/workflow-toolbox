// gate-red-repair.workflow.ts — repair the reds a merge gate pinned on a batch.
//
// Shape (each agent pinned to a model, an effort and an agentType per role; every
// result the orchestrator reads carries a schema with a `couldNotVerify` field):
//
//   Parse    — plain code over the gate's RED / BASE-COMPARE / VERDICT lines. Only
//              `batch-broke` files go on; every other verdict is listed as "not this
//              batch's" with no agent spent. Lines come inline (`gateLines`, zero
//              agents) or from ONE read-only extractor agent when only the path is given
//              (the sandbox has no filesystem).
//   Diagnose — one READ-ONLY agent per selected red file: failing tests, cause file:line,
//              originating commit chosen from the batch's commit list.
//   Group    — plain code: (originating commit, cause file) → one cause.
//   Fix      — per cause, the dev-implement check loop (loopUntilDone, maxIterations):
//              a fixer (the only role that edits code) works on the ORIGINATING branch in
//              its own worktree, red first, one test file at a time, signed commit; then an
//              independent READ-ONLY checker re-reads the patch and the logs the commands
//              wrote. Causes on one branch run in sequence (shared worktree), branches in
//              parallel.
//   Verify   — ONE runner: a fresh merge of the batch tip with the accepted fix commits,
//              then ONE job over every selected red file.
//   Report   — plain code.
//
// Sampling and batching: `maxFiles` + `fileOffset` window the batch-broke list,
// `maxCauses` bounds the fix stage, `stopAfter` ends the run early (parse | diagnose |
// fix | verify). The worst-case agent count is computed before the first diagnose agent
// and the run refuses when it exceeds the 1000-agent lifetime cap.

import { defineWorkflow } from '@workflow-toolbox/build/define'
import { loopUntilDone, warn } from '@workflow-toolbox/patterns'
import type { WorkflowRuntime } from '@workflow-toolbox/runtime'
import { parseInput } from './gate-red-repair-input.js'
import type { Cause, GateRedRepairInput, ParsedGate, Projection, Role, Selection, Unattributed } from './gate-red-repair-lib.js'
import {
  assertWithinCap, causesByBranch, fillFiles, groupCauses, parseGateLines, projectAgents, selectFiles, slug,
} from './gate-red-repair-lib.js'
import { checkPrompt, diagnosePrompt, fixPrompt, loadPrompt, rerunPrompt } from './gate-red-repair-prompts.js'
import type { CheckResult, DiagnoseResult, FixResult, LoadResult, RerunResult } from './gate-red-repair-schemas.js'
import { CHECK_SCHEMA, DIAGNOSE_SCHEMA, FIX_SCHEMA, LOAD_SCHEMA, RERUN_SCHEMA } from './gate-red-repair-schemas.js'

interface FixOutcome {
  causeId: string
  branch: string
  originatingCommit: string
  causeFile: string
  files: string[]
  status: 'accepted' | 'rejected' | 'blocked' | 'not-fixed' | 'agent-died'
  iterations: number
  fix: FixResult | null
  check: CheckResult | null
}

interface GateRedRepairOutput {
  gate: { verdict: string; base: string; ref: string; redCount: number }
  batchBroke: string[]
  selection: Selection
  notThisBatch: ParsedGate['notThisBatch']
  unclassifiedRed: string[]
  projection: Projection
  loadCouldNotVerify: string | null
  diagnoses: Array<{ file: string; diagnosis: DiagnoseResult | null }>
  causes: Array<Omit<Cause, 'diagnoses'>>
  unattributed: Unattributed[]
  fixes: FixOutcome[]
  rerun: RerunResult | null
  rerunCommand: string
  stoppedAfter: GateRedRepairInput['stopAfter']
  warnings: string[]
}

function opts(input: GateRedRepairInput, role: Role, label: string, phase: string) {
  const r = input.routing[role]
  return { label: `gate-red-repair:${role}:${label}`, phase, model: r.model, effort: r.effort, agentType: r.agentType }
}

async function loadLines(
  rt: WorkflowRuntime, input: GateRedRepairInput, warnings: string[],
): Promise<{ lines: string[]; couldNotVerify: string | null }> {
  if (input.gateLines !== null) return { lines: input.gateLines, couldNotVerify: null }
  const res = await rt.agent<LoadResult>(loadPrompt(input), { schema: LOAD_SCHEMA, ...opts(input, 'load', 'gate-log', 'Parse') })
  if (res === null) throw new Error(`gate-red-repair: the gate-log extractor returned nothing for ${input.gateLogPath}`)
  if (res.couldNotVerify.trim() !== '' && res.couldNotVerify.trim() !== 'none') {
    warn(rt, warnings, `gate-red-repair: extractor could not verify: ${res.couldNotVerify}`)
  }
  return { lines: res.lines, couldNotVerify: res.couldNotVerify }
}

async function diagnoseAll(
  rt: WorkflowRuntime, input: GateRedRepairInput, gate: ParsedGate, files: string[], warnings: string[],
): Promise<Array<{ file: string; diagnosis: DiagnoseResult | null }>> {
  const results = await rt.parallel(files.map((file) => () =>
    rt.agent<DiagnoseResult>(diagnosePrompt(input, gate, file), {
      schema: DIAGNOSE_SCHEMA, ...opts(input, 'diagnose', file, 'Diagnose'),
    })))
  const lost = results.filter((r) => r === null).length
  if (lost > 0) warn(rt, warnings, `gate-red-repair: ${lost} of ${files.length} diagnose agents returned nothing`)
  return files.map((file, i) => ({ file, diagnosis: results[i] ?? null }))
}

interface LoopState { fix: FixResult | null; check: CheckResult | null; lastFailure: string; stop: FixOutcome['status'] | null }

function tickAfterFix(state: LoopState, fix: FixResult | null): LoopState | null {
  if (fix === null) return { ...state, stop: 'agent-died' }
  if (fix.status === 'blocked') return { ...state, fix, stop: 'blocked' }
  if (fix.status === 'not-fixed') return { ...state, fix, lastFailure: `fixer reported not-fixed: ${fix.note}` }
  return null
}

function tickAfterCheck(state: LoopState, fix: FixResult, check: CheckResult | null): LoopState {
  if (check === null) return { ...state, fix, lastFailure: 'the checker returned nothing; re-verify your evidence files' }
  if (check.verdict === 'accept') return { ...state, fix, check, stop: 'accepted' }
  return { ...state, fix, check, lastFailure: check.failureSummary }
}

async function fixOneCause(
  rt: WorkflowRuntime, input: GateRedRepairInput, gate: ParsedGate, cause: Cause,
): Promise<FixOutcome> {
  const worktree = `${input.worktreeRoot}/gate-red-repair-${slug(cause.commit.branch)}`
  const loop = await loopUntilDone<LoopState>(rt, {
    initial: { fix: null, check: null, lastFailure: '', stop: null },
    maxIterations: input.maxIterations,
    body: async (rtb, state, iteration) => {
      const stem = `${cause.id}-iter${iteration}`
      const fix = await rtb.agent<FixResult>(
        fixPrompt({ input, gate, cause, worktree, stem, lastFailure: state.lastFailure, prior: state.fix }),
        { schema: FIX_SCHEMA, ...opts(input, 'fix', stem, 'Fix') },
      )
      const early = tickAfterFix(state, fix)
      if (early !== null || fix === null) return { state: early ?? state, done: early?.stop != null, progressed: fix !== null }
      const check = await rtb.agent<CheckResult>(checkPrompt(input, cause, fix), {
        schema: CHECK_SCHEMA, ...opts(input, 'check', stem, 'Fix'),
      })
      const next = tickAfterCheck(state, fix, check)
      return { state: next, done: next.stop !== null, progressed: true }
    },
  })
  const s = loop.value.state
  return {
    causeId: cause.id, branch: cause.commit.branch, originatingCommit: cause.commit.sha, causeFile: cause.causeFile,
    files: cause.files, status: s.stop ?? (s.fix?.status === 'fixed' ? 'rejected' : 'not-fixed'),
    iterations: loop.value.iterations, fix: s.fix, check: s.check,
  }
}

async function fixAll(
  rt: WorkflowRuntime, input: GateRedRepairInput, gate: ParsedGate, causes: Cause[],
): Promise<FixOutcome[]> {
  const lanes = await rt.parallel(causesByBranch(causes).map((lane) => async () => {
    const done: FixOutcome[] = []
    for (const cause of lane) done.push(await fixOneCause(rt, input, gate, cause))
    return done
  }))
  return lanes.flatMap((l) => l ?? [])
}

/** The commit each branch contributes to the fresh merge: its LAST accepted fix (it contains the earlier
 *  ones). A branch where any cause ended NOT accepted yet left a commit is excluded: its tip would carry
 *  code the checker did not accept. */
function mergeCommits(fixes: readonly FixOutcome[]): { commits: string[]; tainted: string[] } {
  const byBranch = new Map<string, string>()
  const tainted = new Set<string>()
  for (const f of fixes) {
    if (f.status === 'accepted' && f.fix !== null) byBranch.set(f.branch, f.fix.commitSha)
    else if (f.fix !== null && f.fix.commitSha !== '') tainted.add(f.branch)
  }
  for (const b of tainted) byBranch.delete(b)
  return { commits: [...byBranch.values()], tainted: [...tainted] }
}

async function rerunAll(
  rt: WorkflowRuntime, input: GateRedRepairInput, gate: ParsedGate, files: string[], fixes: FixOutcome[],
  warnings: string[],
): Promise<RerunResult | null> {
  const { commits, tainted } = mergeCommits(fixes)
  if (tainted.length > 0) {
    warn(rt, warnings, `gate-red-repair: branches left out of the rerun merge (a commit the checker did not accept): ${tainted.join(', ')}`)
  }
  if (commits.length === 0) return null
  const ref12 = gate.ref.slice(0, 12)
  const worktree = `${input.worktreeRoot}/gate-red-repair-rerun-${ref12}`
  const log = `${input.reportDir}/rerun-${ref12}.log`
  return rt.agent<RerunResult>(rerunPrompt({ input, gate, commits, files, worktree, log }), {
    schema: RERUN_SCHEMA, ...opts(input, 'rerun', ref12, 'Verify'),
  })
}

function baseOutput(
  input: GateRedRepairInput, gate: ParsedGate, selection: Selection, projection: Projection,
  load: { couldNotVerify: string | null }, warnings: string[],
): GateRedRepairOutput {
  return {
    gate: { verdict: gate.verdict, base: gate.base, ref: gate.ref, redCount: gate.red.length },
    batchBroke: gate.batchBroke, selection, notThisBatch: gate.notThisBatch, unclassifiedRed: gate.unclassifiedRed,
    projection, loadCouldNotVerify: load.couldNotVerify, diagnoses: [], causes: [], unattributed: [], fixes: [],
    rerun: null, rerunCommand: fillFiles(input.rerunCommand, selection.selected), stoppedAfter: input.stopAfter, warnings,
  }
}

async function run(rt: WorkflowRuntime, input: GateRedRepairInput): Promise<GateRedRepairOutput> {
  const warnings: string[] = []
  rt.phase('Parse')
  const load = await loadLines(rt, input, warnings)
  const gate = parseGateLines(load.lines)
  const selection = selectFiles(gate.batchBroke, input.fileOffset, input.maxFiles)
  const projection = projectAgents(input, selection.selected.length)
  assertWithinCap(projection)
  const out = baseOutput(input, gate, selection, projection, load, warnings)
  if (input.stopAfter === 'parse' || selection.selected.length === 0) return out
  rt.phase('Diagnose')
  out.diagnoses = await diagnoseAll(rt, input, gate, selection.selected, warnings)
  rt.phase('Group')
  const grouped = groupCauses(input.commits, out.diagnoses)
  out.causes = grouped.causes.map((c) => ({ id: c.id, commit: c.commit, causeFile: c.causeFile, files: c.files }))
  out.unattributed = grouped.unattributed
  if (input.stopAfter === 'diagnose') return out
  rt.phase('Fix')
  const dropped = grouped.causes.length - input.maxCauses
  if (dropped > 0) warn(rt, warnings, `gate-red-repair: ${dropped} cause(s) beyond maxCauses ${input.maxCauses} not fixed in this run`)
  out.fixes = await fixAll(rt, input, gate, grouped.causes.slice(0, input.maxCauses))
  if (input.stopAfter === 'fix') return out
  rt.phase('Verify')
  out.rerun = await rerunAll(rt, input, gate, selection.selected, out.fixes, warnings)
  rt.phase('Report')
  return out
}

export default defineWorkflow({
  meta: {
    name: 'gate-red-repair',
    description:
      'Repair the reds a merge gate pinned on a batch: parse the gate log in code (only batch-broke files go on), ' +
      'diagnose each red file with a read-only agent, group by originating commit and cause in code, fix each cause ' +
      'on its originating branch in its own worktree (red first, one test file at a time, signed commit) under an ' +
      'independent read-only checker, then one host rerun of all red files on a fresh merge.',
    whenToUse:
      'After a merge gate returns batch-broke reds. Args: repo, refTree (checkout of the gate ref), gateLogPath, ' +
      'optional gateLines (pre-filtered RED/BASE-COMPARE/VERDICT lines: no extractor agent), perFileLogs, commits ' +
      '[{sha, subject, branch, files}], worktreeRoot, reportDir, testCommand ({file}), rerunCommand ({files}), ' +
      'qualityCommand, commitNote, maxFiles, fileOffset, maxCauses, maxIterations (1-3), stopAfter ' +
      '(parse|diagnose|fix|verify), models/effort/agentTypes keyed by role (load, diagnose, fix, check, rerun). ' +
      'Run a sample first: maxFiles 2 with stopAfter diagnose.',
    phases: [
      { title: 'Parse', detail: 'Plain code over RED / BASE-COMPARE / VERDICT lines; one extractor agent only when lines are not inline' },
      { title: 'Diagnose', detail: 'One read-only agent per batch-broke file' },
      { title: 'Group', detail: 'Plain code: originating commit + cause file' },
      { title: 'Fix', detail: 'Per cause: fixer on the originating branch, then a read-only checker (bounded loop)' },
      { title: 'Verify', detail: 'One runner: fresh merge + one job over all red files' },
      { title: 'Report', detail: 'Plain code' },
    ],
  },
  parseInput,
  run,
})
