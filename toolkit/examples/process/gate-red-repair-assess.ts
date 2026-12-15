// gate-red-repair-assess.ts — the PURE checks the orchestrator applies to agent results
// before trusting them: the ref-tree head, a fixer's claimed fix, a checker's rejection,
// and the rerun's exit code against its per-file rows and merged commits.

import { shaMatches } from './gate-red-repair-lib.js'

/** The load agent reads the ref tree's HEAD file verbatim; it must name the gate's ref (detached). */
export function assertRefTree(head: string, ref: string): void {
  const value = head.trim()
  if (shaMatches(value, ref) && value.length >= ref.trim().length) return
  throw new Error(
    `gate-red-repair: refTree HEAD is "${value.slice(0, 80)}", not the gate ref ${ref} — ` +
    'pass a checkout detached at the gate ref (git worktree add --detach <path> <ref>)',
  )
}

export interface FixFacts {
  status: string
  commitSha: string
  tipSha: string
  worktree: string
  scratchBranch: string
  testFirst: boolean
  /** null when no quality command ran. */
  qualityExit: number | null
  redLogFiles: string[]
  greenLogFiles: string[]
}

/** What the orchestrator assigned the fixer, read against what the fixer reports. */
export interface FixExpectation { qualityRequired: boolean; worktree: string; scratchBranch: string }

function placeProblem(fix: FixFacts, want: FixExpectation): string | null {
  if (fix.worktree.trim() !== want.worktree) return `worked in worktree "${fix.worktree}", not the assigned ${want.worktree}`
  if (fix.scratchBranch.trim() !== want.scratchBranch) return `committed on branch "${fix.scratchBranch}", not the assigned ${want.scratchBranch}`
  if (fix.tipSha.trim() === '' || shaMatches(fix.tipSha, fix.commitSha)) {
    return `the reported tip "${fix.tipSha}" is empty or is the fix commit itself: report the unpatched tip`
  }
  return null
}

/** Why a claimed fix is refused before any checker is spent on it, or null when it may be checked. */
export function precheckFix(fix: FixFacts, want: FixExpectation): string | null {
  if (fix.status !== 'fixed') return null
  if (!fix.testFirst || fix.redLogFiles.length === 0) return 'no red proof on the unpatched tip: run the red files (or a new focused test) before the fix'
  if (fix.greenLogFiles.length === 0) return 'no green log after the fix'
  if (fix.commitSha.trim() === '') return 'claimed fixed but no commit sha was reported'
  if (want.qualityRequired && fix.qualityExit !== 0) {
    return fix.qualityExit === null ? 'the quality command was not run: run it and report its exit code' : `the quality command exited ${fix.qualityExit}, not 0`
  }
  return placeProblem(fix, want)
}

/** What a fix outcome says about its quality gate. `not-run`: the run had no quality command, so nothing
 *  checked it (never a silent -1). `not-reached`: no fixed claim to judge. */
export type QualityMark = 'passed' | 'failed' | 'not-run' | 'not-reached'

export function qualityMark(qualityCommand: string | null, fix: Pick<FixFacts, 'status' | 'qualityExit'> | null): QualityMark {
  if (qualityCommand === null) return 'not-run'
  if (fix?.status !== 'fixed') return 'not-reached'
  return fix.qualityExit === 0 ? 'passed' : 'failed'
}

export interface CheckFacts {
  verdict: string
  perFile: Array<{ file: string; addressed: boolean; evidence: string }>
  failureSummary: string
  couldNotVerify: string
}

/** What the next fixer is told about a rejection — never empty, even when the checker gave no summary. */
export function rejectionContext(check: CheckFacts): string {
  const summary = check.failureSummary.trim()
  const open = check.perFile.filter((r) => !r.addressed).map((r) => `${r.file}: ${r.evidence}`)
  const parts = [
    summary === '' ? 'the checker rejected the fix without a summary' : summary,
    ...open.map((line) => `not addressed — ${line}`),
  ]
  const cnv = check.couldNotVerify.trim()
  if (cnv !== '' && cnv !== 'none') parts.push(`checker could not verify: ${cnv}`)
  return parts.join('\n')
}

