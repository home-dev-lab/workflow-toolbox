#!/usr/bin/env node
// Delegated-arc watcher, shipped as a plugin monitor.
//
// WHAT IT WATCHES: subagent transcripts of the CURRENT project's sessions,
// corroborated by the outbound-guard stop journal and optional liveness declarations.
// The current main session's completion enqueues additionally yield WAKE relays when
// their owners have not resumed (FORWARD candidates exist only in wt-delegate-wake-scan.mjs). Stale-transcript
// detection stays quiet for a clean end_turn or a harness-confirmed finish; a liveness file with no usable transcript
// correlation key is surfaced separately as UNCORRELATABLE rather than read as silence.
//
// WHY A MONITOR AND NOT A REMINDER: a delegated agent that dies to a quota wall,
// a lost turn, or a crash produces NO completion event. Transcript staleness is
// the one signal that always fires. Model-token cost of this watcher: zero.
//
// ⚠ STALENESS DETECTS SILENCE, NOT DEATH. An agent legitimately waiting on a
// background executor writes nothing while it waits, which looks identical to a
// dead one. Treat a STALE line as an observation to check, never as a verdict.
//
// Every line goes to STDOUT: the monitor mechanism reads stdout only, so a
// failure written to stderr would be indistinguishable from this watcher never
// having been armed.
//
// GATED ON THIS SESSION'S OWN FIRST DELEGATION, not on session start. The
// manifest can only declare `"when": "always"` — Claude Code's monitor schema
// accepts no other trigger (confirmed against the installed CLI: `when` is
// `"always"` or `"on-skill-invoke:<skill>"`, and delegation is not a skill
// invocation) — so every session that loads this plugin used to start this
// watcher, including a read-only relay that never spawns a subagent and can
// do nothing with a STALE/GONE event. A relay measured 2026-07-30 armed
// before it even received its own role.
//
// The fix does not try to answer "am I a main session?" — that information
// does not exist yet when the manifest runs, so no heuristic can read it
// (the relay above proved this: its role arrived AFTER the ARMED banner).
// Instead it answers a question that IS observable: "has THIS session
// delegated anything yet?" The process starts immediately either way (so a
// session that delegates within the gate's poll interval is never at risk of
// missing coverage), but withholds every stdout line — including the ARMED
// banner itself — until this session's own subagent transcript directory
// (keyed by CLAUDE_CODE_SESSION_ID, present in this process's own env) shows
// at least one transcript. A session that never delegates then never emits
// anything, for its whole lifetime, without ever risking the failure mode
// that matters most: it NEVER self-terminates while waiting, so a session
// that delegates an hour in is still covered — unlike a fixed-idle-timeout
// self-exit would be, since nothing rearms a monitor mid-session once it has
// exited (monitors only (re)arm at session start or plugin reload).

import { lstat, readdir } from 'node:fs/promises'
import { writeSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { defaultLivenessDir, sanitizeLivenessKey, readLivenessRecord, worktreeRecentlyActive } from './lib/liveness.mjs'
import { isServiceDegraded } from './lib/service-flag.mjs'
import { readMetaWithMtime } from './lib/host/transcript-meta.mjs'
import { hasRecordedStop, lastStopTimestamps, lastRealRecordTimestampMs, finishedPerMeta } from './lib/stop-correlation.mjs'
import { handleHelpFlag } from './lib/cli-help.mjs'
import { relaySkipLine } from './lib/session-role.mjs'
import { pluginName, resolvePluginDataDir } from './lib/plugin-data-dir.mjs'
import { transcriptLocality, isProvenForeign } from './lib/arc-watch-ownership.mjs'
import { judgeSilence } from './lib/arc-watch-silence.mjs'
import { announceSilence, recentSilences } from './lib/arc-watch-holds.mjs'
import { lastActedAt, lastHeardAt, noteOf, openCommands, silentSince } from './lib/arc-watch-notes.mjs'
import { readNewMain as readNewRecords } from './lib/host/delegate-wake-files.mjs'
import { skipJournalPath, recordSkippedWake } from './lib/watch-skip-journal.mjs'
import { announceable, classifyRelays, dueRelays, eventBudget, readAgents, readNewMain, readThrottle, routeDelegateWake, writeThrottle, writeResumed } from './lib/delegate-wake.mjs'
import { restartEvidence } from './lib/host/delegate-wake-restart.mjs'
import { acknowledgementCommand, claimDecision, claimOrphan, hasDecision, settleAged, unsettled } from './lib/host/delegate-wake-decisions.mjs'

const HELP = `wt-arc-watch — delegated-arc watcher: watches this project's subagent transcripts
(corroborated by the outbound-guard stop journal and any liveness declaration file) and
emits terminal states (STALE, GONE) and attributable unresolved completion relays
(WAKE only; nested-notice FORWARD candidates are in wt-delegate-wake-scan.mjs). Meant to be armed as a persistent Monitor.

Options:
  --project <dir>    project whose sessions to watch (default: cwd)
  --reports <dir>    optional REPORT_DIR to also watch for new file-reports
  --stale <minutes>  minutes with no transcript growth before a candidate is flagged (default 10)
  --poll <seconds>   poll interval (default 60, minimum 5)
  --wake-grace <s>  seconds before an unresolved completion is announced (default 90)
  --wake-repeat <s> minimum first retry interval (default 600)
  --boot-at <iso|unknown> override boot evidence for replay/testing (default: platform probe)
  --session-started-at <iso|unknown> override parent process start (default: parent process probe)
  Pre-restart completions are ORPHANED BY RESTART once, including across watcher restarts.
  WAKE and ORPHANED lines include a paste-ready scanner --ack command for the raw agent id.
  --help, -h         print this text and exit 0
`

const MAX_TIMER_MS = 0x7fffffff
const MAX_POLL_SECONDS = Math.floor(MAX_TIMER_MS / 1_000)
const MAX_STALE_MINUTES = Math.floor(MAX_TIMER_MS / 60_000)

// Set once per poll (see the main loop) from the shared service-degraded flag
// (see plugin/bin/wt-service-watch.mjs). While true, `write()` drops every
// line — but ONLY the emission: existing STALE/GONE tracking (transcripts,
// announced-* sets, reports) keeps updating, so lifting the flag does not
// dump stale backlog. Actionable WAKE throttle state intentionally
// does NOT advance during suppression: a still-unresolved relay must survive
// the blackout and be announced on recovery.
let suppressEmission = false

function write(line) {
  if (suppressEmission) return
  process.stdout.write(`${line}\n`)
}

process.stdout.on('error', () => {
  // ANY stdout error ends the watch. Staying alive on a broken channel is the
  // worst outcome available: the process looks healthy while every subsequent
  // event is written into the void. Exiting is observable; silent survival is not.
  process.exit(0)
})

// A filename reaches stdout, and one stdout line is one notification. A name
// containing a newline would forge a second, fabricated event; a long name would
// drown the line. Control characters are stripped, not escaped, and the result is
// bounded.
function safeName(name) {
  const flat = String(name).replace(/[\p{Cc}\p{Cf}]/gu, '?')
  return flat.length > 120 ? `${flat.slice(0, 117)}...` : flat
}

// Paths and error text are echoed back to the user, so scrub anything that
// looks like a credential and flatten newlines (one event must stay one line).
// Both patterns are written so no input can make them backtrack super-linearly
// (a 50 000-character line used to take seconds):
// - a run of [A-Za-z0-9_.-] is redacted when, after its leading [_.-], at least
//   16 characters remain and they hold a digit and a letter;
// - a keyword is redacted with what follows it: the next non-blank run, or a bare
//   `:`/`=` when only blanks follow it. A keyword followed only by blanks is kept.
function redact(text) {
  return String(text)
    .replace(/[A-Za-z0-9_.-]{16,}/g, (run) => {
      const core = run.replace(/^[_.-]+/, '')
      return core.length >= 16 && /\d/.test(core) && /[A-Za-z]/.test(core) ? '<redacted>' : run
    })
    .replace(/(bearer|token|authorization|api[-_ ]?key|secret)\s*(?:([:=])(\s*))?(\S*)/gi, (match, key, sep, blanks, value) => {
      if (value) return `${key} <redacted>`
      return sep ? `${key} <redacted>${blanks}` : match
    })
    .replace(/[\r\n]+/g, ' ')
}

// writeSync + exit: a callback-based exit is ASYNC, so execution would continue
// past the failure and emit further, contradictory lines. The write is guarded:
// on a closed stdout it would throw, and an uncaught throw here would replace a
// clear failure line with a stack trace.
function fail(detail, code) {
  try {
    writeSync(1, `ARC WATCH FAILED: ${detail}\n`)
  } catch {
    // Nothing can be reported; the exit code is the only remaining signal.
  }
  process.exit(code)
}

function readNumber(value) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}

