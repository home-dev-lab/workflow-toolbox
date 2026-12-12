// gate-red-repair-fix.ts — the Fix stage: per cause, a bounded fixer → precheck → checker loop
// on a scratch branch off the originating tip; causes of one branch chain on the last accepted
// commit, branches run in parallel.

import { loopUntilDone } from '@workflow-toolbox/patterns'
import type { WorkflowRuntime } from '@workflow-toolbox/runtime'
import { precheckFix, qualityMark, rejectionContext } from './gate-red-repair-assess.js'
import type { QualityMark } from './gate-red-repair-assess.js'
import type { Cause, GateRedRepairInput, ParsedGate } from './gate-red-repair-lib.js'
import { causesByBranch } from './gate-red-repair-lib.js'
import { checkPrompt, fixPrompt } from './gate-red-repair-prompts.js'
import { roleOpts } from './gate-red-repair-routing.js'
import type { CheckResult, FixResult } from './gate-red-repair-schemas.js'
import { CHECK_SCHEMA, FIX_SCHEMA } from './gate-red-repair-schemas.js'

export type FixStatus = 'accepted' | 'rejected' | 'blocked' | 'not-admitted' | 'not-fixed' | 'could-not-verify' | 'agent-died'

export interface FixOutcome {
  causeId: string
  branch: string
  causeModule: string
  startPoint: string
  files: string[]
  status: FixStatus
  iterations: number
  /** The quality gate of the reported fix; `not-run` when the run had no qualityCommand. */
  quality: QualityMark
  fix: FixResult | null
  check: CheckResult | null
}

interface LoopState { fix: FixResult | null; check: CheckResult | null; lastFailure: string; stop: FixStatus | null }

interface CauseCtx {
  input: GateRedRepairInput
  gate: ParsedGate
  cause: Cause
  startPoint: string
  worktree: string
  scratchBranch: string
}

/** A fixer result that ends or redirects the iteration before any checker is spent, or null. */
function afterFix(c: CauseCtx, state: LoopState, fix: FixResult | null): LoopState | null {
  const fresh = { ...state, check: null }
  if (fix === null) return { ...fresh, stop: 'agent-died' }
  if (fix.status === 'blocked') return { ...fresh, fix, stop: fix.admissionRefused ? 'not-admitted' : 'blocked' }
  if (fix.status === 'not-fixed') return { ...fresh, fix, lastFailure: `the fixer reported not-fixed: ${fix.note}` }
  const want = { qualityRequired: c.input.qualityCommand !== null, worktree: c.worktree, scratchBranch: c.scratchBranch }
  const refused = precheckFix(fix, want)
  return refused === null ? null : { ...fresh, fix, lastFailure: refused }
}

function afterCheck(state: LoopState, fix: FixResult, check: CheckResult | null): LoopState {
  if (check === null) return { ...state, fix, check: null, lastFailure: 'the checker returned nothing; keep every evidence file in place' }
  if (check.verdict === 'accept') return { ...state, fix, check, stop: 'accepted' }
  if (check.verdict === 'could-not-verify') return { ...state, fix, check, stop: 'could-not-verify' }
  return { ...state, fix, check, lastFailure: rejectionContext(check) }
}

/** A could-not-verify gets ONE re-check in the same iteration, so it never burns a fix attempt. */
async function runCheck(rt: WorkflowRuntime, c: CauseCtx, fix: FixResult, stem: string): Promise<CheckResult | null> {
  const opts = (n: number) => ({ schema: CHECK_SCHEMA, ...roleOpts(c.input, 'check', `${stem}-${n}`, 'Fix') })
  const first = await rt.agent<CheckResult>(checkPrompt(c.input, c.cause, fix, ''), opts(1))
  if (first?.verdict !== 'could-not-verify') return first
  const second = await rt.agent<CheckResult>(checkPrompt(c.input, c.cause, fix, first.couldNotVerify), opts(2))
  return second ?? first
}

async function iterate(rt: WorkflowRuntime, c: CauseCtx, state: LoopState, iteration: number) {
  const stem = `${c.input.runTag}-${c.cause.id}-iter${iteration}`
  const fix = await rt.agent<FixResult>(
    fixPrompt({ ...c, stem, lastFailure: state.lastFailure, attempt: iteration }),
    { schema: FIX_SCHEMA, ...roleOpts(c.input, 'fix', stem, 'Fix') },
  )
  const early = afterFix(c, state, fix)
  if (early !== null || fix === null) return { state: early ?? state, done: early?.stop != null, progressed: fix !== null }
  const next = afterCheck(state, fix, await runCheck(rt, c, fix, stem))
  return { state: next, done: next.stop !== null, progressed: true }
}

async function fixOneCause(rt: WorkflowRuntime, c: CauseCtx): Promise<FixOutcome> {
  const loop = await loopUntilDone<LoopState>(rt, {
    initial: { fix: null, check: null, lastFailure: '', stop: null },
    maxIterations: c.input.maxIterations,
    body: (rtb, state, iteration) => iterate(rtb, c, state, iteration),
  })
  const s = loop.value.state
  return {
    causeId: c.cause.id, branch: c.cause.branch, causeModule: c.cause.causeModule, startPoint: c.startPoint,
    files: c.cause.files, status: s.stop ?? (s.check?.verdict === 'reject' ? 'rejected' : 'not-fixed'),
    iterations: loop.value.iterations, quality: qualityMark(c.input.qualityCommand, s.fix), fix: s.fix, check: s.check,
  }
}

function ctxFor(input: GateRedRepairInput, gate: ParsedGate, cause: Cause, startPoint: string): CauseCtx {
  return {
    input, gate, cause, startPoint,
    worktree: `${input.worktreeRoot}/gate-red-repair-${input.runTag}-${cause.id}`,
    scratchBranch: `gate-red-repair/${input.runTag}/${cause.id}`,
  }
}

export async function fixAll(rt: WorkflowRuntime, input: GateRedRepairInput, gate: ParsedGate, causes: Cause[]): Promise<FixOutcome[]> {
  const lanes = await rt.parallel(causesByBranch(causes).map((lane) => async () => {
    const done: FixOutcome[] = []
    let startPoint = lane[0]?.branch ?? ''
    for (const cause of lane) {
      const outcome = await fixOneCause(rt, ctxFor(input, gate, cause, startPoint))
      if (outcome.status === 'accepted' && outcome.fix !== null) startPoint = outcome.fix.commitSha
      done.push(outcome)
    }
    return done
  }))
  return lanes.flatMap((l) => l ?? [])
}
