// gate-red-repair-lib.ts — the PURE half of gate-red-repair: gate-line parsing,
// diagnose targets, sha matching, cause grouping, agent projection, command filling.
// No agent, no I/O; every function is deterministic so the sandbox can replay it and
// a unit test can pin it.
//
// Gate log contract (the lines this workflow consumes; every other line is ignored):
//   RED <file> (<reason>)
//   BASE-COMPARE <verdict> <file> (<reason>)   verdict: batch-broke | different-failure | not-reproduced | …
//   VERDICT=<v> base=<sha> ref=<sha> [red=<n> …]

import type { EffortAlias, ModelAlias } from '@workflow-toolbox/runtime'

export const AGENT_CAP = 1000
export const ROLES = ['load', 'diagnose', 'verify', 'attribute', 'fix', 'check', 'rerun'] as const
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
  baseLogs: Record<string, string>
  commits: BatchCommit[]
  worktreeRoot: string
  reportDir: string
  runTag: string
  testCommand: string
  rerunCommand: string
  admitCommand: string | null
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
  redCount: number | null
  red: string[]
  batchBroke: string[]
  differentFailure: string[]
  notThisBatch: CompareEntry[]
  unclassifiedRed: string[]
  malformed: string[]
}

const RED_RE = /^RED (\S+)(?: \((.*)\))?$/
const COMPARE_RE = /^BASE-COMPARE (\S+) (\S+)(?: \((.*)\))?$/
const VERDICT_RE = /^VERDICT=(\S+)(.*)$/

interface LineAccumulator { red: string[]; compares: CompareEntry[]; verdictLine: string; malformed: string[] }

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
  if (VERDICT_RE.test(line)) { acc.verdictLine = line; return }
  if (line !== '') acc.malformed.push(line)
}

function filesWith(compares: readonly CompareEntry[], verdict: string): string[] {
  return [...new Set(compares.filter((c) => c.verdict === verdict).map((c) => c.file))]
}

/** Parse the FILTERED gate lines. The LAST `VERDICT=` line wins (the gate prints it twice). Any non-empty
 *  line that has none of the three shapes is kept in `malformed`: the input must be the filtered lines only. */
export function parseGateLines(lines: readonly string[]): ParsedGate {
  const acc: LineAccumulator = { red: [], compares: [], verdictLine: '', malformed: [] }
  for (const raw of lines) absorbLine(raw.trim(), acc)
  const vm = VERDICT_RE.exec(acc.verdictLine)
  if (vm === null) throw new Error('gate-red-repair: no "VERDICT=<v> base=<sha> ref=<sha>" line in the gate lines')
  const rest = vm[2] ?? ''
  const red = [...new Set(acc.red)]
  const compared = new Set(acc.compares.map((c) => c.file))
  const redField = verdictField(rest, 'red')
  return {
    verdict: vm[1] ?? '',
    base: verdictField(rest, 'base'),
    ref: verdictField(rest, 'ref'),
    redCount: /^\d+$/.test(redField) ? Number(redField) : null,
    red,
    batchBroke: filesWith(acc.compares, 'batch-broke'),
    differentFailure: filesWith(acc.compares, 'different-failure'),
    notThisBatch: acc.compares.filter((c) => c.verdict !== 'batch-broke' && c.verdict !== 'different-failure'),
    unclassifiedRed: red.filter((f) => !compared.has(f)),
    malformed: acc.malformed,
  }
}

/** Every reason the parsed lines cannot be trusted as a faithful copy of the gate's verdict. */
export function gateProblems(g: ParsedGate): string[] {
  const problems: string[] = []
  if (g.malformed.length > 0) problems.push(`malformed gate line(s): ${g.malformed.join(' | ')}`)
  if (g.redCount !== null && g.redCount !== g.red.length) {
    problems.push(`the verdict says red=${g.redCount} but ${g.red.length} RED line(s) were read`)
  }
  if (!isSha(g.ref)) problems.push(`the verdict line carries no ref sha ("${g.ref}")`)
  const red = new Set(g.red)
  const orphans = [...g.batchBroke, ...g.differentFailure].filter((f) => !red.has(f))
  if (orphans.length > 0) problems.push(`BASE-COMPARE file(s) with no RED line: ${orphans.join(', ')}`)
  // A cause part is keyed `<file>#<index>`: one file diagnosed twice would make two parts share a key.
  const twice = g.batchBroke.filter((f) => g.differentFailure.includes(f))
  if (twice.length > 0) problems.push(`file(s) under more than one BASE-COMPARE verdict: ${twice.join(', ')}`)
  return problems
}

export type TargetKind = 'batch-broke' | 'different-failure'
export interface DiagnoseTarget { file: string; kind: TargetKind }