handleHelpFlag(process.argv.slice(2), HELP, {
  valueFlags: ['--project', '--reports', '--stale', '--poll', '--wake-grace', '--wake-repeat', '--boot-at', '--session-started-at'],
  booleanFlags: [],
})
const relayLine = relaySkipLine('ARC WATCH')
if (relayLine) {
  process.stdout.write(`${relayLine}\n`)
  process.exit(0)
}

let staleMinutes = 10
let pollSeconds = 60
let projectDir = process.cwd()
let reportsDir = ''
let wakeGrace = 90
let wakeRepeat = 600
let bootOverride
let sessionOverride

for (let i = 2; i < process.argv.length; i += 2) {
  const option = process.argv[i]
  const raw = process.argv[i + 1]
  // An option name is never a value. Without this, `--project --poll` silently
  // sets the project to "--poll" and the watcher starts up watching nothing,
  // which is the failure this whole file exists to make impossible.
  const value = typeof raw === 'string' && raw.startsWith('--') ? undefined : raw
  // Argument text can carry a secret (a token pasted into a path). Diagnostics
  // echo it back to stdout, so it goes through the same scrubbing as everything else.
  const shown = value === undefined ? '(missing)' : redact(value)
  if (option === '--boot-at' || option === '--session-started-at') {
    if (!value) fail(`missing value for ${option}`, 2)
    if (option === '--boot-at') bootOverride = value
    else sessionOverride = value
  } else if (option === '--project') {
    if (!value) fail(`missing value for --project (got ${shown})`, 2)
    projectDir = value
  } else if (option === '--reports') {
    if (!value) fail(`missing value for --reports (got ${shown})`, 2)
    reportsDir = value
  } else if (option === '--stale') {
    const n = readNumber(value)
    if (n === null || n > MAX_STALE_MINUTES) fail(`invalid --stale (maximum ${MAX_STALE_MINUTES}min): ${shown}`, 2)
    staleMinutes = n
  } else if (option === '--poll') {
    const n = readNumber(value)
    if (n === null || n > MAX_POLL_SECONDS) fail(`invalid --poll (maximum ${MAX_POLL_SECONDS}s): ${shown}`, 2)
    pollSeconds = n
  } else if (option === '--wake-grace' || option === '--wake-repeat') {
    const n = readNumber(value)
    if (n === null || n > MAX_POLL_SECONDS) fail(`invalid ${option}: ${shown}`, 2)
    if (option === '--wake-grace') wakeGrace = n
    else wakeRepeat = n
  } else {
    fail(`unknown option: ${redact(option)}`, 2)
  }
}

// poll=0 would spin a tight loop re-reading directories continuously.
if (pollSeconds < 5) fail(`invalid --poll (minimum 5s): ${pollSeconds}`, 2)
let wakeRestart
try { wakeRestart = restartEvidence(bootOverride, sessionOverride) }
catch (error) { fail(error.message, 2) }

// The harness stores a project's sessions under a slug built from the project's
// absolute path with every character outside [A-Za-z0-9-] replaced by '-'.
function projectSlug(dir) {
  return path.resolve(dir).replace(/[^A-Za-z0-9-]/g, '-')
}

const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude')
const sessionsRoot = path.join(configDir, 'projects', projectSlug(projectDir))

// ⚠ DISCRIMINATOR — measured on 2026-08-02
// across 422+ real spawn records (three independent audits, including a disposable headless bench
// that produced an ACCIDENTAL genuine kill — an agent terminated mid-generation by a content-
// filter API error, zero stop/nudged records, contrasted against a control agent in the same mode
// that produced two clean stop records seconds apart): the dominant cause of a stale-but-alive
// transcript is either legitimate idle-between-turns (proven live: agent a1f5eb82662eb4d75,
// repeated stop/resume cycles, a STALE alert landing inside one of its idle gaps) or a NAME
// correlation miss (s-fence-125: the stop record's `name` carries the underlying subagent_type,
// not the explicit spawn name). Before emitting STALE, corroborate against the outbound-guard
// journal wt-outbound-guard-hook.mjs already writes on every SubagentStop — if a stop record
// AT OR AFTER this transcript's last write accounts for it (by name OR by agentType, see
// lib/stop-correlation.mjs), the silence is benign and nothing is emitted.
//
// ⚠⚠ WHY "AT OR AFTER", NOT MERELY "A STOP RECORD EXISTS SOMEWHERE IN THIS AGENT'S HISTORY". The
// same bench proved a single agent produces ONE stop record PER TURN BOUNDARY, not one per agent
// lifetime (838 stop events / 380 agents measured elsewhere, ~2.2 per agent). A discriminator that
// matched on "any past stop record for this name" would wrongly suppress an agent that stopped
// cleanly on an earlier turn and then died mid-turn on a LATER one — an old, already-resumed stop
// proves nothing about the CURRENT silence. lib/stop-correlation.mjs's hasRecordedStop() takes
// this transcript's own last-write time and only accepts a stop record timestamped at or after it
// (minus a small tolerance for write-then-hook-fires ordering).
//
// ⚠ FAILS TOWARD EMITTING, NEVER TOWARD SILENCE. A journal that cannot be read (missing,
// malformed, wrong permissions) must never be read as "accounted for" — that would suppress the
// exact death case this watcher exists to catch. Only a POSITIVE, TIME-RELEVANT match suppresses;
// every read failure, absent match, or stale-but-irrelevant old match falls through to the
// ordinary STALE line, unchanged.
const OUTBOUND_GUARD_DIR = process.env.WT_OUTBOUND_GUARD_DIR
  || resolvePluginDataDir({ fallback: path.join(homedir(), '.local', 'state', 'wt-outbound-guard'), pluginName: pluginName() }).dir
