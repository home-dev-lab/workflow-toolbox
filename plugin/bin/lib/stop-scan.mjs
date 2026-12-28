import { readdirSync, readFileSync, mkdirSync, writeFileSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const STOP_SCAN_BUDGET_MS = 900

export function loadScanState(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return {} }
}

export function saveScanState(file, state) {
  const temporary = `${file}.${process.pid}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(temporary, JSON.stringify(state), 'utf8')
    renameSync(temporary, file)
  } catch { /* Bookkeeping failure repeats work. */ }
}

function readDirectory(item, options) {
  options.onDirectory(item.path, item.depth)
  try {
    return options.readdir(item.path, { withFileTypes: true }).map((entry) => ({
      name: entry.name, directory: entry.isDirectory(), file: entry.isFile(),
    }))
  } catch { return [] }
}

function step(record, options) {
  if (!record.current) {
    record.current = record.pending.shift()
    record.entries = readDirectory(record.current, options)
    record.index = 0
  }
  const entry = record.entries[record.index++]
  if (entry) {
    const file = join(record.current.path, entry.name)
    if (!options.skip(entry.name, file)) {
      if (entry.directory && record.current.depth < options.depth) {
        record.pending.push({ path: file, depth: record.current.depth + 1 })
      }
      options.visit(file, entry, record.current.path)
    }
  }
  if (record.index >= record.entries.length) {
    delete record.current
    delete record.entries
  }
  return !record.current && !record.pending.length
}

const DEFAULTS = { state: {}, skip: () => false, depth: Infinity, now: Date.now,
  budgetMs: STOP_SCAN_BUDGET_MS, maxSteps: 2000, readdir: readdirSync, onDirectory: () => {} }

function orderedRoots(roots, folders) {
  return [...new Set(roots)].sort((a, b) => (folders[a]?.lastFull ?? -1) - (folders[b]?.lastFull ?? -1))
}

function scanRoot(root, record, opts, budget) {
  const resumed = Boolean(record.pending)
  record.pending ||= [{ path: root, depth: 0 }]
  while (budget.steps < opts.maxSteps && opts.now() < budget.deadline) {
    budget.steps++
    if (!step(record, opts)) continue
    record.lastFull = opts.now()
    delete record.pending
    return { done: true, current: !resumed && opts.now() < budget.deadline }
  }
  return { done: false, current: false }
}

export function scanTurn(options) {
  const opts = { ...DEFAULTS, ...options }
  const folders = opts.state.folders || {}
  const deadline = opts.deadline ?? opts.now() + opts.budgetMs
  const budget = { steps: 0, deadline }
  let completed = 0
  for (const root of orderedRoots(opts.roots, folders)) {
    const record = folders[root] ||= { lastFull: -1 }
    const result = scanRoot(root, record, opts, budget)
    if (!result.done) break
    if (result.current) completed++
  }
  const complete = completed === new Set(opts.roots).size && opts.now() < deadline
  return { state: { folders }, complete, status: complete ? 'known' : 'bounded' }
}

export function projectScan(file, options) {
  const result = scanTurn({ ...options, state: loadScanState(file) })
  saveScanState(file, result.state)
  return result
}

// The caller passes only the reports it examined in this run: what it just read wins, whatever the file's date
// (a report moved into place keeps its old date), and what another session recorded meanwhile stays.
export function mergeShownReports(file, examined) {
  saveScanState(file, { ...loadScanState(file), ...examined })
}

export function decisionActivity(status) {
  return status === 'bounded' ? 'idle' : status
}

export function lessonNotice({ complete, fresh, session, file }) {
  if (fresh) return true
  if (complete) return false
  const state = loadScanState(file)
  if (state[session]) return false
  saveScanState(file, { ...state, [session]: true })
  return true
}
