// gate-red-repair-lib.ts — the PURE half of gate-red-repair: gate-log parsing,
// file selection, agent projection, command filling. No agent, no I/O; every
// function here is deterministic so the sandbox can replay it and a unit test can
// pin it.
//
// Gate log contract (the lines this workflow consumes; every other line is ignored):
//   RED <file> (<reason>)
//   BASE-COMPARE <verdict> <file> (<reason>)      verdict: batch-broke | different-failure | not-reproduced | …
//   VERDICT=<v> base=<sha> ref=<sha> [key=value …]

import type { EffortAlias, ModelAlias } from '@workflow-toolbox/runtime'

export const AGENT_CAP = 1000
export const ROLES = ['load', 'diagnose', 'fix', 'check', 'rerun'] as const
export type Role = (typeof ROLES)[number]
export const STOP_AFTER = ['parse', 'diagnose', 'fix', 'verify'] as const
export type StopAfter = (typeof STOP_AFTER)[number]

export interface RoleRouting { model: ModelAlias; effort: EffortAlias; agentType: string }

export interface BatchCommit { sha: string; subject: string; branch: string; files: string[] }

export interface GateRedRepairInput {
  repo: string
  refTree: string
  gateLogPath: string
  gateLines: string[] | null
  perFileLogs: Record<string, string>
  commits: BatchCommit[]
  worktreeRoot: string
  reportDir: string
  testCommand: string
  rerunCommand: string
  qualityCommand: string | null
  commitNote: string
  maxFiles: number
  fileOffset: number
  maxCauses: number
  maxIterations: number
  stopAfter: StopAfter
  routing: Record<Role, RoleRouting>
}

export interface CompareEntry { file: string; verdict: string; reason: string }

export interface ParsedGate {
  verdict: string
  base: string
  ref: string
  red: string[]
  batchBroke: string[]
  notThisBatch: CompareEntry[]
  unclassifiedRed: string[]
}

const RED_RE = /^RED (\S+)(?: \((.*)\))?\s*$/
const COMPARE_RE = /^BASE-COMPARE (\S+) (\S+)(?: \((.*)\))?\s*$/
const VERDICT_RE = /^VERDICT=(\S+)(.*)$/

interface LineAccumulator { red: string[]; compares: CompareEntry[]; verdictLine: string }

function verdictField(rest: string, key: string): string {
  const m = new RegExp(`(?:^|\\s)${key}=(\\S+)`).exec(rest)
  return m?.[1] ?? ''
}

function absorbLine(line: string, acc: LineAccumulator): void {
  const red = RED_RE.exec(line)
  if (red?.[1] !== undefined) { acc.red.push(red[1]); return }
  const cmp = COMPARE_RE.exec(line)
  if (cmp?.[1] !== undefined && cmp[2] !== undefined) {
    acc.compares.push({ verdict: cmp[1], file: cmp[2], reason: cmp[3] ?? '' })
    return
  }
  if (VERDICT_RE.test(line)) acc.verdictLine = line
}

/** Parse the filtered gate lines. The LAST `VERDICT=` line wins (the gate prints it twice). */
export function parseGateLines(lines: readonly string[]): ParsedGate {
  const acc: LineAccumulator = { red: [], compares: [], verdictLine: '' }
  for (const raw of lines) absorbLine(raw.trim(), acc)
  const vm = VERDICT_RE.exec(acc.verdictLine)
  if (vm === null) {
    throw new Error('gate-red-repair: no "VERDICT=<v> base=<sha> ref=<sha>" line in the gate log lines')
  }
  const rest = vm[2] ?? ''
  const red = [...new Set(acc.red)]
  const compared = new Set(acc.compares.map((c) => c.file))
  return {
    verdict: vm[1] ?? '',
    base: verdictField(rest, 'base'),
    ref: verdictField(rest, 'ref'),
    red,
    batchBroke: [...new Set(acc.compares.filter((c) => c.verdict === 'batch-broke').map((c) => c.file))],
    notThisBatch: acc.compares.filter((c) => c.verdict !== 'batch-broke'),
    unclassifiedRed: red.filter((f) => !compared.has(f)),
  }
}

export interface Selection { selected: string[]; skippedByLimit: string[] }

/** The batch-broke files this run diagnoses: the window [fileOffset, fileOffset + maxFiles). */
export function selectFiles(batchBroke: readonly string[], fileOffset: number, maxFiles: number): Selection {
  const selected = batchBroke.slice(fileOffset, fileOffset + maxFiles)
  const chosen = new Set(selected)
  return { selected, skippedByLimit: batchBroke.filter((f) => !chosen.has(f)) }
}

export interface Projection { load: number; diagnose: number; fixAndCheck: number; rerun: number; total: number }

