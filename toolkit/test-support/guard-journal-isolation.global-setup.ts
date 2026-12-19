// Mechanical backstop for the per-worker journal redirect. Snapshot metadata before workers
// start; at teardown read ONLY appended bytes (all bytes for a new/replaced file), as NDJSON.
// Attribute records by cwd inside the repository or suite OS temp root, injected session ids,
// or the existing worker-injected origin=test marker. Foreign sessions/cwds warn, even in CI.
// After run checks, records without an own origin key are foreign (this writer always sets it).
// Malformed complete records and origin-bearing records without usable session/cwd are
// UNATTRIBUTABLE. A final segment without a newline is ignored and counted as partial. With CI or
// WT_GUARD_JOURNAL_ISOLATION_STRICT truthy, run-attributable and unattributable changes fail
// closed; without either signal every change only warns. Truncation, replacement and deletion
// are reported as unattributable, never silently skipped. Warnings show counts and at most three
// identity examples (run evidence first), never full records. A session alone is foreign unless explicitly injected.
// This is attribution evidence, not proof of process identity: another suite under the same
// temp root or using origin=test also counts as test activity. Covered destinations and remaining
// blind spots (same-size in-place rewrites, restored sizes, late writes) are described below.
import { closeSync, existsSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'

// @ts-expect-error ESM runtime module
import { canonicalPluginDataDir, pluginName } from '../../plugin/bin/lib/plugin-data-dir.mjs'

/** The plugin writer's (plugin/bin/lib/guard-journal.mjs baseDir()) fallback destinations, watched as a UNION.
 *  Without WT_GUARD_JOURNAL_DIR the writer journals into the CANONICAL plugin data dir when installed_plugins.json
 *  names the plugin, into CLAUDE_PLUGIN_DATA for an uninstalled --plugin-dir session, and into the legacy dir
 *  otherwise. A test child that bypasses the per-worker redirect resolves from ITS OWN environment, which need not
 *  match this parent's: it may keep or drop the outer override, CLAUDE_CONFIG_DIR or HOME. So the watch is the union
 *  of the outer override (when set) and the canonical and legacy dirs under both this process's home and the OS
 *  account's home (os.userInfo(), which an `env: {}` child still reaches), each with its config dir and the default
 *  `<home>/.claude`. Covered: those environment variants. NOT covered: a child that picks some other HOME, config
 *  dir or explicit journal dir of its own; comparing file identity and size misses same-identity rewrites restored
 *  to the prior size, files created then deleted between snapshots, and writes after teardown. The set is computed ONCE, at
 *  setup: a registry (installed_plugins.json) that starts naming the plugin mid-run, or a relative override that a
 *  child resolves against a different cwd, points the writer at a directory this watch never listed.
 *  Card 1878424989787490016: watching only the legacy dir left the backstop blind on every installed machine.
 *  canonicalPluginDataDir() is pure: resolving here never carries a legacy file over. */
export function watchedJournalDirs({ env = process.env, homes = defaultHomes() }: { env?: NodeJS.ProcessEnv; homes?: string[] } = {}): string[] {
  const dirs: string[] = []
  const override = env.WT_GUARD_JOURNAL_DIR
  if (override) dirs.push(override)
  const configDirs = [env.CLAUDE_CONFIG_DIR, ...homes.map((home) => path.join(home, '.claude'))]
  const name = pluginName()
  for (const configDir of configDirs) {
    if (!configDir) continue
    const canonical = canonicalPluginDataDir({ configDir, pluginName: name }) as string | null
    if (canonical) dirs.push(path.join(canonical, 'wt-guard-journal'))
  }
  for (const home of homes) dirs.push(path.join(home, '.local', 'state', 'wt-guard-journal'))
  const pluginData = env.CLAUDE_PLUGIN_DATA
  if (pluginData) dirs.push(pluginData)
  return [...new Set(dirs)]
}

/** This process's home and the OS account's home (os.userInfo() reads the account database, so it is the home an
 *  `env: {}` child falls back to). Injected by the tests, which must never watch the real machine's journals. */
function defaultHomes(): string[] {
  const homes = [os.homedir()]
  try { homes.push(os.userInfo().homedir) } catch { /* no account entry: the env home is all there is */ }
  return [...new Set(homes)]
}

/** Enables hard failures for run-attributable or unattributable activity. Foreign activity
 *  remains warning-only even when a caller asserts the historical sole-writer signal. */
function soleWriterAssumptionHolds(): boolean {
  if (isTruthyEnv(process.env.CI)) return true
  if (isTruthyEnv(process.env.WT_GUARD_JOURNAL_ISOLATION_STRICT)) return true
  return false
}

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false
  return value !== '0' && value.toLowerCase() !== 'false'
}

