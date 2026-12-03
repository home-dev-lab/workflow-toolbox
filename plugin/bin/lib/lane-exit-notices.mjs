import path from 'node:path'
import { laneHostStateRoot } from './host/lane-host-dir.mjs'
import { createExitNoticeStore } from './host/lane-exit-store.mjs'
import { laneRunStartMs } from './host/lane-report.mjs'
import { classifyLane as defaultClassifyLane, writeJsonAtomic } from './lane-supervisor-core.mjs'
import { deliverLauncherRoute, routeLauncherEvent, storedLauncherRoute } from './launcher-routing.mjs'
import { pendingLauncherEvents } from './host/launcher-events.mjs'
import { writeLauncherLine } from './host/launcher-event-io.mjs'

// A day covers resumed sessions without scanning the machine's entire lane history.
const EXIT_NOTICE_LOOKBACK_MS = 24 * 60 * 60 * 1000
// Bound per-session archives even during unusually high launch volume.
const EXIT_NOTICE_MAX_ENTRIES = 10_000
// Exceed the 24-hour lookback so sessions resumed within a week retain their archives.
const EXIT_NOTICE_ARCHIVE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const TERMINAL = new Set(['exited', 'abandoned', 'launch-failed'])
const singleLine = (value) => String(value).replace(/[\r\n\u2028\u2029]/g, ' ')
const order = (a, b) => a.at - b.at || a.runId.localeCompare(b.runId)

const ownedRecord = (record, sessionId) => record?.ownerSessionId === sessionId
  && typeof record.runId === 'string' && typeof record.worktree === 'string'

function completedEntry(record, modifiedAt, settings, now) {
  if (!ownedRecord(record, settings.sessionId)) return null
  if (!TERMINAL.has(record.state)) {
    const verdict = settings.classifyLane(record)
    if (verdict.worker !== 'gone' || verdict.child !== 'gone') return null
  }
  const parsed = Date.parse(record.exitedAt)
  const at = Number.isFinite(parsed) ? parsed : modifiedAt
  return at >= now - settings.lookbackMs ? { runId: record.runId, at } : null
}

function reportField(record, store) {
  const found = store.resolveLaneReport(record.worktree, laneRunStartMs(record))
  if (found.status === 'present') return `report=${found.path} present`
  if (found.status === 'unknown') return `report=unknown: .lane could not be read (${found.error})`
  const older = found.older ? ' (older: ' + found.older + ')' : ''
  return `report=none found among ${found.searched.join(', ')}${older}`
}

function completionLine(record, store) {
  const exit = Number.isFinite(record.exit) ? record.exit : 'unknown'
  const fields = `owner=${record.owner ?? 'unknown'} worktree=${record.worktree} runId=${record.runId} state=${record.state} exit=${exit} at=${record.exitedAt ?? 'unknown'}`
  return singleLine(`LANE exited: ${fields} ${reportField(record, store)}`)
}

function boundedArchive(archive, now, settings) {
  const entries = [...archive.entries.values()].filter((entry) => entry.at >= now - settings.lookbackMs).sort(order)
  const dropped = entries.splice(0, Math.max(0, entries.length - settings.maxEntries))
  // Retain an eviction watermark so a capped archive cannot reannounce its dropped runs.
  const previous = archive.through?.at >= now - settings.lookbackMs ? archive.through : null
  const through = dropped.at(-1) ?? previous
  return { version: 1, entries, through }
}