/** Worst-case agent count for one run. Causes are bounded by the diagnosed file count
 *  (one cause per file at worst) and by maxCauses; each fix iteration is two agents. */
export function projectAgents(input: GateRedRepairInput, diagnoseCount: number): Projection {
  const load = input.gateLines === null ? 1 : 0
  const diagnose = input.stopAfter === 'parse' ? 0 : diagnoseCount
  const fixing = input.stopAfter === 'fix' || input.stopAfter === 'verify'
  const causes = fixing ? Math.min(diagnoseCount, input.maxCauses) : 0
  const fixAndCheck = causes * input.maxIterations * 2
  const rerun = input.stopAfter === 'verify' && causes > 0 ? 1 : 0
  return { load, diagnose, fixAndCheck, rerun, total: load + diagnose + fixAndCheck + rerun }
}

export function assertWithinCap(p: Projection): void {
  if (p.total <= AGENT_CAP) return
  throw new Error(
    `gate-red-repair: worst case is ${p.total} agents (diagnose ${p.diagnose}, fix+check ${p.fixAndCheck}), ` +
    `above the ${AGENT_CAP}-agent cap — lower maxFiles / maxCauses / maxIterations and run the rest as a ` +
    'further batch with fileOffset',
  )
}

/** The diagnose result fields grouping reads (structurally the DIAGNOSE_SCHEMA result). */
export interface Diagnosis {
  outcome: string
  failingTests: string[]
  causeFile: string
  causeLine: number
  causeSummary: string
  originatingCommit: string
  attributionEvidence: string
  couldNotVerify: string
}

export interface Cause {
  id: string
  commit: BatchCommit
  causeFile: string
  files: string[]
  diagnoses: Array<{ file: string; diagnosis: Diagnosis }>
}

export interface Unattributed { file: string; reason: string }

/** A diagnosed sha matches a listed commit when it is that sha or a 7+ character prefix of it. */
export function findCommit(commits: readonly BatchCommit[], sha: string): BatchCommit | undefined {
  const s = sha.trim().toLowerCase()
  if (s.length < 7) return undefined
  return commits.find((c) => c.sha.toLowerCase().startsWith(s))
}

function unattributedReason(commits: readonly BatchCommit[], d: Diagnosis | null): string | null {
  if (d === null) return 'diagnose agent returned nothing'
  if (d.outcome === 'could-not-diagnose') return `could not diagnose: ${d.couldNotVerify}`
  if (d.causeFile.trim() === '') return 'no cause file named'
  if (findCommit(commits, d.originatingCommit) === undefined) {
    return `originating commit "${d.originatingCommit}" is not one of the batch commits`
  }
  return null
}

/** Group diagnosed files by (originating commit, cause file) — plain code, no agent. */
export function groupCauses(
  commits: readonly BatchCommit[],
  diagnosed: ReadonlyArray<{ file: string; diagnosis: Diagnosis | null }>,
): { causes: Cause[]; unattributed: Unattributed[] } {
  const byKey = new Map<string, Cause>()
  const unattributed: Unattributed[] = []
  for (const { file, diagnosis } of diagnosed) {
    const reason = unattributedReason(commits, diagnosis)
    const commit = diagnosis === null ? undefined : findCommit(commits, diagnosis.originatingCommit)
    if (reason !== null || diagnosis === null || commit === undefined) {
      unattributed.push({ file, reason: reason ?? 'unattributed' })
      continue
    }
    const key = `${commit.sha}|${diagnosis.causeFile.trim()}`
    const cause = byKey.get(key) ?? { id: `cause-${byKey.size + 1}`, commit, causeFile: diagnosis.causeFile.trim(), files: [], diagnoses: [] }
    cause.files.push(file)
    cause.diagnoses.push({ file, diagnosis })
    byKey.set(key, cause)
  }
  return { causes: [...byKey.values()], unattributed }
}

/** Causes sharing a branch share a worktree, so they run in sequence; branches run in parallel. */
export function causesByBranch(causes: readonly Cause[]): Cause[][] {
  const lanes = new Map<string, Cause[]>()
  for (const c of causes) lanes.set(c.commit.branch, [...(lanes.get(c.commit.branch) ?? []), c])
  return [...lanes.values()]
}

/** Single-quote one shell word, escaping embedded single quotes. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** `{files}` → every file, each shell-quoted, space-separated (the ONE rerun job). */
export function fillFiles(template: string, files: readonly string[]): string {
  return template.split('{files}').join(files.map(shellQuote).join(' '))
}

/** `{file}` → one shell-quoted file (one test file at a time). */
export function fillFile(template: string, file: string): string {
  return template.split('{file}').join(shellQuote(file))
}

export function slug(text: string): string {
  return text.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'x'
}