type FileState = { size: number; ino: number; dev: number }
type Snapshot = Record<string, FileState>
type Attribution = 'run' | 'foreign' | 'unattributable'
type Summary = Record<Attribution, number> & { partial: number; examples: string[]; changes: string[] }
type BackstopOptions = { dirs?: string[]; runRoots?: string[]; sessions?: string[] }

function snapshot(dirs: string[]): Snapshot {
  const out: Snapshot = {}
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.ndjson')) continue
      const { size, ino, dev } = statSync(path.join(dir, f))
      out[path.join(dir, f)] = { size, ino, dev }
    }
  }
  return out
}

export default function setup(): () => void {
  return setupBackstop()
}

/** The backstop itself; `dirs` is injectable so a test watches only directories it owns. */
export function setupBackstop({ dirs = watchedJournalDirs(), runRoots = defaultRunRoots(), sessions = [] }: BackstopOptions = {}): () => void {
  const before = snapshot(dirs)
  const roots = runRoots.map(canonical)
  return function teardown() {
    const summary = summarizeChanges(before, snapshot(dirs), roots, sessions)
    if (summary.changes.length === 0) return
    const message = `GUARD JOURNAL CHANGED: run=${summary.run} foreign=${summary.foreign} unattributable=${summary.unattributable} partial=${summary.partial}. ` +
      `Changes: ${JSON.stringify(summary.changes)}. Example sessions/cwds: ${JSON.stringify(summary.examples)}. ` +
      'Run leaks: pass WT_GUARD_JOURNAL_DIR to every guard-hook child. Foreign activity is warning-only.'
    if (soleWriterAssumptionHolds() && summary.run + summary.unattributable > 0) throw new Error(message)
    console.warn(message)
  }
}

function defaultRunRoots(): string[] {
  return [path.resolve(import.meta.dirname, '../..'), process.cwd(), os.tmpdir()]
}

function canonical(value: string): string {
  try { return realpathSync(value) } catch { return path.resolve(value) }
}

function insideRoot(cwd: string, root: string): boolean {
  const relative = path.relative(root, canonical(cwd))
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function classify(line: string, roots: string[], sessions: string[]): { attribution: Attribution; example?: string } {
  let record: { cwd?: unknown; session?: unknown; origin?: unknown } | null
  try { record = JSON.parse(line) as typeof record } catch { return { attribution: 'unattributable' } }
  if (!record || typeof record !== 'object') return { attribution: 'unattributable' }
  const cwd = absoluteCwd(record.cwd)
  const session = stringValue(record.session)
  const example = `session=${session.slice(0, 160)} cwd=${cwd.slice(0, 240)}`
  if (record.origin === 'test' || belongsToRun(cwd, session, roots, sessions)) {
    return { attribution: 'run', example }
  }
  // This tree's writer always supplies origin; older or external writers may omit it.
  if (!Object.hasOwn(record, 'origin')) return { attribution: 'foreign', example }
  return { attribution: cwd || session ? 'foreign' : 'unattributable', example }
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function absoluteCwd(value: unknown): string {
  const cwd = stringValue(value)
  return path.isAbsolute(cwd) ? cwd : ''
}

function belongsToRun(cwd: string, session: string, roots: string[], sessions: string[]): boolean {
  if (session && sessions.includes(session)) return true
  return Boolean(cwd && roots.some((root) => insideRoot(cwd, root)))
}

function visitAppendedLines(file: string, start: number, end: number, visit: (line: string) => void): number {
  const fd = openSync(file, 'r')
  const decoder = new StringDecoder('utf8')
  const buffer = Buffer.alloc(64 * 1024)
  let pending = ''
  try {
    for (let offset = start; offset < end;) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, end - offset), offset)
      if (count === 0) break
      offset += count
      const lines = (pending + decoder.write(buffer.subarray(0, count))).split('\n')
      pending = lines.pop() ?? ''
      for (const line of lines) visit(line)
    }
    pending += decoder.end()
    return pending ? 1 : 0
  } finally { closeSync(fd) }
}