const LIVENESS_DIR = process.env.WT_LIVENESS_DIR || defaultLivenessDir(homedir())

function loadLastStopTimestamps(sessionName) {
  try {
    const raw = readFileSync(path.join(OUTBOUND_GUARD_DIR, `${sessionName}.jsonl`), 'utf8')
    const records = raw.split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l) } catch { return null } })
      .filter(Boolean)
    return lastStopTimestamps(records)
  } catch {
    return null // unreadable/missing journal — cannot corroborate, caller falls through to STALE
  }
}

function transcriptMetaPath(sessionName, transcriptFile) {
  return path.join(sessionsRoot, sessionName, 'subagents', transcriptFile.replace(/\.jsonl$/, '.meta.json'))
}

function readTranscriptMeta(sessionName, transcriptFile) {
  try {
    return JSON.parse(readFileSync(transcriptMetaPath(sessionName, transcriptFile), 'utf8'))
  } catch {
    return null
  }
}

async function readLivenessForTranscript(name) {
  const slash = name.indexOf('/')
  if (slash < 0) return null
  const sessionName = name.slice(0, slash)
  const transcriptFile = name.slice(slash + 1)
  // TRANSCRIPT_RAW_ID_RE is defined further down this file (used by isAccountedForByStop) but is
  // already assigned by the time this function is ever CALLED — module top-level evaluation
  // completes before the main polling loop runs. Referencing it here, ahead of its textual
  // definition, is safe; it is not hoisted-but-undefined the way a `var` would be.
  const rawId = TRANSCRIPT_RAW_ID_RE.exec(transcriptFile)?.[1] ?? null
  const rawIdKey = rawId ? sanitizeLivenessKey(rawId) : null
  if (rawIdKey) {
    const record = await readLivenessRecord(LIVENESS_DIR, rawIdKey)
    // The filename alone is not treated as sufficient proof of correlation: also require the
    // record's OWN declared identity to agree with the candidate it was looked up under. This
    // guards against a stale/orphaned file left under a raw id it no longer describes (raw ids
    // are effectively unique per spawn, so a real collision is unlikely, but a leftover file from
    // a prior, unrelated run at the same path is not) — a record that fails this check is treated
    // exactly like "no record found" and falls through to the name-based lookup, then to ordinary
    // STALE. Losing a valid correlation this way only ever costs coverage, never causes a false
    // silence, so it is the safe direction to err in.
    if (record && record.agentIdSource === 'brief' && record.agentId === rawId) return record
  }
  const meta = readTranscriptMeta(sessionName, transcriptFile)
  const key = meta?.name ? sanitizeLivenessKey(meta.name) : null
  if (!key) return null
  const record = await readLivenessRecord(LIVENESS_DIR, key)
  // Same identity guard as the raw-id branch above, mirrored for the name-tier candidate.
  if (record && record.agentIdSource === 'name' && record.agentId === meta.name) return record
  return null
}

// ⚠⚠⚠ WHY THIS READS THE TRANSCRIPT'S OWN CONTENT, NOT THE FILE'S mtime — the THIRD correction on
// this discriminator, from an independent measurement done AFTER the timestamp-aware fix already
// shipped with mtime as its anchor. Measured on 2026-08-02, the SAME 325 (stop, transcript) pairs,
// two instruments:
//   anchored on file MTIME    : 217/325 negative (stop "before" mtime), worst -46.4s
//   anchored on the transcript's OWN last-record `timestamp` field : 45-46/325 negative, worst
//     -46.3s (this pilot's own re-run: 46/325, worst -106.9s — the journal kept growing between
//     the two measurements; both runs agree on the shape that matters, see below)
// mtime overstated the negative population by ~4.8x: a FILESYSTEM property was being used to
// answer a question about when the agent last recorded a turn — the same error class as every
// other wrong-instrument case catalogued in this fix's history. Using mtime as the anchor with a
// small backward tolerance would have WRONGLY rejected the ~170 benign cases where mtime merely
// lags the true last-turn time, flooding the channel with exactly the false STALE alerts this fix
// exists to remove. The transcript's own last-record timestamp is the right anchor; mtime is kept
// ONLY as the fallback when the transcript is unreadable (fails toward the ORIGINAL, weaker
// behavior — still safe, since the original behavior was "always alert").
//
// ⚠⚠⚠⚠⚠ CORRECTION 5 (measured 2026-08-02) — "the transcript's own last-record
// timestamp" is no longer a plain max over every line. See lib/stop-correlation.mjs's own
// CORRECTION 5 note for the full evidence: a paired watchdog agent writes independent
// `type:"observer-ref"` heartbeat records into the same transcript file, and taking the max over
// those too was inflating the anchor by up to 46s on cleanly-finished agents (51/105 real agents
// in one session, zero exceptions). lastRealRecordTimestampMs() excludes them; the SHAPE CHECK
// below (the near-zero cluster, no cluster between -0.4s and -6s) is what it was ALWAYS measuring
// once that pollution is removed — the BACKWARD_TOLERANCE_MS constant did not need to change.
function lastRecordTimestampMs(sessionName, transcriptFile) {
  return transcriptEnd(sessionName, transcriptFile)?.lastRecordMs ?? null
}

// A silence kept back is judged again at every poll, so what the end of a transcript says is computed
// once per version of the file. The version is read before the content: a write in between makes the
// next call read again. A transcript that cannot be read is not remembered: null.
const transcriptEnds = new Map()
const howItEnded = (record) => ({ cleanly: record !== null && isCleanEndTurn(record), confirmable: isConfirmableFinalRecord(record) })
function transcriptEnd(sessionName, transcriptFile) {
  const file = path.join(sessionsRoot, sessionName, 'subagents', transcriptFile)
  try {
    const { mtimeMs, size } = statSync(file)
    const known = transcriptEnds.get(file)
    if (known?.mtimeMs === mtimeMs && known.size === size) return known
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
    const records = lines.map((line) => {
      try { return JSON.parse(line) } catch { return null }
    })
    const end = { mtimeMs, size, lastRecordMs: lastRealRecordTimestampMs(records), ...howItEnded(lastConversationalRecord(lines)) }
    transcriptEnds.set(file, end)
    return end
  } catch {
    return null
  }
}

// Real normally-finished subagent transcripts end their LAST CONVERSATIONAL record (type `user` or
// `assistant`) with an assistant `end_turn`. A frozen agent instead ends mid-turn (commonly
// `tool_use`), and killed/waiting agents end on a user/tool turn. The harness appends out-of-band
// records after a finished turn — SubagentStop hook `attachment` records (hook_success,
// hook_cancelled, hook_system_message, prompt_snapshot), `observer-ref` heartbeats, `api-request*`
// bookkeeping and `system` records — so every record that is not conversational is skipped rather
// than enumerated: a list would reopen this false STALE with each new harness record type.
// Any unreadable or malformed candidate fails toward the existing STALE alert.
const CONVERSATIONAL_RECORD_TYPES = new Set(['user', 'assistant'])