export interface RerunFacts {
  admitted: boolean
  mergeOk: boolean
  merged: string[]
  ran: boolean
  exitCode: number
  perFile: Array<{ file: string; green: boolean }>
  worktreeRemoved: boolean
  landed: Array<{ branch: string; commit: string; landed: boolean; output: string }>
  couldNotVerify: string
}

export type RerunStatus = 'green' | 'red' | 'not-admitted' | 'merge-failed' | 'inconsistent'

function notRunProblems(r: RerunFacts): string[] {
  return r.ran || r.exitCode !== -1 ? [`the rerun reports ran=${r.ran} exit ${r.exitCode} although it did not run`] : []
}

function landedEarly(r: RerunFacts, allGreen: boolean): string[] {
  const early = r.landed.filter((l) => l.landed).map((l) => l.branch)
  return !allGreen && early.length > 0 ? [`landed on ${early.join(', ')} although the rerun is not green`] : []
}

/** A file red on base (lenient) stays red after a correct fix, so the job exit code may be non-zero while
 *  every row is green; exit 0 with a red row, or (no lenient file) exit vs rows disagreeing, is a problem. */
function exitProblem(r: RerunFacts, allGreen: boolean, lenient: boolean): string[] {
  const agrees = lenient ? r.exitCode !== 0 || allGreen : (r.exitCode === 0) === allGreen
  return agrees ? [] : [`exit ${r.exitCode} disagrees with the per-file rows (all green: ${allGreen})`]
}

function ranProblems(r: RerunFacts, files: readonly string[], commits: readonly string[], lenientFiles: readonly string[]): string[] {
  const problems: string[] = []
  const rows = new Map(r.perFile.map((row) => [row.file, row.green]))
  const missing = files.filter((f) => !rows.has(f))
  if (missing.length > 0) problems.push(`no per-file result for: ${missing.join(', ')}`)
  const extra = [...rows.keys()].filter((f) => !files.includes(f))
  if (extra.length > 0) problems.push(`per-file results for files not rerun: ${extra.join(', ')}`)
  const allGreen = missing.length === 0 && [...rows.values()].every((g) => g)
  problems.push(...exitProblem(r, allGreen, lenientFiles.some((f) => files.includes(f))), ...landedEarly(r, allGreen))
  const unmerged = commits.filter((c) => !r.merged.some((m) => shaMatches(m, c)))
  if (unmerged.length > 0) problems.push(`fix commit(s) not merged before the run: ${unmerged.join(', ')}`)
  return problems
}

/** What the rerun left behind that the run must report: its worktree, a landing it refused, its gaps. */
export function rerunWarnings(r: RerunFacts): string[] {
  const out: string[] = []
  if (!r.worktreeRemoved) out.push('gate-red-repair: the rerun worktree was not removed')
  for (const l of r.landed.filter((x) => !x.landed)) out.push(`gate-red-repair: ${l.commit} not landed on ${l.branch}: ${l.output}`)
  const cnv = r.couldNotVerify.trim()
  if (cnv !== '' && cnv !== 'none') out.push(`gate-red-repair: rerun could not verify: ${cnv}`)
  return out
}

/** Read the rerun's report against itself: a refusal by the admission check is its own status, never a
 *  test red; every disagreement between exit code, per-file rows and merged commits is a problem. */
export function assessRerun(
  r: RerunFacts | null, files: readonly string[], commits: readonly string[], lenientFiles: readonly string[] = [],
): { status: RerunStatus; problems: string[] } {
  if (r === null) return { status: 'inconsistent', problems: ['the rerun agent returned nothing'] }
  if (!r.admitted) {
    const problems = notRunProblems(r)
    return { status: problems.length === 0 ? 'not-admitted' : 'inconsistent', problems }
  }
  if (!r.mergeOk) {
    const problems = notRunProblems(r)
    return { status: problems.length === 0 ? 'merge-failed' : 'inconsistent', problems }
  }
  if (!r.ran) return { status: 'inconsistent', problems: ['admitted and merged, yet the rerun did not run'] }
  const problems = ranProblems(r, files, commits, lenientFiles)
  if (problems.length > 0) return { status: 'inconsistent', problems }
  return { status: r.perFile.every((row) => row.green) ? 'green' : 'red', problems: [] }
}
