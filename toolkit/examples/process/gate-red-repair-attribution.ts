// gate-red-repair-attribution.ts — the PURE half of commit attribution. A diagnose agent has no git,
// so it never picks the originating commit: it returns the import chain from the red test file to the
// faulty module as structured edges, and this module composes the git commands that decide which batch
// commit introduced each edge and the cause line, then picks the commit from their output in plain code.
//
// Picking rule (the one this workflow applies):
//   - per query (one import edge, or the cause line), the INTRODUCER is the OLDEST commit git lists in
//     base..ref: `git log -S<specifier> -- <importer>` lists every commit that changed the count of that
//     specifier in the importer, so a later commit that only adds a second mention cannot take the edge;
//   - across the queries of one cause, the commit is the NEWEST introducer by committer time: the chain
//     (and so the failure) exists only once its last missing piece landed;
//   - an introducer that is not one of args.commits, a git query that failed, or no introducer at all
//     makes the cause `unattributed` with that reason. It is never assigned silently.

import type { BatchCommit, CausePart, Diagnosed, ImportEdge } from './gate-red-repair-lib.js'
import { findCommit, MAX_CAUSES_PER_FILE, normalizeModule, partKey, shaMatches, shellQuote } from './gate-red-repair-lib.js'

/** One git command whose output decides one piece of one cause. */
export interface GitQuery { id: string; kind: 'edge' | 'cause-line'; target: string; command: string }

export interface AttributionPlan {
  queries: GitQuery[]
  /** Per part key, the ids of the queries that decide it. */
  parts: Map<string, string[]>
  /** The command printing every batch commit's full sha and committer time (the order). */
  timesCommand: string
  /** Set when no query can be composed (for example the gate base is not a sha). */
  refused: string
}

export interface AttributionContext { repo: string; base: string; ref: string; refTree: string }

const HEX = /^[0-9a-f]{7,64}$/i

function edgeCommand(ctx: AttributionContext, edge: ImportEdge): string {
  const importer = normalizeModule(edge.importer, ctx.refTree)
  return `git -C ${shellQuote(ctx.repo)} log --format=%H ${shellQuote(`-S${edge.specifier}`)} ${ctx.base}..${ctx.ref} -- ${shellQuote(importer)}`
}

function lineCommand(ctx: AttributionContext, module: string, line: number): string {
  const path = normalizeModule(module, ctx.refTree)
  return `git -C ${shellQuote(ctx.repo)} log --format=%H --no-patch ${shellQuote(`-L${line},${line}:${path}`)} ${ctx.base}..${ctx.ref}`
}

class QueryBook {
  readonly queries: GitQuery[] = []
  readonly #byCommand = new Map<string, string>()
  /** Identical commands (one edge shared by many red files) run once. */
  add(kind: GitQuery['kind'], target: string, command: string): string {
    const known = this.#byCommand.get(command)
    if (known !== undefined) return known
    const id = `q${this.queries.length + 1}`
    this.queries.push({ id, kind, target, command })
    this.#byCommand.set(command, id)
    return id
  }
}

function usableEdge(e: ImportEdge): boolean {
  return e.importer.trim() !== '' && e.specifier.trim() !== ''
}

function partQueries(ctx: AttributionContext, book: QueryBook, part: CausePart): string[] {
  const ids = part.importChain.filter(usableEdge).map((e) =>
    book.add('edge', `${e.importer}:${e.line} -> ${e.specifier}`, edgeCommand(ctx, e)))
  if (part.causeModule.trim() !== '' && part.causeLine > 0) {
    ids.push(book.add('cause-line', `${part.causeModule}:${part.causeLine}`, lineCommand(ctx, part.causeModule, part.causeLine)))
  }
  return ids
}

/** Compose every git command attribution needs; plain code, so the agent that runs them chooses nothing. */
export function planAttribution(ctx: AttributionContext, diagnosed: readonly Diagnosed[], commits: readonly BatchCommit[]): AttributionPlan {
  const book = new QueryBook()
  const parts = new Map<string, string[]>()
  const timesCommand = `git -C ${shellQuote(ctx.repo)} show -s --format='%H %ct' ${commits.map((c) => c.sha).join(' ')}`
  const refused = HEX.test(ctx.base) && HEX.test(ctx.ref) ? '' : `the gate base "${ctx.base}" or ref "${ctx.ref}" is not a sha`
  for (const d of diagnosed) {
    const causes = (d.diagnosis?.causes ?? []).slice(0, MAX_CAUSES_PER_FILE)
    causes.forEach((part, i) => parts.set(partKey(d.file, i), refused === '' ? partQueries(ctx, book, part) : []))
  }
  return { queries: book.queries, parts, timesCommand, refused }
}

/** The one script the attribution agent runs verbatim: each command between two marker lines, its exit
 *  code on the closing marker, so the parser reads only what git printed for that query. */