// A line that parses but is not a typed record ({}, null, an array) is malformed: null, fail loud.
function parseTypedRecord(line) {
  let record
  try { record = JSON.parse(line) } catch { return null }
  if (!record || typeof record !== 'object' || Array.isArray(record) || typeof record.type !== 'string') return null
  return record
}

// The last conversational record, or null when a malformed line is met first or none exists.
function lastConversationalRecord(lines) {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const record = parseTypedRecord(lines[i])
    if (!record) return null
    if (CONVERSATIONAL_RECORD_TYPES.has(record.type)) return record
  }
  return null
}

function isCleanEndTurn(record) {
  return record?.type === 'assistant'
    && record?.message?.role === 'assistant'
    && record?.message?.stop_reason === 'end_turn'
}

// The meta flag may confirm only a last conversational record that is an assistant turn with no
// `tool_use` block: a trailing user turn or a pending tool call is a stuck agent, not a finished one.
function isConfirmableFinalRecord(record) {
  if (record?.type !== 'assistant') return false
  const content = record.message?.content
  return !(Array.isArray(content) && content.some((block) => block?.type === 'tool_use'))
}

// The harness's own `finished: true` meta flag, accepted only when written after the transcript's
// last real record (a resumed agent's old flag is older) and the transcript does not end on a user
// turn or a tool call. No flag: return before reading the transcript. Any failure reads as not finished.
function metaSaysFinished(name) {
  const parts = splitTranscriptName(name)
  if (!parts) return false
  const { sessionName, transcriptFile } = parts
  try {
    const read = readMetaWithMtime(transcriptMetaPath(sessionName, transcriptFile))
    if (read?.meta?.finished !== true) return false
    const anchorMs = lastRecordTimestampMs(sessionName, transcriptFile)
    if (!finishedPerMeta(read.meta, read.mtimeMs, anchorMs)) return false
    return transcriptEnd(sessionName, transcriptFile)?.confirmable === true
  } catch {
    return false
  }
}

// `${sessionId}/${transcriptFile}` → its two parts, or null when the key carries no session.
function splitTranscriptName(name) {
  const slash = name.indexOf('/')
  if (slash < 0) return null
  return { sessionName: name.slice(0, slash), transcriptFile: name.slice(slash + 1) }
}

function transcriptEndedCleanly(name) {
  const parts = splitTranscriptName(name)
  return parts !== null && transcriptEnd(parts.sessionName, parts.transcriptFile)?.cleanly === true
}

// Transcript filenames are `agent-<rawId>.jsonl` — the SAME raw id the outbound-guard journal
// records as `stop.agentId` (verified byte-identical against a real record; see the CORRECTION 4
// note in lib/stop-correlation.mjs). Extracted here, once, so isAccountedForByStop can offer it
// as the first, least-ambiguous correlation candidate.
const TRANSCRIPT_RAW_ID_RE = /^agent-(.+)\.jsonl$/

// `name` here is the `${sessionId}/${transcriptFile}` key used throughout this watcher's maps.
// `modifiedAt` (file mtime) is the FALLBACK anchor only — the transcript's own last-record
// timestamp is preferred (see the note above on why mtime is the wrong instrument for this).
const isAccountedForByStop = (name, modifiedAt) => hasStop(name, modifiedAt, (parts) => readTranscriptMeta(parts.sessionName, parts.transcriptFile))
// By raw id alone. A silence kept back is asked about at every poll: agents of one type share the type as
// a key, so sooner or later the stop of another one would settle it.
const hasOwnStop = (name, modifiedAt) => hasStop(name, modifiedAt, () => null)

function hasStop(name, modifiedAt, metaFor) {
  const parts = splitTranscriptName(name)
  if (!parts) return false
  const { sessionName, transcriptFile } = parts
  const stops = loadLastStopTimestamps(sessionName)
  if (!stops) return false // journal unreadable — never suppress on an unreadable source
  const anchorMs = lastRecordTimestampMs(sessionName, transcriptFile) ?? modifiedAt
  const rawId = TRANSCRIPT_RAW_ID_RE.exec(transcriptFile)?.[1]
  return hasRecordedStop(stops, metaFor(parts), anchorMs, rawId)
}

// ⚠ EXPENSIVE — call this ONLY when the transcript baseline is replaced, never once per poll.
// It parses one `.meta.json` per tracked transcript; measured on the real project, 1606 parses
// take ~710 ms, which would block the watcher's event loop every 60s to recompute an identical
// answer. The two call sites below are the only ones, and both sit where the baseline changes.
function ownTranscriptIds(transcriptsMap) {
  const ids = { brief: new Set(), name: new Set(), nameComplete: true }
  for (const transcriptName of transcriptsMap.keys()) {
    const slash = transcriptName.indexOf('/')
    if (slash < 0) { ids.nameComplete = false; continue }
    const sessionName = transcriptName.slice(0, slash)
    const transcriptFile = transcriptName.slice(slash + 1)
    const rawId = TRANSCRIPT_RAW_ID_RE.exec(transcriptFile)?.[1]
    if (rawId) ids.brief.add(rawId)
    const meta = readTranscriptMeta(sessionName, transcriptFile)
    if (typeof meta?.name === 'string' && meta.name.trim()) ids.name.add(meta.name)
    else ids.nameComplete = false
  }
  return ids
}

function projectScopeLabel(record, transcriptIds) {
  // Proven foreign waits are journaled on complete scans; uncertainty still wakes with a label.
  const locality = transcriptLocality(record, transcriptIds)
  if (locality === 'unknown') return ' (project unknown)'
  return locality === 'local' ? '' : ' (foreign to this project)'
}

// The gate this file's header describes: has THIS session (identified by the
// env var the harness sets on every process it spawns, monitors included)
// delegated at least once? `currentSessionId` empty means the check cannot be
// made — fail toward coverage (arm immediately) rather than toward silence.
const currentSessionId = process.env.CLAUDE_CODE_SESSION_ID || ''
const skipPath = skipJournalPath({ env: process.env, sessionId: currentSessionId, watcher: 'arc' })
function skipWake(reason, line, extra) {
  return recordSkippedWake({ watcher: 'arc', reason, line, path: skipPath, extra })
}

// Silences kept back, by transcript name: see lib/arc-watch-holds.mjs.
const heldSilences = new Map()

function metaOf(name) {
  const parts = splitTranscriptName(name)
  return parts && readTranscriptMeta(parts.sessionName, parts.transcriptFile)
}

// Read forward from where the last poll stopped, because an agent at work is read at every poll. Null
// when a line is malformed or unfinished, or the file cannot be read: a partial view proves nothing.
const noteCursors = new Map()
function notesOf(name) {
  const parts = splitTranscriptName(name)
  if (!parts) return null
  if (!noteCursors.has(name)) noteCursors.set(name, { offset: 0, tailBytes: Buffer.alloc(0), records: [] })
  const cursor = noteCursors.get(name)
  try {
    const notes = readNewRecords(path.join(sessionsRoot, parts.sessionName, 'subagents', parts.transcriptFile), cursor, noteOf)
    return cursor.tailBytes.length > 0 ? null : notes
  } catch {
    return null
  }
}

async function declarationOf(name) {
  const liveness = await readLivenessForTranscript(name)
  if (!liveness) return null
  return liveness.complete === true ? 'complete' : 'open'
}