/** Offset where the record that was unfinished at the setup snapshot begins (`offset` itself when the
 *  snapshot ended on a newline): a writer mid-line at setup finishes that record later, and the record
 *  is judged whole, not as its tail. */
function recordStart(file: string, offset: number): number {
  const fd = openSync(file, 'r')
  const buffer = Buffer.alloc(4096)
  try {
    for (let end = offset; end > 0;) {
      const begin = Math.max(0, end - buffer.length)
      const count = readWindow(fd, buffer, end - begin, begin)
      const newline = buffer.subarray(0, count).lastIndexOf(0x0a)
      if (newline !== -1) return begin + newline + 1
      end = begin
    }
    return 0
  } finally { closeSync(fd) }
}

/** Fills `length` bytes from `position`; a premature EOF means the file changed under the scan,
 *  which the caller's catch counts as unattributable rather than guessing a record boundary. */
function readWindow(fd: number, buffer: Buffer, length: number, position: number): number {
  let filled = 0
  while (filled < length) {
    const count = readSync(fd, buffer, filled, length - filled, position + filled)
    if (count === 0) throw new Error('journal shrank during the record-boundary scan')
    filled += count
  }
  return filled
}

function changedRange(before: FileState | undefined, after: FileState | undefined): { start: number; change: string; uncertain: boolean } | null {
  if (!after) return { start: 0, change: 'deleted', uncertain: true }
  if (!before) return { start: 0, change: 'new', uncertain: false }
  if (before.ino !== after.ino || before.dev !== after.dev) return { start: 0, change: 'replaced', uncertain: true }
  if (after.size < before.size) return { start: 0, change: 'shrunk', uncertain: true }
  if (after.size === before.size) return null
  return { start: before.size, change: 'grown', uncertain: false }
}

function summarizeChanges(before: Snapshot, after: Snapshot, roots: string[], sessions: string[]): Summary {
  const summary: Summary = { run: 0, foreign: 0, unattributable: 0, partial: 0, examples: [], changes: [] }
  for (const file of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const range = changedRange(before[file], after[file])
    if (!range) continue
    summary.changes.push(`${file}: ${range.change} ${before[file]?.size ?? 0} -> ${after[file]?.size ?? 0} bytes`)
    if (range.uncertain) summary.unattributable++
    const current = after[file]
    if (current) summarizeAppended(summary, file, range, current.size, { roots, sessions })
  }
  return summary
}

function summarizeAppended(summary: Summary, file: string, range: { start: number; change: string }, end: number,
  { roots, sessions }: { roots: string[]; sessions: string[] }): void {
  try {
    const start = range.change === 'grown' ? recordStart(file, range.start) : range.start
    summary.partial += visitAppendedLines(file, start, end, (line) => {
      const { attribution, example } = classify(line, roots, sessions)
      summary[attribution]++
      addExample(summary.examples, example, attribution)
    })
  } catch { summary.unattributable++ }
}

function addExample(examples: string[], example: string | undefined, attribution: Attribution): void {
  if (!example || examples.includes(example)) return
  if (attribution === 'run') examples.unshift(example)
  else if (examples.length < 3) examples.push(example)
  if (examples.length > 3) examples.pop()
}