export function attributionScript(plan: AttributionPlan): string {
  const block = (id: string, command: string) => [`echo '@@Q ${id} BEGIN'`, command, `echo "@@Q ${id} EXIT=$?"`]
  return [
    ...plan.queries.flatMap((q) => block(q.id, q.command)),
    ...block('times', plan.timesCommand),
  ].join('\n')
}

export interface QueryResult { exit: number | null; lines: string[] }

const BEGIN_RE = /^@@Q (\S+) BEGIN$/
const END_RE = /^@@Q (\S+) EXIT=(\d+)$/

/** Read the script's output back into per-query results. A query with no closing marker has exit null. */
export function parseAttributionOutput(output: string): Map<string, QueryResult> {
  const out = new Map<string, QueryResult>()
  let open: QueryResult | null = null
  let openId = ''
  for (const raw of output.split('\n')) {
    const line = raw.trim()
    const begin = BEGIN_RE.exec(line)
    const end = END_RE.exec(line)
    if (begin?.[1] !== undefined) {
      openId = begin[1]
      open = { exit: null, lines: [] }
      out.set(openId, open)
    } else if (open !== null && end?.[1] === openId) {
      open.exit = Number(end[2])
      open = null
    } else if (open !== null && line !== '') {
      open.lines.push(line)
    }
  }
  return out
}

function commitTimes(times: QueryResult | undefined): Map<string, number> {
  const out = new Map<string, number>()
  for (const line of times?.lines ?? []) {
    const m = /^([0-9a-f]{40}) (\d+)$/i.exec(line)
    if (m?.[1] !== undefined) out.set(m[1].toLowerCase(), Number(m[2]))
  }
  return out
}

export type Verdict = { commit: BatchCommit; reason: '' } | { commit: null; reason: string }

/** Per query, its introducer: the OLDEST sha git listed (git log prints newest first). */
function introducer(r: QueryResult): string | null {
  const shas = r.lines.filter((l) => /^[0-9a-f]{40}$/i.test(l))
  return shas[shas.length - 1] ?? null
}

interface Collected { listed: BatchCommit[]; unlisted: string[]; failed: string[] }

function collect(ids: readonly string[], results: ReadonlyMap<string, QueryResult>, commits: readonly BatchCommit[]): Collected {
  const got: Collected = { listed: [], unlisted: [], failed: [] }
  for (const id of ids) {
    const r = results.get(id)
    if (r === undefined || r.exit !== 0) { got.failed.push(`${id} exit ${r?.exit ?? 'none'}`); continue }
    const sha = introducer(r)
    if (sha === null) continue
    const c = findCommit(commits, sha)
    if (c === undefined) got.unlisted.push(sha)
    else if (!got.listed.includes(c)) got.listed.push(c)
  }
  return got
}

function newest(listed: readonly BatchCommit[], times: ReadonlyMap<string, number>): Verdict {
  const timed = listed.map((c) => ({ c, t: [...times.entries()].find(([sha]) => shaMatches(sha, c.sha))?.[1] }))
  const missing = timed.filter((x) => x.t === undefined).map((x) => x.c.sha)
  if (missing.length > 0) return { commit: null, reason: `no committer time for ${missing.join(', ')}: cannot order the candidates` }
  const best = timed.reduce((a, b) => ((b.t ?? 0) >= (a.t ?? 0) ? b : a))
  return { commit: best.c, reason: '' }
}

/** Pick the originating commit of one cause part from git's answers (rule in the file header). */
export function pickCommit(
  ids: readonly string[], results: ReadonlyMap<string, QueryResult>, commits: readonly BatchCommit[],
): Verdict {
  if (ids.length === 0) return { commit: null, reason: 'no import edge and no cause line to attribute' }
  const got = collect(ids, results, commits)
  if (got.failed.length > 0) return { commit: null, reason: `git query failed: ${got.failed.join(', ')}` }
  if (got.unlisted.length > 0) return { commit: null, reason: `git names ${got.unlisted.join(', ')}, not in args.commits` }
  const only = got.listed.length === 1 ? got.listed[0] : undefined
  if (only !== undefined) return { commit: only, reason: '' }
  if (got.listed.length === 0) return { commit: null, reason: 'git found no batch commit that introduced the cause line or any import edge' }
  return newest(got.listed, commitTimes(results.get('times')))
}

/** Every part's verdict, keyed by partKey. A refused plan or a missing agent output refuses every part. */
export function attributeParts(
  plan: AttributionPlan, output: string | null, commits: readonly BatchCommit[],
): Map<string, Verdict> {
  const results = output === null ? new Map<string, QueryResult>() : parseAttributionOutput(output)
  const verdicts = new Map<string, Verdict>()
  for (const [key, ids] of plan.parts) {
    if (plan.refused !== '') verdicts.set(key, { commit: null, reason: plan.refused })
    else if (output === null && ids.length > 0) verdicts.set(key, { commit: null, reason: 'the attribution agent returned nothing' })
    else verdicts.set(key, pickCommit(ids, results, commits))
  }
  return verdicts
}