/** batch-broke files are diagnosed as they are; a different-failure file only with its base log,
 *  because only the failures ABSENT on base are this batch's. */
export function diagnoseTargets(
  g: ParsedGate, baseLogs: Readonly<Record<string, string>>,
): { targets: DiagnoseTarget[]; needsBaseEvidence: string[] } {
  const targets: DiagnoseTarget[] = g.batchBroke.map((file) => ({ file, kind: 'batch-broke' }))
  const needsBaseEvidence: string[] = []
  for (const file of g.differentFailure) {
    if (baseLogs[file] === undefined) needsBaseEvidence.push(file)
    else targets.push({ file, kind: 'different-failure' })
  }
  return { targets, needsBaseEvidence }
}

export interface Selection { selected: DiagnoseTarget[]; skippedByLimit: string[] }

/** The targets this run diagnoses: the window [fileOffset, fileOffset + maxFiles). */
export function selectTargets(targets: readonly DiagnoseTarget[], fileOffset: number, maxFiles: number): Selection {
  const selected = targets.slice(fileOffset, fileOffset + maxFiles)
  const chosen = new Set(selected.map((t) => t.file))
  return { selected, skippedByLimit: targets.filter((t) => !chosen.has(t.file)).map((t) => t.file) }
}

export interface Projection {
  fence: number; load: number; diagnose: number; verify: number; attribute: number; fixAndCheck: number; rerun: number; total: number
}

/** A diagnosed file may name up to this many causes (one red file can carry failures from several branches). */
export const MAX_CAUSES_PER_FILE = 3

/** Worst case per verified cause part with one vote: the attempt and its schema salvage. The pattern's retry
 *  burst fires only on a provenance disqualification, which only an external-CLI bridge verifier can trigger, and
 *  ROLE_ALLOWED_TYPES.verify holds no bridge. Widening that list to a bridge must raise this to 4. */
export const VERIFY_AGENTS_PER_PART = 2

/** The leaf-fence probe, plus the two manifest reads probeAgentType may spawn on a manifest-shaped reply. */
export const FENCE_AGENTS = 3


/** Worst-case agent count for one run. The load agent (gate lines + ref-tree head) always runs; one
 *  attribution agent runs whenever files are diagnosed; the rerun always runs when the run goes to verify. Causes are bounded by MAX_CAUSES_PER_FILE per diagnosed
 *  file and by maxCauses; each fix iteration is a fixer plus at most two checker calls. */
export function projectAgents(
  input: Pick<GateRedRepairInput, 'stopAfter' | 'maxCauses' | 'maxIterations'>, diagnoseCount: number,
): Projection {
  const diagnose = input.stopAfter === 'parse' ? 0 : diagnoseCount
  const attribute = diagnose > 0 ? 1 : 0
  // One cache-warm call, then every cause part a diagnosed file may name.
  const verify = diagnose > 0 ? 1 + diagnose * MAX_CAUSES_PER_FILE * VERIFY_AGENTS_PER_PART : 0
  const fixing = input.stopAfter === 'fix' || input.stopAfter === 'verify'
  const causes = fixing ? Math.min(diagnoseCount * MAX_CAUSES_PER_FILE, input.maxCauses) : 0
  const fixAndCheck = causes * input.maxIterations * 3
  const rerun = input.stopAfter === 'verify' && diagnoseCount > 0 ? 1 : 0
  const parts = { fence: FENCE_AGENTS, load: 1, diagnose, verify, attribute, fixAndCheck, rerun }
  return { ...parts, total: Object.values(parts).reduce((a, b) => a + b, 0) }
}

export function assertWithinCap(p: Projection): void {
  if (p.total <= AGENT_CAP) return
  throw new Error(
    `gate-red-repair: worst case is ${p.total} agents (diagnose ${p.diagnose}, fix+check ${p.fixAndCheck}), ` +
    `above the ${AGENT_CAP}-agent cap — lower maxFiles / maxCauses / maxIterations and run the rest as a ` +
    'further batch with fileOffset',
  )
}

function isSha(value: string): boolean {
  return /^[0-9a-f]{7,64}$/i.test(value.trim())
}

/** Two shas name the same commit when both are hex of 7+ characters and one is a prefix of the other. */
export function shaMatches(a: string, b: string): boolean {
  if (!isSha(a) || !isSha(b)) return false
  const x = a.trim().toLowerCase()
  const y = b.trim().toLowerCase()
  return x.startsWith(y) || y.startsWith(x)
}

export function findCommit(commits: readonly BatchCommit[], sha: string): BatchCommit | undefined {
  return commits.find((c) => shaMatches(c.sha, sha))
}