// Whose silence it is: see lib/arc-watch-silence.mjs.
const silencePorts = { sessionStartedAt: wakeRestart.sessionStartedAt, staleMs: staleMinutes * 60_000,
  isOwnSession: (name) => currentSessionId !== '' && splitTranscriptName(name)?.sessionName === currentSessionId,
  siblingOf: (name, agentId) => `${splitTranscriptName(name)?.sessionName}/agent-${agentId}.jsonl`,
  readMeta: metaOf, readNotes: notesOf, declaration: declarationOf }

function forgetTranscript(name) {
  noteCursors.delete(name)
  announcedAfter.delete(name)
  const parts = splitTranscriptName(name)
  if (parts) transcriptEnds.delete(path.join(sessionsRoot, parts.sessionName, 'subagents', parts.transcriptFile))
}

const isLaneWorking = async (liveness, now) => liveness?.waitingOn === 'lane' && Boolean(liveness.worktree)
  && (await worktreeRecentlyActive(liveness.worktree, now - staleMs)) === true

const looksFinished = (name) => transcriptEndedCleanly(name) || metaSaysFinished(name)

// The agent's own "not complete" outranks a clean end_turn: an agent that ended its turn waiting on a
// background task that never wakes it ends cleanly too.
const silenceLine = (name, midMission) => midMission
  ? `IDLE-MID-MISSION: ${safeName(name)} — declared not complete, no write for ${staleMinutes}+ min`
  : `STALE: ${safeName(name)} — no write for ${staleMinutes}+ min`
const goneLine = (name) => `GONE: ${safeName(name)} — the transcript no longer exists`

// The date of the file only when its transcript does not say: bookkeeping writes move it.
const sinceOf = (name, modifiedAt, now) => silentSince(notesOf(name) ?? [], now) ?? modifiedAt

// A malformed line makes the notes unusable for ever; the last dated record still tells two silences apart.
function heardAt(name) {
  const notes = notesOf(name)
  if (notes) return lastHeardAt(notes)
  const { sessionName, transcriptFile } = splitTranscriptName(name)
  return lastRecordTimestampMs(sessionName, transcriptFile) ?? -Infinity
}

// False only when the entry is known to be missing: any other failure leaves it possibly there.
async function isPresent(file) {
  try {
    await lstat(file)
    return true
  } catch (error) {
    return error?.code !== 'ENOENT'
  }
}

// True when the agent wrote a declaration that cannot be read now: that is not the absence of one.
async function isDeclarationUnreadable(name) {
  const rawId = TRANSCRIPT_RAW_ID_RE.exec(splitTranscriptName(name)?.transcriptFile ?? '')?.[1]
  for (const id of [rawId, metaOf(name)?.name].filter(Boolean)) {
    const key = sanitizeLivenessKey(id)
    if (key && await isPresent(path.join(LIVENESS_DIR, `${key}.json`)) && !(await readLivenessRecord(LIVENESS_DIR, key))) return true
  }
  return false
}

// A silence seen for the first time, or null when it is already explained.
async function newSilence(name, modifiedAt, now) {
  // Corroborate against SubagentStop before alerting; it fails toward emitting.
  if (isAccountedForByStop(name, modifiedAt)) return null
  const liveness = await readLivenessForTranscript(name)
  // Declared complete: silence, same as an accounted-for stop.
  if (liveness?.complete === true) return null
  // Legitimate executor-lane wait, worktree shows real activity: silence.
  if (await isLaneWorking(liveness, now)) return null
  // A terminal end_turn, or the harness's own finished meta flag, with no declaration is a clean
  // finish; anything else stays loud.
  if (!liveness && looksFinished(name)) return null
  const midMission = Boolean(liveness)
  return { line: silenceLine(name, midMission), midMission, pending: false, since: sinceOf(name, modifiedAt, now) }
}

// Whether a silence taken back at a restart still has a command of its own open in this session.
const hasRestartedCommand = (name, hold, now) => hold.reason === 'restart'
  && openCommands(notesOf(name) ?? [], wakeRestart.sessionStartedAt, now).length > 0

// A silence already kept back. Null once the agent is known to have finished: it says so itself, or, when
// it never declared a mission, its own stop record or its transcript does. A liveness record that cannot be
// read counts as an open mission, and the stop record of an agent with an open mission is no news.
async function heldSilence(name, hold, modifiedAt, now) {
  const liveness = await readLivenessForTranscript(name)
  if (liveness?.complete === true) return null
  const midMission = hold.midMission || Boolean(liveness) || hasRestartedCommand(name, hold, now) || await isDeclarationUnreadable(name)
  if (!midMission && (hasOwnStop(name, modifiedAt) || looksFinished(name))) return null
  const justHeard = now - heardAt(name) < staleMs
  return { line: silenceLine(name, midMission), midMission, since: hold.since,
    pending: justHeard || await isLaneWorking(liveness, now) }
}

// The last thing an agent did or received when its silence was announced. The host writes bookkeeping
// records into silent transcripts: a newer file date alone does not make a second silence.
const announcedAfter = new Map()

async function sayOrKeep(name, silence, context, emit) {
  const ports = { judge: (silent, given) => judgeSilence(silencePorts, silent, given), holds: heldSilences, journal: skipWake, emit }
  if (await announceSilence(ports, name, silence, context)) announcedAfter.set(name, context.heard)
}

// Judges a transcript that has just fallen silent. Its line is dropped during a service outage, like every
// other line of this watch; only a silence that is kept back outlives the outage.
async function reportSilence(name, modifiedAt, budget, context) {
  // Read before judging: what the agent does meanwhile belongs to its next silence.
  const heard = heardAt(name)
  if (Number.isFinite(heard) && announcedAfter.get(name) === heard) return
  const silence = await newSilence(name, modifiedAt, context.now)
  if (!silence || (metaOf(name)?.isObserver === true && skipWake('observer-transcript', silence.line))) return
  await sayOrKeep(name, silence, { ...context, heard }, (line) => suppressEmission || budget.emit(line))
}

// Judges again a silence kept back, whatever the date of its file.
async function reviewHeldSilence(name, deliver, context, scanComplete) {
  const hold = heldSilences.get(name)
  if (!context.transcripts.has(name)) {
    if (!scanComplete || !deliver(goneLine(name))) return
    announcedGone.add(name)
    heldSilences.delete(name)
    return
  }
  const heard = heardAt(name)
  if (lastActedAt(notesOf(name) ?? [], context.now) > hold.since) {
    // It worked again: its next silence is a new one.
    heldSilences.delete(name)
    announcedStale.delete(name)
    return
  }
  // Taken back at a start or not, this silence is not judged a second time by the ordinary gate.
  announcedStale.add(name)
  const silence = await heldSilence(name, hold, context.transcripts.get(name), context.now)
  if (!silence) heldSilences.delete(name)
  else await sayOrKeep(name, silence, { ...context, heard }, deliver)
}

const GATE_POLL_MS = Math.min(pollSeconds * 1000, 30_000)