function scanCompletions(settings, archive) {
  const now = settings.clock(); let found = 0
  for (const { record, modifiedAt } of settings.store.records(settings.stateRoot, now - settings.lookbackMs, settings.reportSkip)) {
    try {
      const entry = completedEntry(record, modifiedAt, settings, now)
      if (!entry || archive.entries.has(entry.runId) || (!record.launcherAgentId && archive.through && order(entry, archive.through) <= 0)) continue
      found += routeCompletion(record, entry, { settings, archive, now })
    } catch (error) { settings.reportSkip(record.worktree, error) }
  }
  scanLaneOrphans(settings, now)
  persistArchive(settings, archive, archive.entries, now)
  if (archive.baseline) settings.stdout(`LANE exit-watch baseline: ${found} finished lanes recorded, not announced`)
  archive.baseline = false
  settings.store.pruneArchives?.(settings.file, now - EXIT_NOTICE_ARCHIVE_RETENTION_MS, settings.reportSkip)
}

function persistArchive(settings, archive, entries, now) {
  const persisted = boundedArchive({ ...archive, entries }, now, settings)
  settings.write(settings.file, persisted)
  archive.entries = new Map(persisted.entries.map((entry) => [entry.runId, entry])); archive.through = persisted.through
}

function routeCompletion(record, entry, { settings, archive, now }) {
  const routed = routeLauncherEvent(record, { key: `${record.ownerSessionId}:${record.worktree}:${entry.runId}:exit`, line: completionLine(record, settings.store) }, { ...settings, now })
  if (!routed.main) return 0
  const entries = new Map(archive.entries); entries.set(entry.runId, entry)
  persistArchive(settings, archive, entries, now)
  if (!archive.baseline || record.launcherAgentId) deliverLauncherRoute(routed, settings.stdout)
  // The baseline summary counts suppressed main history, not announced orphans.
  return record.launcherAgentId ? 0 : 1
}

function scanLaneOrphans(settings, now) {
  for (const event of pendingLauncherEvents(settings)) {
    try { deliverLauncherRoute(storedLauncherRoute(event, { ...settings, now }), settings.stdout) }
    catch (error) { settings.reportSkip(event.name, error) }
  }
}

function noticeSettings(options) {
  const stateRoot = options.stateRoot ?? laneHostStateRoot()
  const dataDir = options.dataDir ?? path.join(path.dirname(stateRoot), 'wt-lane-exit-notices')
  return { stateRoot, livenessDir: options.livenessDir, file: path.join(dataDir, `${options.sessionId}.json`), sessionId: options.sessionId,
    monotonicClock: options.monotonicClock, observations: options.observations, reportReason: options.reportReason,
    clock: options.clock ?? Date.now, classifyLane: options.classifyLane ?? defaultClassifyLane,
    lookbackMs: options.lookbackMs ?? EXIT_NOTICE_LOOKBACK_MS, maxEntries: options.maxEntries ?? EXIT_NOTICE_MAX_ENTRIES,
    store: options.store ?? createExitNoticeStore(), write: options.write ?? writeJsonAtomic,
    stdout: options.stdout ?? writeLauncherLine, reportSkip: options.reportSkip }
}

export function createLaneExitNotices(options = {}) {
  const sessionId = options.sessionId ?? process.env.CLAUDE_CODE_SESSION_ID
  const stderr = options.stderr ?? ((line) => process.stderr.write(`${line}\n`))
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(sessionId)) {
    stderr('wt-lane-orphan-watch: completion notices disabled: CLAUDE_CODE_SESSION_ID is missing or invalid')
    return () => {}
  }
  let reported = false; let settings; let archive
  const skipped = new Set()
  const reportSkip = (file, error) => {
    if (skipped.has(file)) return
    skipped.add(file)
    stderr(singleLine(`wt-lane-orphan-watch: completion scan skipped ${file}: ${error instanceof Error ? error.message : String(error)}`))
  }
  const report = (error) => {
    if (!reported) stderr(`wt-lane-orphan-watch: completion scan failed; will retry: ${error instanceof Error ? error.message : String(error)}`)
    reported = true
  }
  return () => {
    try {
      settings ??= noticeSettings({ ...options, sessionId, reportSkip, reportReason: options.reportReason ?? stderr })
      archive ??= settings.store.load(settings.file, report)
      scanCompletions(settings, archive)
    } catch (error) { report(error) }
  }
}
