// gate-red-repair.workflow.ts — repair the reds a merge gate pinned on a batch.
//
// Shape (each agent pinned to a model, an effort and an allow-listed agentType per role; every
// result the orchestrator reads carries a schema with a `couldNotVerify` field):
//
//   Parse    — ONE read-only load agent reads the ref tree's HEAD (asserted equal to the gate
//              ref) and, when the lines are not inline, copies the gate's RED / BASE-COMPARE /
//              VERDICT lines verbatim. Plain code then checks every line's shape and the RED count
//              against the verdict. `batch-broke` files go on; `different-failure` files go on
//              WITH their base log (only failures absent on base are this batch's); every other
//              verdict is listed as "not this batch's" with no agent spent.
//   Fence    — withLeafFence first (the scaffold default): one probe; every spawn that pins no type of its
//              own denies SendMessage. Every role below pins its own allow-listed type, so this is a floor.
//   Diagnose — one READ-ONLY agent per target: failing tests, new failures, and up to three causes
//              (faulty module:line, and the import chain from the test file to it as structured edges).
//              It names no commit: it has no git. A hand-rolled fan-out, not fanOutAndSynthesize: the
//              per-file results ARE the output, and a dead synthesis agent would lose every diagnosis.
//   Refute   — adversarialVerification, refute-first, one vote per cause part, on a read-only verifier that
//              re-derives the part from the ref tree and the logs (gate-red-repair-verify.ts). Only a
//              confirmed or partially-confirmed part goes on; any other verdict is reported, never fixed.
//   Attribute— plain code composes, per import edge and per cause line, a read-only `git log -S` /
//              `git log -L` over base..ref; ONE runner agent executes that script verbatim; plain code
//              picks the originating commit from the output (rule: gate-red-repair-attribution.ts).
//              A cause git cannot tie to a batch commit is `unattributed`, with the reason.
//   Group    — plain code: (originating branch, normalised faulty module) → one cause; one red
//              file may feed several causes.
//   Fix      — per cause, a bounded loop: a fixer (the only role that edits code) on a SCRATCH
//              branch off the originating tip, in its own new worktree; red first on the unpatched
//              tip, one test file at a time behind the admission check, signed commit; code refuses
//              a claim without red proof, commit or clean quality; then an independent READ-ONLY
//              checker (a could-not-verify gets one re-check in the same iteration). A rejected
//              attempt is reset to the tip before the next one. Causes of one branch chain in
//              sequence; branches run in parallel.
//   Verify   — ONE mandatory runner: a fresh merge of the accepted commits at the gate ref, ONE
//              job over every red file (a file red on base judged by test name), then, only when
//              every file is green, a fast-forward landing on the card branches. Code reads its
//              exit code against its per-file rows, merged commits and landings and fails the run
//              on any mismatch; an admission refusal is its own status, never a red.
//
// Quality: with no `qualityCommand`, the result says so (`qualityNotRun: true` + reason) and every fix
// carries `quality: "not-run"`; a fix is then accepted without a quality gate, visibly.
// Agent types: every default is a type the workflow-toolbox plugin ships; private types are opt-ins
// through `agentTypes`.
//
// Sampling and batching: `maxFiles` + `fileOffset` window the targets, `maxCauses` bounds the fix
// stage, `stopAfter` ends early (parse | diagnose | fix | verify). The worst-case agent count is
// computed before the first diagnose agent and the run refuses above the 1000-agent lifetime cap.