async function ownSessionHasDelegated() {
  if (!currentSessionId) return true
  try {
    const entries = await readdir(path.join(sessionsRoot, currentSessionId, 'subagents'), { withFileTypes: true })
    return entries.some((entry) => entry.isFile() && /^agent-.+\.jsonl$/.test(entry.name))
  } catch (error) {
    // No subagents dir yet is the normal "hasn't delegated" case. Any other
    // error (permissions, a transient mount blip) must not block arming
    // behind a check that cannot be answered — fail toward coverage.
    return error?.code !== 'ENOENT'
  }
}

while (!(await ownSessionHasDelegated())) {
  await wait(GATE_POLL_MS)
}

// Transcripts live at <sessionsRoot>/<sessionId>/subagents/agent-*.jsonl. The
// session ids are not known in advance, so each pass re-enumerates them: a
// session started AFTER this watcher was armed must be covered too.
// `complete` is the honest half of the result. An INCOMPLETE scan must never be
// read as "everything vanished": a config sync or a mount blip that removes the
// sessions root for one pass would otherwise announce GONE for every transcript
// at once — hundreds of lines, monitor auto-stopped, silence. An absent root is
// only genuine emptiness the FIRST time; once observed, its disappearance is
// uncertainty, not news.
let rootEverObserved = false

async function transcripts() {
  const found = new Map()
  let sessions
  try {
    sessions = await readdir(sessionsRoot, { withFileTypes: true })
    rootEverObserved = true
  } catch (error) {
    if (error?.code === 'ENOENT') return { found, complete: !rootEverObserved }
    throw error
  }
  let complete = true
  for (const session of sessions) {
    if (!session.isDirectory()) continue
    const dir = path.join(sessionsRoot, session.name, 'subagents')
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      // A session without a subagents dir is normal; anything else means this
      // session's transcripts could not be enumerated, so the scan is partial.
      if (error?.code === 'ENOENT') continue
      complete = false
      continue
    }
    for (const entry of entries) {
      if (!/^agent-.+\.jsonl$/.test(entry.name)) continue
      try {
        // lstat, not stat: a symlink is not followed. Following one would let a
        // link point the watcher at arbitrary files outside the watched tree.
        const info = await lstat(path.join(dir, entry.name))
        if (info.isFile()) found.set(`${session.name}/${entry.name}`, info.mtimeMs)
      } catch (error) {
        // Removed between readdir and lstat: absent for this pass, not a failure.
        if (error?.code !== 'ENOENT') complete = false
      }
    }
  }
  return { found, complete }
}

async function reportFiles() {
  const found = new Set()
  if (!reportsDir) return found
  const entries = await readdir(reportsDir, { withFileTypes: true })
  for (const entry of entries) {
    try {
      if ((await lstat(path.join(reportsDir, entry.name))).isFile()) found.add(entry.name)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  return found
}

let previousTranscripts
let previousComplete = true
let previousTranscriptIds
let startIncomplete = false
try {
  const initial = await transcripts()
  previousTranscripts = initial.found
  previousTranscriptIds = ownTranscriptIds(previousTranscripts)
  previousComplete = initial.complete
  startIncomplete = !initial.complete
} catch (error) {
  fail(`sessions directory unreadable: ${redact(sessionsRoot)} (${redact(error?.message ?? error)})`, 1)
}

let previousReports = new Set()
if (reportsDir) {
  try {
    previousReports = await reportFiles()
  } catch (error) {
    fail(`reports directory unreadable: ${redact(reportsDir)} (${redact(error?.message ?? error)})`, 1)
  }
}

const announcedStale = new Set()
const announcedGone = new Set()
const announcedFuture = new Set()
const announcedWaitingOnSpawner = new Map()
const skippedWaitingOnSpawner = new Map()
const announcedUncorrelatable = new Map()
const announcedIdle = new Set()
// Reports present at arming are already known to the user; only NEW ones matter.
const announcedReports = new Set(previousReports)
const degraded = new Set()
const staleMs = staleMinutes * 60_000

// No single poll may emit more than this. A monitor that floods its channel is
// auto-stopped by the host, and a stopped monitor is silent — the exact failure
// this watcher exists to prevent. Past the cap, the remainder is COUNTED and
// announced as one line, so the events are never silently dropped.
const MAX_EVENTS_PER_POLL = 20

function makeBudget() {
  return eventBudget(write, MAX_EVENTS_PER_POLL)
}

// TeammateIdle qualifies a named teammate that may never cross a SubagentStop
// boundary. Its writer appends this typed observation to the same session registry
// the watcher already relies on. File order is chronological when timestamps tie.
function sweepIdleRegistry(budget) {
  if (!currentSessionId) return
  let records
  try {
    records = readFileSync(path.join(OUTBOUND_GUARD_DIR, `${currentSessionId}.jsonl`), 'utf8')
      .split('\n').filter(Boolean)
      .map((line) => { try { return JSON.parse(line) } catch { return null } })
      .filter(Boolean)
  } catch {
    return
  }
  const lastStopIndex = new Map()
  records.forEach((record, index) => {
    if (record.t === 'stop' && typeof record.name === 'string') lastStopIndex.set(record.name, index)
  })
  records.forEach((record, index) => {
    if (record.t !== 'idle' || record.qualified !== true || typeof record.name !== 'string'
      || !Number.isFinite(record.idleMin) || record.idleMin < 0
      || typeof record.reason !== 'string' || typeof record.at !== 'string') return
    // A stop appended later in this log closed this teammate's idle arc before this
    // watcher saw it, so emitting an already-resolved observation would be noise.
    if (lastStopIndex.get(record.name) > index || announcedIdle.has(record.at)) return
    budget.emit(`IDLE ${safeName(record.name)} ${record.idleMin}m — ${safeName(record.reason)}`)
    announcedIdle.add(record.at)
  })
}

function handleWaitingOnSpawner(budget, transcriptIds, scanComplete, key, record) {
  const marker = record.updatedAt || 'unknown'
  const line = `WAITING-ON-SPAWNER: ${safeName(record.agentId)} — ${safeName(record.scope)}${projectScopeLabel(record, transcriptIds)}`
  if (isProvenForeign(record, transcriptIds, scanComplete)) {
    if (skippedWaitingOnSpawner.get(key) === marker) return
    if (skipWake('foreign-complete-scan', line)) {
      skippedWaitingOnSpawner.set(key, marker)
      return
    }
  }
  if (announcedWaitingOnSpawner.get(key) === marker) return
  // Remembered only once printed: the lines a restart repeats can use up the limit of this poll.
  if (!suppressEmission && budget.emit(line)) announcedWaitingOnSpawner.set(key, marker)
}

function forgetKeysNotIn(map, keep) {
  for (const key of map.keys()) {
    if (!keep.has(key)) map.delete(key)
  }
}

async function sweepWaitingOnSpawner(budget, transcriptIds, scanComplete) {
  let entries
  try {
    entries = await readdir(LIVENESS_DIR, { withFileTypes: true })
  } catch {
    return
  }
  const stillWaiting = new Set()
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const key = entry.name.slice(0, -'.json'.length)
    const record = await readLivenessRecord(LIVENESS_DIR, key)
    if (!record || record.complete === true || record.waitingOn !== 'spawner') continue
    stillWaiting.add(key)
    handleWaitingOnSpawner(budget, transcriptIds, scanComplete, key, record)
  }
  forgetKeysNotIn(announcedWaitingOnSpawner, stillWaiting)
  forgetKeysNotIn(skippedWaitingOnSpawner, stillWaiting)
}

async function sweepUncorrelatable(budget, transcriptIds) {
  let entries
  try {
    entries = await readdir(LIVENESS_DIR, { withFileTypes: true })
  } catch {
    return
  }
  const stillUncorrelatable = new Set()
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const key = entry.name.slice(0, -'.json'.length)
    const record = await readLivenessRecord(LIVENESS_DIR, key)
    if (!record || record.complete === true || record.agentIdSource !== 'none') continue
    stillUncorrelatable.add(key)
    const marker = record.updatedAt || 'unknown'
    if (announcedUncorrelatable.get(key) !== marker) {
      budget.emit(`UNCORRELATABLE: ${safeName(record.scope)} — liveness file declares no correlation key, cannot be matched to a transcript${projectScopeLabel(record, transcriptIds)}`)
      announcedUncorrelatable.set(key, marker)
    }
  }
  for (const key of announcedUncorrelatable.keys()) {
    if (!stillUncorrelatable.has(key)) announcedUncorrelatable.delete(key)
  }
}

