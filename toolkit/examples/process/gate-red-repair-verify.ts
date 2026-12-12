// gate-red-repair-verify.ts — the Refute stage (dev-review-fix's Verify phase): every diagnosed cause part
// goes through refute-first adversarialVerification, one vote, on a read-only verifier that re-derives the
// claim from the ref tree and the logs, never from the diagnoser's summary. Only a confirmed or
// partially-confirmed part reaches grouping and the fix stage; a refuted, unverifiable or unanswered part is
// reported with the verifier's reason and is never grouped or fixed (attribution still reports what git decided).

import { adversarialVerification } from '@workflow-toolbox/patterns'
import type { WorkflowRuntime } from '@workflow-toolbox/runtime'
import type { AttributionMap, Diagnosed, GateRedRepairInput, ParsedGate } from './gate-red-repair-lib.js'
import { MAX_CAUSES_PER_FILE, fileReason, partKey } from './gate-red-repair-lib.js'
import { verifyClaimPrompt } from './gate-red-repair-prompts.js'
import type { VerifyClaim } from './gate-red-repair-prompts.js'

export interface PartVerdict { part: string; verdict: string; reason: string }

const FIXABLE: ReadonlySet<string> = new Set(['confirmed', 'partially-confirmed'])

/** One claim per cause part of a file that grouping would keep (a file already set aside costs no verifier). */
export function verifyClaims(diagnoses: readonly Diagnosed[]): VerifyClaim[] {
  return diagnoses
    .filter((d) => fileReason(d) === null)
    .flatMap((d) => (d.diagnosis?.causes ?? []).slice(0, MAX_CAUSES_PER_FILE)
      .map((cause, i) => ({ part: partKey(d.file, i), file: d.file, kind: d.kind, cause })))
}

export async function verifyCauses(
  rt: WorkflowRuntime, input: GateRedRepairInput, gate: ParsedGate, diagnoses: readonly Diagnosed[], warnings: string[],
): Promise<PartVerdict[]> {
  const claims = verifyClaims(diagnoses)
  if (claims.length === 0) return []
  const r = input.routing.verify
  const res = await adversarialVerification<VerifyClaim>(rt, {
    claims,
    renderClaim: (c) => verifyClaimPrompt(input, gate, c),
    votes: 1, refuteThreshold: 1, minValidVotes: 1,
    model: r.model, effort: r.effort, verifierType: r.agentType, phase: 'Refute',
  })
  warnings.push(...res.warnings.map((w) => `gate-red-repair verify: ${w}`))
  // Decide on the raw vote: with one vote the pattern aggregates a lone `unverifiable` vote to
  // `partially-confirmed` (it only counts refutations), which would send an unverified cause to the fixer.
  return res.value.map((v) => {
    const vote = v.votes.find((x) => x !== null)
    return { part: v.claim.part, verdict: vote?.verdict ?? v.verdict, reason: vote?.reason ?? 'the verifier returned nothing' }
  })
}

/** Fail-closed: a part the verifier did not confirm, or has no verdict for, gets no commit in the map that feeds
 *  grouping; the verifier's verdict and reason replace the git one there. */
export function withVerification(attribution: AttributionMap, verdicts: readonly PartVerdict[]): AttributionMap {
  const byPart = new Map(verdicts.map((v) => [v.part, v]))
  const out = new Map(attribution)
  for (const part of attribution.keys()) {
    const v = byPart.get(part)
    if (v === undefined) out.set(part, { commit: null, reason: 'cause not verified: no verifier verdict' })
    else if (!FIXABLE.has(v.verdict)) out.set(part, { commit: null, reason: `cause not verified (${v.verdict}): ${v.reason}` })
  }
  return out
}
