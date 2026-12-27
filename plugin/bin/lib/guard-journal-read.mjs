// guard-journal-read.mjs — the ONE shared parser/aggregator for plugin/bin/lib/guard-journal.mjs's
// NDJSON records. Extracted from wt-guard-journal-scan.mjs (card 1836526445) so a second reader —
// the SessionStart recurrence surface, wt-guard-recurrence-hook.mjs — does not re-implement the
// parse. A second parser drifts from the first; then two numbers disagree with nothing saying
// which one is right (a duplicated-shape defect this repo's own step-back rule names directly).
//
// Every caller — the CLI and the hook — gets identical: which week-files were read, per-guard
// blocked/warned/total, origin split, and the per-guard `classes` breakdown, from the same code path.
//
// FAIL-OPEN CONTRACT: this module only READS. It never throws for a missing directory, an
// unreadable directory, an unreadable individual week-file, or a malformed line — each of those
// is reported as a distinct, named outcome (see the return shape below), never an exception. A
// caller that wants "throw on trouble" gets nothing here; every one of the two current callers
// wants "degrade to a stated outcome", which is why this boundary is drawn here rather than at
// each call site.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pluginName, resolvePluginDataDir } from './plugin-data-dir.mjs'

/** Resolve the journal directory the same way guard-journal.mjs's baseDir() does — same
 *  override precedence (WT_GUARD_JOURNAL_DIR first), so a reader and the writer never disagree
 *  about which directory "the journal" means. */
export function defaultGuardJournalDir() {
  return process.env.WT_GUARD_JOURNAL_DIR || resolvePluginDataDir({
    fallback: join(homedir(), '.local', 'state', 'wt-guard-journal'),
    pluginName: pluginName(),
  }).dir
}

// `silent`: the guard fired but said nothing; `corrected`: it rewrote the tool input.
const FIRING_DECISIONS = ['blocked', 'warned', 'silent', 'corrected']

const emptyOrigins = () => ({ real: 0, test: 0, unknown: 0 })
const originOf = (entry) => entry.origin === 'real' || entry.origin === 'test' ? entry.origin : 'unknown'

/** Week-files of the journal, newest first. Throws when the directory cannot be read. */
function listWeekFiles(dir) {
  return readdirSync(dir)
    // Auxiliary verdict files share this directory; only weekly buckets are firings.
    .filter((f) => /^\d{4}-W\d{2}\.ndjson$/.test(f))
    .map((f) => ({ name: f, path: join(dir, f) }))
    .sort((a, b) => (a.name < b.name ? 1 : -1)) // newest ISO-week filename first, lexicographic == chronological
}

function* linesOf(files) {
  for (const file of files) yield* linesInWeek(file)
}

function linesInWeek(file) {
  try {
    return readFileSync(file.path, 'utf8').split('\n').filter((line) => line.trim())
  } catch {
    return [] // one unreadable week-file must not sink the whole report
  }
}

/** The record on one line, or null when it is unusable. Only `guard` is required to be a string:
 *  a future version's extra or renamed fields are ignored, never rejected. */
function parseEntry(line) {
  try {
    const entry = JSON.parse(line)
    return typeof entry?.guard === 'string' ? entry : null
  } catch {
    return null
  }
}

/** Decision, origin, class and session aggregates of one guard. */
function emptyGuard() {
  return {
    blocked: 0,
    warned: 0,
    silent: 0,
    corrected: 0,
    origins: emptyOrigins(),
    classes: new Map(),
    classOrigins: new Map(),
    unclassedTotal: 0,
    unclassedOrigins: emptyOrigins(),
    sessions: new Set(),
    unknownSessionEvents: 0,
  }
}