// Transcripts ALREADY stale when the watcher is armed are not tracked as events:
// they are almost always finished agents from past sessions, and announcing them
// individually floods the channel (472 such directories on the machine this was
// written for). They are NOT hidden either — the count is stated once, so a reader
// who expected zero can go look. This is the middle of two failure modes that were
// both observed: seeding with EVERY present transcript makes STALE unreachable for
// the agents already working at arming (the normal case, watcher silent forever);
// seeding with NOTHING floods at arming and the monitor is stopped. A transcript
// alive at arming that later goes quiet still fires, which is the case that matters.
// The same set also suppresses GONE for those transcripts, and that is not an
// optimisation — it is the same principle applied to the other event. This watcher
// covers EVERY session of the project (thousands of transcripts on a long-lived
// one), so ordinary retention cleanup of old sessions deletes transcripts by the
// directory-full. Reporting those as GONE is technically true and practically
// misleading: it looks like agents dying, and it buries the one death that matters.
// A transcript that was alive at arming and then vanishes is still reported.
//
// This session's own recent silences are the exception: an earlier watch may have kept one back and
// never announced it. They are kept back again and judged from the first poll on, so the line of an
// agent that did not finish can appear once more after a restart. Recovery is bounded by readable
// evidence and the recent-silence window; an absent declaration with no open command can still be lost.
function takeBackSilences(transcriptDates, now) {
  const silent = transcriptDates.filter(([name]) => silencePorts.isOwnSession(name) && metaOf(name)?.isObserver !== true)
    // A bookkeeping write makes the file of a silent agent look fresh: then its own acts decide.
    .map(([name, modifiedAt]) => [name, now - modifiedAt >= staleMs ? modifiedAt : sinceOf(name, modifiedAt, now)])
    .filter(([, date]) => now - date >= staleMs)
  for (const [name, date] of recentSilences(silent)) {
    heldSilences.set(name, { since: sinceOf(name, date, now), midMission: false, reason: 'restart' })
  }
}