import { defineWorkflow } from '@workflow-toolbox/build/define'
import { warn, withLeafFence } from '@workflow-toolbox/patterns'
import type { LeafFenceReport } from '@workflow-toolbox/patterns'
import type { WorkflowRuntime } from '@workflow-toolbox/runtime'
import { assertRefTree, assessRerun, rerunWarnings } from './gate-red-repair-assess.js'
import { attributeParts, attributionScript, planAttribution } from './gate-red-repair-attribution.js'
import type { AttributionPlan, GitQuery } from './gate-red-repair-attribution.js'
import type { RerunStatus } from './gate-red-repair-assess.js'
import { fixAll } from './gate-red-repair-fix.js'
import type { FixOutcome } from './gate-red-repair-fix.js'
import { parseInput } from './gate-red-repair-input.js'
import type { AttributionMap, Cause, DiagnoseTarget, Diagnosed, GateRedRepairInput, ParsedGate, Projection, Selection, Unattributed } from './gate-red-repair-lib.js'
import {
  assertWithinCap, diagnoseTargets, fillFiles, gateProblems, groupCauses, parseGateLines, projectAgents, selectTargets,
} from './gate-red-repair-lib.js'
import { attributePrompt, diagnosePrompt, loadPrompt, rerunPrompt } from './gate-red-repair-prompts.js'
import { roleOpts } from './gate-red-repair-routing.js'
import type { AttributeResult, DiagnoseResult, LoadResult, RerunResult } from './gate-red-repair-schemas.js'
import { verifyCauses, withVerification } from './gate-red-repair-verify.js'
import type { PartVerdict } from './gate-red-repair-verify.js'
import { ATTRIBUTE_SCHEMA, DIAGNOSE_SCHEMA, LOAD_SCHEMA, RERUN_SCHEMA } from './gate-red-repair-schemas.js'

interface GateRedRepairOutput {
  gate: { verdict: string; base: string; ref: string; redCount: number | null }
  batchBroke: string[]
  differentFailure: string[]
  needsBaseEvidence: string[]
  selection: Selection
  notThisBatch: ParsedGate['notThisBatch']
  unclassifiedRed: string[]
  projection: Projection
  loadCouldNotVerify: string
  diagnoses: Diagnosed[]
  /** The refute-first verifier's verdict per cause part (`<file>#<index>`); only confirmed parts are fixed. */
  causeVerification: PartVerdict[]
  /** The leaf fence's probe outcome: null resolvedAgentType means the fence degraded (reported, never assumed). */
  routing: { leafFence: LeafFenceReport }
  /** The git queries attribution ran and, per cause part (`<file>#<index>`), the commit git decided or why none,
   *  before verification gates it (a refused part shows its git commit here and its refusal in `unattributed`). */
  attribution: { queries: GitQuery[]; parts: Array<{ part: string; commit: string | null; reason: string }>; couldNotVerify: string }
  causes: Array<Omit<Cause, 'diagnoses'>>
  unattributed: Unattributed[]
  fixes: FixOutcome[]
  rerun: RerunResult | null
  rerunStatus: RerunStatus | 'not-run'
  rerunCommand: string
  /** True when args carried no qualityCommand: no fix in this run was checked by a quality gate. */
  qualityNotRun: boolean
  qualityNotRunReason: string
  stoppedAfter: GateRedRepairInput['stopAfter']
  warnings: string[]
}

async function loadGate(rt: WorkflowRuntime, input: GateRedRepairInput): Promise<{ gate: ParsedGate; couldNotVerify: string }> {
  const res = await rt.agent<LoadResult>(loadPrompt(input), { schema: LOAD_SCHEMA, ...roleOpts(input, 'load', 'gate-log', 'Parse') })
  if (res === null) throw new Error(`gate-red-repair: the load agent returned nothing (gate log ${input.gateLogPath})`)
  const gate = parseGateLines(input.gateLines ?? res.lines)
  const problems = gateProblems(gate)
  if (problems.length > 0) throw new Error(`gate-red-repair: gate lines refused — ${problems.join('; ')}`)
  assertRefTree(res.refTreeHead, gate.ref)
  return { gate, couldNotVerify: res.couldNotVerify }
}