/** A module path in any spelling (backslashes, `./`, absolute under refTree, `:line[:col]`) → repository-relative. */
export function normalizeModule(path: string, refTree: string): string {
  let p = path.trim().replace(/\\/g, '/').replace(/:\d+(?::\d+)?$/, '').replace(/\/{2,}/g, '/')
  const root = refTree.replace(/\\/g, '/').replace(/\/+$/, '')
  if (root !== '' && p.startsWith(`${root}/`)) p = p.slice(root.length + 1)
  while (p.startsWith('./')) p = p.slice(2)
  return p
}

/** One import edge on the path from the red test file to the faulty module: the importer, the line of its
 *  import, and the specifier exactly as written there. */
export interface ImportEdge { importer: string; line: number; specifier: string }

/** One cause a diagnoser names inside a red file: the failures it explains, where the faulty code is, and the
 *  import chain that reaches it. The originating commit is never the diagnoser's: git decides it. */
export interface CausePart {
  failures: string[]
  causeModule: string
  causeLine: number
  summary: string
  importChain: ImportEdge[]
  attributionEvidence: string
}

/** The diagnose result fields grouping reads (structurally the DIAGNOSE_SCHEMA result). */
export interface Diagnosis {
  outcome: string
  failingTests: string[]
  newFailures: string[]
  causes: CausePart[]
  couldNotVerify: string
}

export interface Diagnosed { file: string; kind: TargetKind; diagnosis: Diagnosis | null }

export interface Cause {
  id: string
  branch: string
  causeModule: string
  commits: string[]
  files: string[]
  diagnoses: Array<{ file: string; kind: TargetKind; part: CausePart }>
}

export interface Unattributed { file: string; reason: string }

export function fileReason(d: Diagnosed): string | null {
  const x = d.diagnosis
  if (x === null) return 'diagnose agent returned nothing'
  if (x.outcome === 'could-not-diagnose') return `could not diagnose: ${x.couldNotVerify}`
  if (d.kind === 'different-failure' && x.newFailures.length === 0) return 'no failure absent on base: not this batch'
  if (x.causes.length === 0) return 'no cause named'
  return null
}

/** Key of one cause part: the red file and the part's index in its diagnosis. */
export function partKey(file: string, index: number): string {
  return `${file}#${index}`
}

/** Per part key, the commit git attributed it to, or why none. */
export type AttributionMap = ReadonlyMap<string, { commit: BatchCommit | null; reason: string }>

function partCommit(p: CausePart, verdict: { commit: BatchCommit | null; reason: string } | undefined): BatchCommit | string {
  if (p.causeModule.trim() === '') return 'no cause module named'
  if (verdict === undefined) return 'no attribution verdict'
  return verdict.commit ?? verdict.reason
}

function addToCause(byKey: Map<string, Cause>, d: Diagnosed, p: CausePart, commit: BatchCommit, module: string): void {
  const key = `${commit.branch}|${module}`
  const cause = byKey.get(key) ?? { id: `cause-${byKey.size + 1}`, branch: commit.branch, causeModule: module, commits: [], files: [], diagnoses: [] }
  if (!cause.commits.includes(commit.sha)) cause.commits.push(commit.sha)
  if (!cause.files.includes(d.file)) cause.files.push(d.file)
  cause.diagnoses.push({ file: d.file, kind: d.kind, part: p })
  byKey.set(key, cause)
}

/** Group every cause a diagnoser named by (originating BRANCH, normalised cause module) — plain code, no
 *  agent. The originating commit of each part comes from `attribution` (decided from git output); one red
 *  file may feed several causes; a part that cannot be attributed is listed with its reason, never dropped. */
export function groupCauses(
  diagnosed: readonly Diagnosed[], refTree: string, attribution: AttributionMap,
): { causes: Cause[]; unattributed: Unattributed[] } {
  const byKey = new Map<string, Cause>()
  const unattributed: Unattributed[] = []
  for (const d of diagnosed) {
    const reason = fileReason(d)
    if (reason !== null || d.diagnosis === null) {
      unattributed.push({ file: d.file, reason: reason ?? 'unattributed' })
      continue
    }
    d.diagnosis.causes.slice(0, MAX_CAUSES_PER_FILE).forEach((p, i) => {
      const commit = partCommit(p, attribution.get(partKey(d.file, i)))
      if (typeof commit === 'string') unattributed.push({ file: d.file, reason: `${p.failures.join(', ')}: ${commit}` })
      else addToCause(byKey, d, p, commit, normalizeModule(p.causeModule, refTree))
    })
  }
  return { causes: [...byKey.values()], unattributed }
}

/** Causes sharing a branch chain on one another, so they run in sequence; branches run in parallel. */
export function causesByBranch(causes: readonly Cause[]): Cause[][] {
  const lanes = new Map<string, Cause[]>()
  for (const c of causes) lanes.set(c.branch, [...(lanes.get(c.branch) ?? []), c])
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