const preexistingSilent = new Set()
const armedAt = Date.now()
{
  const silent = [...previousTranscripts].filter(([, modifiedAt]) => modifiedAt <= armedAt && armedAt - modifiedAt >= staleMs)
  takeBackSilences([...previousTranscripts], armedAt)
  for (const [name] of silent) {
    announcedStale.add(name)
    preexistingSilent.add(name)
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Checked before the very first line too — a service outage already live at
// arming time must suppress the ARMED banner exactly like every later line.
suppressEmission = Boolean(await isServiceDegraded())

const wakeCursor = { offset: 0, tailBytes: Buffer.alloc(0), records: [] }
const wakeAgentCache = new Map()
const wakeDegraded = new Set()
const wakePendingProblems = new Set()
const wakeDataDir = process.env.WT_DELEGATE_WAKE_DIR || path.join(OUTBOUND_GUARD_DIR, 'delegate-wake')
const wakeStateFile = path.join(wakeDataDir, `${currentSessionId || 'unknown'}.json`)
const wakeDecisions = path.join(wakeDataDir, `${currentSessionId || 'unknown'}.decisions`)
function wakeProblem(reason, budget) {
  if (reason && !wakeDegraded.has(reason)) wakePendingProblems.add(reason)
  if (suppressEmission) return
  for (const pending of wakePendingProblems) {
    if (!emitWakeProblem(pending, budget)) return
    wakeDegraded.add(pending)
    wakePendingProblems.delete(pending)
  }
}

function emitWakeProblem(pending, budget) {
  try {
    const terminal = pending.startsWith('boot time unknown')
    if (terminal && hasDecision(wakeDecisions, 'degraded:boot')) return true
    return budget.emit(`ARC WATCH DEGRADED: ${safeName(pending)}`,
      () => !terminal || claimDecision(wakeDecisions, 'degraded:boot'))
  } catch {
    return budget.emit('ARC WATCH DEGRADED: terminal decisions unavailable; once-only diagnostics cannot be persisted')
  }
}

function sweepDelegateWake(budget) {
  if (!currentSessionId) { wakeProblem('session id unknown; completion attribution unavailable', budget); return }
  const sessionDir = path.join(sessionsRoot, currentSessionId)
  let candidates
  let attributionProblems = []
  try {
    const main = readNewMain(path.join(sessionsRoot, `${currentSessionId}.jsonl`), wakeCursor)
    const { agents, meta } = readAgents(sessionDir, wakeAgentCache)
    const registry = path.join(OUTBOUND_GUARD_DIR, `${currentSessionId}.jsonl`)
    try { writeResumed(registry, path.join(sessionDir, 'subagents')) }
    catch { attributionProblems.push('registry resume transition unavailable') }
    const result = classifyRelays({ sessionId: currentSessionId, main, agents, meta, restart: wakeRestart,
      ackCommand: (target) => acknowledgementCommand(path.join(sessionsRoot, `${currentSessionId}.jsonl`), target),
      now: Date.now(), grace: wakeGrace * 1000 })
    candidates = announceable(result.lines)
    attributionProblems = [...attributionProblems, ...result.degraded]
  } catch (error) { wakeProblem(`completion attribution unavailable (${error.code ?? 'invalid transcript or meta'})`, budget); return }
  publishDelegateWake(candidates, attributionProblems, budget)
}

function publishDelegateWake(candidates, attributionProblems, budget) {
  const { state, degraded: stateError } = readThrottle(wakeStateFile)
  const now = Date.now()
  let due
  try {
    const open = settleAged(unsettled(candidates, wakeDecisions), wakeDecisions,
      () => wakeProblem('terminal decisions unwritable', budget))
    due = dueRelays(open, state, now, MAX_EVENTS_PER_POLL, wakeRepeat * 1000)
  } catch { wakeProblem('terminal decisions unreadable', budget); return }
  // The shared budget serves eligible WAKEs in F4 order before any diagnostics.
  // Unprinted problems survive even if the next poll no longer observes their cause.
  for (const item of due) emitDelegateWake(item, state, now, budget)
  for (const problem of attributionProblems) wakeProblem(problem, budget)
  wakeProblem(stateError, budget)
  if (!suppressEmission && due.length && writeThrottle(wakeStateFile, state)) wakeProblem('throttle state unwritable', budget)
}

function emitDelegateWake(item, state, now, budget) {
  if (suppressEmission) return
  const line = routeDelegateWake(item, { sessionId: currentSessionId })
  if (!line || !budget.emit(line, () => claimWakeDecision(item, budget))) return
  const prior = state[item.key]
  state[item.key] = { lastEmittedAt: now, count: (prior?.count ?? 0) + 1 }
}

function claimWakeDecision(item, budget) {
  try { return claimOrphan(item, wakeDecisions) }
  catch { wakeProblem('terminal decisions unwritable', budget); return false }
}

write(`ARC WATCH ARMED: stale=${staleMinutes}min poll=${pollSeconds}s tracking=${previousTranscripts.size} transcript(s)`)
if (announcedStale.size > 0) {
  write(`ARC WATCH BASELINE: ${announcedStale.size} transcript(s) were already silent at arming; ${heldSilences.size} recent one(s) of this session are judged again, the others are not tracked`)
}
if (!previousComplete) {
  write('ARC WATCH DEGRADED: the initial scan was incomplete — disappearance reporting starts from a partial baseline')
}

while (true) {
  // Re-checked every poll: a service outage can start or end between polls,
  // and the flag itself expires — a stale read would either blind this
  // watcher past the outage or resume it too early. Only emission is gated
  // (see `write()` above); the scan below still runs unconditionally.
  suppressEmission = Boolean(await isServiceDegraded())

  let currentTranscripts
  let currentComplete = true
  let currentReports
  const failures = []

  try {
    const scan = await transcripts()
    currentTranscripts = scan.found
    currentComplete = scan.complete
  } catch (error) {
    failures.push([sessionsRoot, error])
  }

  if (reportsDir) {
    try {
      currentReports = await reportFiles()
    } catch (error) {
      failures.push([reportsDir, error])
    }
  }

  const budget = makeBudget()
  sweepDelegateWake(budget)

  // One notice per directory, not one per cycle: repeating would flood the
  // channel and get the monitor auto-stopped, manufacturing the very silence
  // this watcher exists to remove.
  for (const [dir, error] of failures) {
    if (degraded.has(dir)) continue
    budget.emit(`ARC WATCH DEGRADED: ${redact(dir)} (${redact(error?.message ?? error)})`)
    degraded.add(dir)
  }

  sweepIdleRegistry(budget)

  if (currentTranscripts) {
    // ⚠ An INCOMPLETE scan cannot support a disappearance claim. A transient
    // unreadable directory would otherwise turn every known transcript into a
    // GONE event at once. Absence of evidence is not evidence of absence.
    if (currentComplete) {
      for (const name of previousTranscripts.keys()) {
        if (currentTranscripts.has(name)) continue
        // Already silent before this watch began: its deletion is cleanup, not death.
        if (!announcedGone.has(name) && !preexistingSilent.has(name) && !heldSilences.has(name)) {
          budget.emit(goneLine(name))
          announcedGone.add(name)
        }
        announcedStale.delete(name)
        forgetTranscript(name)
        announcedFuture.delete(name)
        preexistingSilent.delete(name)
      }
    } else if (!degraded.has(sessionsRoot)) {
      budget.emit('ARC WATCH DEGRADED: partial scan — disappearances not reported this poll')
      degraded.add(sessionsRoot)
    }

    const now = Date.now()
    const context = { transcripts: currentTranscripts, now }
    // A file hidden at startup can return after the first complete scan. Its old date still makes it
    // startup evidence, not a new silence whose line may be discarded during an outage.
    takeBackSilences([...currentTranscripts].filter(([name, date]) => !previousTranscripts.has(name)
      && (startIncomplete || date <= armedAt)), now)
    startIncomplete &&= !currentComplete
    // After the disappearances: a silence kept back can wait for the next poll, a disappearance cannot.
    const deliver = (line) => !suppressEmission && budget.emit(line)
    for (const name of [...heldSilences.keys()]) await reviewHeldSilence(name, deliver, context, currentComplete)

    for (const [name, modifiedAt] of currentTranscripts) {
      announcedGone.delete(name)
      const previous = previousTranscripts.get(name)
      // A fresh write re-arms STALE: a second silent period is a second event.
      if (previous !== undefined && previous !== modifiedAt) announcedStale.delete(name)
      if (modifiedAt > now) {
        // A future mtime makes (now - modifiedAt) negative, which would suppress
        // STALE indefinitely. Say so rather than going quiet.
        if (!announcedFuture.has(name)) {
          budget.emit(`FUTURE TIMESTAMP: ${safeName(name)} — modification time is in the future`)
          announcedFuture.add(name)
        }
        continue
      }
      announcedFuture.delete(name)
      // ⚠⚠ ORDERING IS LOAD-BEARING, VERIFIED ON REQUEST — do not reorder this `if`. The mtime
      // staleness gate (`now - modifiedAt >= staleMs`) MUST run and short-circuit BEFORE
      // isAccountedForByStop() is ever called. A live, currently-working agent has a FRESH mtime
      // (its transcript is actively growing), so it never satisfies this gate at all and
      // isAccountedForByStop() is never reached for it — this is what stops a live agent with an
      // OLD last-stop record (e.g. deep into a long-running multi-turn mandate) from being wrongly
      // matched by that stale stop and reported. The discriminator's own anchor (the transcript's
      // last-record timestamp, see isAccountedForByStop) is a SEPARATE, later check that only ever
      // runs on an agent already judged stale by THIS gate — moving the discriminator ahead of, or
      // independent of, this condition would let a live agent's old stop satisfy it and misreport
      // a working agent as accounted-for-and-silenced instead of correctly never being asked about.
      if (now - modifiedAt >= staleMs && !announcedStale.has(name) && !heldSilences.has(name)) {
        // Marked whether announced, explained or held: only a fresh write re-arms it, and a held silence
        // is judged by reviewHeldSilence from the next poll on.
        await reportSilence(name, modifiedAt, budget, context)
        announcedStale.add(name)
      }
    }

    // Only a COMPLETE scan may become the new baseline; adopting a partial one
    // would make the missing entries look like they had never existed.
    // What a partial one did show is remembered, or the same write would look new at every poll.
    if (currentComplete) {
      previousTranscripts = currentTranscripts
      previousTranscriptIds = ownTranscriptIds(previousTranscripts)
    } else {
      for (const [name, modifiedAt] of currentTranscripts) previousTranscripts.set(name, modifiedAt)
    }
  }

  if (currentReports) {
    for (const name of previousReports) {
      if (!currentReports.has(name)) announcedReports.delete(name)
    }
    for (const name of currentReports) {
      if (previousReports.has(name) || announcedReports.has(name)) continue
      budget.emit(`REPORT: ${safeName(name)}`)
      announcedReports.add(name)
    }
    previousReports = currentReports
  }

  await sweepWaitingOnSpawner(budget, previousTranscriptIds, currentTranscripts !== undefined && currentComplete === true)
  await sweepUncorrelatable(budget, previousTranscriptIds)

  budget.close()

  if (failures.length === 0) degraded.clear()
  await wait(pollSeconds * 1_000)
}