async function diagnoseAll(
  rt: WorkflowRuntime, input: GateRedRepairInput, gate: ParsedGate, targets: DiagnoseTarget[], warnings: string[],
): Promise<Diagnosed[]> {
  const results = await rt.parallel(targets.map((t) => () =>
    rt.agent<DiagnoseResult>(diagnosePrompt(input, gate, t), {
      schema: DIAGNOSE_SCHEMA, ...roleOpts(input, 'diagnose', t.file, 'Diagnose'),
    })))
  const lost = results.filter((r) => r === null).length
  if (lost > 0) warn(rt, warnings, `gate-red-repair: ${lost} of ${targets.length} diagnose agents returned nothing`)
  return targets.map((t, i) => ({ file: t.file, kind: t.kind, diagnosis: results[i] ?? null }))
}

/** Run the composed git script through ONE runner agent. `''` when nothing needed running (the picker then
 *  reports why per part); `null` when the agent returned nothing. */
async function runAttribution(
  rt: WorkflowRuntime, input: GateRedRepairInput, plan: AttributionPlan, warnings: string[],
): Promise<{ output: string | null; couldNotVerify: string }> {
  if (plan.refused !== '' || plan.queries.length === 0) return { output: '', couldNotVerify: 'none' }
  const res = await rt.agent<AttributeResult>(attributePrompt(input, attributionScript(plan)), { schema: ATTRIBUTE_SCHEMA, ...roleOpts(input, 'attribute', input.runTag, 'Attribute') })
  if (res !== null) return { output: res.output, couldNotVerify: res.couldNotVerify }
  warn(rt, warnings, 'gate-red-repair: the attribution agent returned nothing; every cause is unattributed')
  return { output: null, couldNotVerify: 'the attribution agent returned nothing' }
}

async function attributeAll(
  rt: WorkflowRuntime, input: GateRedRepairInput, gate: ParsedGate, out: GateRedRepairOutput,
): Promise<AttributionMap> {
  const plan = planAttribution({ repo: input.repo, base: gate.base, ref: gate.ref, refTree: input.refTree }, out.diagnoses, input.commits)
  const ran = await runAttribution(rt, input, plan, out.warnings)
  const fromGit = attributeParts(plan, ran.output, input.commits)
  out.attribution = {
    queries: plan.queries,
    parts: [...fromGit.entries()].map(([part, v]) => ({ part, commit: v.commit?.sha ?? null, reason: v.reason })),
    couldNotVerify: ran.couldNotVerify,
  }
  // What git decided stays reported as is; only what feeds grouping (and so the fix stage) is gated by verification.
  return withVerification(fromGit, out.causeVerification)
}

/** Per branch, its LAST accepted commit (a later cause on the branch started from the earlier one). */
function acceptedCommits(fixes: readonly FixOutcome[]): Array<{ branch: string; commit: string }> {
  const byBranch = new Map<string, string>()
  for (const f of fixes) if (f.status === 'accepted' && f.fix !== null) byBranch.set(f.branch, f.fix.commitSha)
  return [...byBranch.entries()].map(([branch, commit]) => ({ branch, commit }))
}

/** Files red on base, with the failures this batch added (from every cause that names them). */
function lenientFiles(diagnoses: readonly Diagnosed[], files: readonly string[]): Array<{ file: string; failures: string[] }> {
  return diagnoses
    .filter((d) => d.kind === 'different-failure' && files.includes(d.file))
    .map((d) => ({ file: d.file, failures: d.diagnosis?.newFailures ?? [] }))
}