function countFiring(g, entry, hasClass) {
  const origin = originOf(entry)
  g[entry.decision] += 1
  g.origins[origin] += 1
  if (!hasClass) {
    g.unclassedTotal += 1
    g.unclassedOrigins[origin] += 1
    return
  }
  if (!g.classOrigins.has(entry.class)) g.classOrigins.set(entry.class, emptyOrigins())
  g.classOrigins.get(entry.class)[origin] += 1
}

function countEntry(g, entry) {
  if (typeof entry.session === 'string' && entry.session) g.sessions.add(entry.session)
  else g.unknownSessionEvents += 1
  const hasClass = typeof entry.class === 'string' && entry.class !== ''
  if (hasClass) g.classes.set(entry.class, (g.classes.get(entry.class) || 0) + 1)
  if (FIRING_DECISIONS.includes(entry.decision)) countFiring(g, entry, hasClass)
}

function toRow([guard, g]) {
  return {
    guard,
    blocked: g.blocked,
    warned: g.warned,
    silent: g.silent,
    corrected: g.corrected,
    total: g.blocked + g.warned + g.silent + g.corrected,
    origins: g.origins,
    sessions: g.sessions.size,
    unknownSessionEvents: g.unknownSessionEvents,
    classes: Object.fromEntries(g.classes),
    classOrigins: Object.fromEntries(g.classOrigins),
    unclassedTotal: g.unclassedTotal,
    unclassedOrigins: g.unclassedOrigins,
  }
}

function aggregate(files) {
  const perGuard = new Map()
  let unreadableLines = 0
  let totalLines = 0
  for (const line of linesOf(files)) {
    totalLines += 1
    const entry = parseEntry(line)
    if (!entry) {
      unreadableLines += 1
      continue
    }
    if (!perGuard.has(entry.guard)) perGuard.set(entry.guard, emptyGuard())
    countEntry(perGuard.get(entry.guard), entry)
  }
  const rows = [...perGuard.entries()].map(toRow).sort((a, b) => b.total - a.total)
  return { totalEvents: rows.reduce((s, r) => s + r.total, 0), totalLines, unreadableLines, rows }
}

/**
 * Read and aggregate the guard journal over a window of the most recent week-files.
 *
 * @param {object} [opts]
 * @param {number} [opts.weeks=1]   - how many of the most recent week-files to include.
 * @param {boolean} [opts.all=false] - include every week-file found, regardless of age (overrides weeks).
 * @param {string} [opts.baseDir]   - override the journal directory (defaults to defaultGuardJournalDir()).
 * @returns {
 *   {ok:true, baseDir:string, window:string, weekFiles:string[], totalEvents:number,
 *    totalLines:number, unreadableLines:number, rows:Array<{guard:string, blocked:number,
 *    warned:number, silent:number, corrected:number, total:number, sessions:number, unknownSessionEvents:number,
 *    origins:{real:number,test:number,unknown:number}, classes:Record<string,number>,
 *    classOrigins:Record<string,{real:number,test:number,unknown:number}>, unclassedTotal:number,
 *    unclassedOrigins:{real:number,test:number,unknown:number}>}
 *   |
 *   {ok:false, exitCode:2|3, message:string, baseDir:string}
 * }
 */
export function readGuardJournal({ weeks = 1, all = false, baseDir } = {}) {
  const dir = baseDir || defaultGuardJournalDir()
  const failed = (exitCode, message) => ({ ok: false, exitCode, message, baseDir: dir })
  if (!existsSync(dir)) return failed(2, `No guard journal at ${dir} — no guard has recorded a block or warning yet.`)

  let files
  try {
    files = listWeekFiles(dir)
  } catch (error) {
    return failed(3, `Guard journal directory ${dir} exists but could not be read: ${error.message}`)
  }

  const count = Math.max(1, weeks)
  const selected = all ? files : files.slice(0, count)
  return {
    ok: true,
    baseDir: dir,
    window: all ? 'all recorded weeks' : `last ${count} week-file(s)`,
    weekFiles: selected.map((f) => f.name),
    ...aggregate(selected),
  }
}