async function rerunAll(
  rt: WorkflowRuntime, input: GateRedRepairInput, gate: ParsedGate, out: GateRedRepairOutput,
): Promise<{ rerun: RerunResult; status: RerunStatus }> {
  const accepted = acceptedCommits(out.fixes)
  const files = out.selection.selected.map((t) => t.file)
  const lenient = lenientFiles(out.diagnoses, files)
  const worktree = `${input.worktreeRoot}/gate-red-repair-${input.runTag}-rerun`
  const log = `${input.reportDir}/rerun-${input.runTag}.log`
  const rerun = await rt.agent<RerunResult>(rerunPrompt({ input, gate, accepted, files, lenient, worktree, log }), {
    schema: RERUN_SCHEMA, ...roleOpts(input, 'rerun', input.runTag, 'Verify'),
  })
  const { status, problems } = assessRerun(rerun, files, accepted.map((a) => a.commit), lenient.map((l) => l.file))
  if (rerun === null || problems.length > 0) {
    throw new Error(`gate-red-repair: rerun report refused — ${problems.join('; ')}; accepted fixes: ${JSON.stringify(accepted)}`)
  }
  for (const w of rerunWarnings(rerun)) warn(rt, out.warnings, w)
  return { rerun, status }
}

function qualityReport(input: GateRedRepairInput): { qualityNotRun: boolean; qualityNotRunReason: string } {
  if (input.qualityCommand !== null) return { qualityNotRun: false, qualityNotRunReason: '' }
  return { qualityNotRun: true, qualityNotRunReason: 'args.qualityCommand was not given: no fix was checked by a quality gate' }
}

function baseOutput(
  input: GateRedRepairInput, gate: ParsedGate, needsBaseEvidence: string[], selection: Selection, projection: Projection,
  loadCouldNotVerify: string, warnings: string[],
): GateRedRepairOutput {
  return {
    gate: { verdict: gate.verdict, base: gate.base, ref: gate.ref, redCount: gate.redCount },
    batchBroke: gate.batchBroke, differentFailure: gate.differentFailure, needsBaseEvidence, selection,
    notThisBatch: gate.notThisBatch, unclassifiedRed: gate.unclassifiedRed, projection, loadCouldNotVerify,
    diagnoses: [], causeVerification: [], routing: { leafFence: { resolvedAgentType: null, probe: null } }, attribution: { queries: [], parts: [], couldNotVerify: 'none' }, causes: [], unattributed: [], fixes: [],
    rerun: null, rerunStatus: 'not-run', rerunCommand: fillFiles(input.rerunCommand, selection.selected.map((t) => t.file)),
    ...qualityReport(input), stoppedAfter: input.stopAfter, warnings,
  }
}

async function parsePhase(rt: WorkflowRuntime, input: GateRedRepairInput, warnings: string[]): Promise<{ gate: ParsedGate; out: GateRedRepairOutput }> {
  rt.phase('Parse')
  const { gate, couldNotVerify } = await loadGate(rt, input)
  const { targets, needsBaseEvidence } = diagnoseTargets(gate, input.baseLogs)
  if (needsBaseEvidence.length > 0) {
    warn(rt, warnings, `gate-red-repair: different-failure file(s) without a base log, not diagnosed: ${needsBaseEvidence.join(', ')}`)
  }
  const selection = selectTargets(targets, input.fileOffset, input.maxFiles)
  const projection = projectAgents(input, selection.selected.length)
  assertWithinCap(projection)
  return { gate, out: baseOutput(input, gate, needsBaseEvidence, selection, projection, couldNotVerify, warnings) }
}

async function run(rt0: WorkflowRuntime, input: GateRedRepairInput): Promise<GateRedRepairOutput> {
  const warnings: string[] = []
  const probeModel = { model: input.routing.load.model, effort: input.routing.load.effort }
  const { rt, report: leafFence } = await withLeafFence(rt0, { phase: 'Fence', perAgent: probeModel })
  const { gate, out } = await parsePhase(rt, input, warnings)
  out.routing = { leafFence }
  if (input.stopAfter === 'parse' || out.selection.selected.length === 0) return out
  rt.phase('Diagnose')
  out.diagnoses = await diagnoseAll(rt, input, gate, out.selection.selected, warnings)
  rt.phase('Refute')
  out.causeVerification = await verifyCauses(rt, input, gate, out.diagnoses, warnings)
  rt.phase('Attribute')
  const attribution = await attributeAll(rt, input, gate, out)
  rt.phase('Group')
  const grouped = groupCauses(out.diagnoses, input.refTree, attribution)
  out.causes = grouped.causes.map((c) => ({ id: c.id, branch: c.branch, causeModule: c.causeModule, commits: c.commits, files: c.files }))
  out.unattributed = grouped.unattributed
  if (input.stopAfter === 'diagnose') return out
  rt.phase('Fix')
  const dropped = grouped.causes.length - input.maxCauses
  if (dropped > 0) warn(rt, warnings, `gate-red-repair: ${dropped} cause(s) beyond maxCauses ${input.maxCauses} not fixed in this run`)
  out.fixes = await fixAll(rt, input, gate, grouped.causes.slice(0, input.maxCauses))
  if (out.qualityNotRun && out.fixes.length > 0) warn(rt, warnings, `gate-red-repair: ${out.qualityNotRunReason}`)
  if (input.stopAfter === 'fix') return out
  rt.phase('Verify')
  const verified = await rerunAll(rt, input, gate, out)
  out.rerun = verified.rerun
  out.rerunStatus = verified.status
  rt.phase('Report')
  return out
}

export default defineWorkflow({
  meta: {
    name: 'gate-red-repair',
    description:
      'Repair the reds a merge gate pinned on a batch: parse the gate lines in code (batch-broke files, and ' +
      'different-failure files with their base log), diagnose each with a read-only agent (cause and import chain), ' +
      'verify each cause refute-first with a read-only verifier (only confirmed causes go on), ' +
      'attribute each cause to the batch commit git shows introduced its chain, group by originating branch and ' +
      'faulty module in code, fix each cause on a scratch branch off its originating tip (red first, ' +
      'one test file at a time, signed commit) under an independent read-only checker, then one mandatory ' +
      'rerun of every red file on a fresh merge that lands accepted fixes only when all are green.',
    whenToUse:
      'After a merge gate returns batch-broke or different-failure reds. Args: repo, refTree (checkout detached at ' +
      'the gate ref), gateLogPath, optional gateLines, perFileLogs, baseLogs, commits [{sha, subject, branch, ' +
      'files}], worktreeRoot, reportDir, runTag, testCommand ({file}), rerunCommand ({files}), admitCommand, ' +
      'qualityCommand, commitNote, maxFiles, fileOffset, maxCauses, maxIterations (1-3), stopAfter ' +
      '(parse|diagnose|fix|verify; verify = run through the final rerun), models/effort/agentTypes keyed by role (load, diagnose, verify, attribute, fix, ' +
      'check, rerun). Default agent types are shipped workflow-toolbox types; a private type is reachable only through ' +
      'agentTypes. Without qualityCommand the result says qualityNotRun. Run a sample first: maxFiles 2 with stopAfter diagnose.',
    phases: [
      { title: 'Fence', detail: 'withLeafFence: one probe; spawns that pin no type deny SendMessage' },
      { title: 'Parse', detail: 'One load agent (ref-tree head, gate lines when not inline); shape and count checks in code' },
      { title: 'Diagnose', detail: 'One read-only agent per batch-broke or different-failure file' },
      { title: 'Refute', detail: 'adversarialVerification: one refute-first read-only verifier per cause part' },
      { title: 'Attribute', detail: 'Code composes git log -S/-L per import edge and cause line; one runner executes it; code picks the commit' },
      { title: 'Group', detail: 'Plain code: originating branch + faulty module' },
      { title: 'Fix', detail: 'Per cause: fixer on a scratch branch, code precheck, read-only checker (bounded loop)' },
      { title: 'Verify', detail: 'One runner: fresh merge, one job over all red files, land only when all green' },
      { title: 'Report', detail: 'Plain code' },
    ],
  },
  parseInput,
  run,
})
