#!/usr/bin/env node
// queue-not-empty-gate — a Stop hook that refuses a SILENT stop while tracked work remains.
//
// THE FAILURE THIS CLOSES, measured on an adopter's own machine (2026-08-02): under a standing
// "keep taking work" mandate, a session finished the batch it had itself created, wrote "the
// queue is empty", and stopped. Its tracker held 114 open items — the finished BATCH had been
// mistaken for the whole QUEUE. The claim was checkable in one query and the query was never
// run.
//
// WHY A RULE WAS NOT ENOUGH. A standing instruction ("announce a decision to stop, never make
// it silently") already existed, auto-loaded, and was violated anyway. An instruction a model
// can silently fail to follow is not a fix. This hook EXECUTES: it fires whether or not anyone
// remembered.
//
// WHAT IT DOES AND DOES NOT JUDGE. It never judges the REASON for stopping — a deliberate stop
// is legitimate at any time, for any reason. It makes it impossible to stop WITHOUT stating one
// while open work remains and nothing is running. An identical decision is reported again after
// 45 minutes; changed work or liveness evidence is evaluated immediately.
//
// ⚠ A FIRST VERSION OF THIS MECHANISM CHECKED THE WRONG THING. It asked "was the queue LISTED
// recently?" — so listing it and then stopping anyway satisfied it perfectly, and it stayed
// silent through the exact failure it was built to catch. Looking at the queue is not the same
// as continuing to work on it; this version checks whether the queue is EMPTY, not whether it
// was looked at.
//
// ⚠ THE TWO WAYS THIS CLASS OF GUARD DIES, both deliberately designed against:
//   1. It merely PRINTS a reminder → ignorable → a hope with a filename. So it BLOCKS (see the
//      emission-shape comment near the bottom of this file for exactly how).
//   2. It blocks too often → becomes an always-red gate → gets bypassed, then removed. So it
//      fires on a narrow, checkable conjunction, and at most once per 45 minutes for an identical
//      decision during an idle stretch.
//      Silence is its normal state; if it ever becomes chatty, that is a defect in IT.
//
// TRACKER-AGNOSTIC BY DESIGN — the abstraction this shipped version adds over a private,
// single-project original. That original recognized "the queue was checked" by grepping the
// transcript for one tracker's own MCP tool names — unusable by any adopter on a different
// tracker, or none. Two ways to remove that coupling were considered:
//   (a) a configurable pattern list (tool/command names that count as "the queue was queried"),
//       read from settings;
//   (b) an inversion — read a freshness MARKER that whatever tracks the adopter's work updates,
//       instead of recognizing tool names.
// (b) is what this file does. (a) was rejected: it still requires every adopter to author
// regex against their own tracker's internal tool-call shape (which varies by MCP server
// version, CLI wrapper, or may not be a "tool call" at all — a plain file, a cron job) before
// the guard does anything — and an unconfigured guard is functionally absent either way, so (a)
// buys nothing over (b)'s default-silent posture while asking more of the adopter. (b) costs
// exactly one write of one JSON file after checking the queue — semantic ("I confirmed the
// queue's state"), not syntactic ("this string appeared in a transcript").
//
// THE MARKER CONTRACT — write this file after checking the queue, whatever your tracker is:
//   <state-dir>/queue-<project-slug>.json = {"open": <int>, "at": <epoch-ms>, "next": "<string>"}
// project-slug is derived from this cwd by `projectSlug()` below (a readable prefix plus a hash
// of the full path, so two different cwds never collide on the same filename). No tool ever
// writes this file for you — this hook only CONSUMES it. Nothing written, ever ⇒ this hook has
// nothing to say and never blocks (see "NO TRACKER" below). This is deliberate: better silent
// wrongly than loud wrongly — a guard that blocks an adopter who structurally cannot satisfy it
// becomes an always-red gate, gets bypassed, then removed, taking with it the adopters where it
// WAS useful.
//
// OPTIONAL "IS WORKING EVEN POSSIBLE" FIELDS on the SAME marker — observed on an adopter's own
// machine: this hook shouted through a spent usage window and a saturated context alike, both
// conditions where nothing could act on the queue it kept naming —
// this hook must NOT shout about a queue nobody can act on right now (an exhausted usage window,
// a saturated context that can no longer safely verify a result, an unreachable dependency). It
// also must NOT go silent just because the constraint is merely tight — a resource limit is a
// door, not a loss, and stopping early while capacity remains is precisely the fault this class
// of guard exists to catch. So this hook never probes a provider itself (that would make a
// tracker-agnostic hook specific to one vendor) — it only respects a signal from whatever DOES
// know, written onto the same marker:
//   workPossible: false        — set ONLY on a condition that makes ALL further work genuinely
//                                 impossible right now, never on "getting tight". Absent, or
//                                 true, means no opinion — normal behavior, unaffected.
//   workBlockedUntil: <epoch-ms> — REQUIRED alongside workPossible:false. The self-expiring
//                                 deadline past which the block is assumed lifted (a quota
//                                 reset time, or a short conservative re-check window for a
//                                 transient condition like context saturation). A block with no
//                                 valid future workBlockedUntil is ignored — malformed input
//                                 must fail CLOSED (keep shouting), never silence the guard.
//   workBlockedReason: "<string>" — optional, human-readable; this hook never prints it (see
//                                 next paragraph) — it exists for whoever inspects the marker.
// When active and unexpired, this hook goes SILENT — not a softer message, nothing at all. When
// nothing can be decided, there is nothing to say; a quieter warning here would be the same
// noise in a quieter costume. Writing these fields is entirely the adopter's own business: which
// provider, which threshold counts as "exhausted" vs "just low", how staleness/context-saturation
// is measured — none of that belongs in a tracker-agnostic hook.
//
// FAIL-CLOSED ONCE A MARKER EXISTS, deliberately: an unreadable or STALE marker counts as "work
// remains". The self-written-evidence hazard is real — the checked party writes the file — but
// it only runs one way: writing a marker that claims "0 open" is the only way to silence this,
// and that claim is checkable by anyone against the real tracker. Never writing one does not
// help, and neither does writing a stale one.
//
// It FAILS OPEN on its own malfunction, always: any unreadable input lets the turn end. A guard
// that blocks because a probe of ITS OWN broke would be failing INTO the thing it protects
// against.
//
// RESIDUAL BLIND SPOT: this hook can only respect a "work is impossible" signal it is TOLD —
// via workPossible/workBlockedUntil above — it never detects an exhausted window or a saturated
// context on its own. An adopter who wires nothing to those fields gets the exact prior
// behavior: the hook still cannot tell "stopping for no reason" from "cannot work right now".
// State this in any adopter-facing note.
//
// Ship / keep-private: this file IS the shipped, generalized copy, ported from a private,
// single-project original (that copy stays wired at PROJECT scope, never machine-wide — a
// project with no tracker at all must never inherit a guard it cannot satisfy).
//
// ⚠ FIX (2026-08-09): this file used to say the identical "Queue size is unknown (stale
// snapshot)" for a marker that was merely OLD and one that was UNREADABLE or structurally
// MALFORMED — two different remedies hidden behind one word. Section 3 below now computes a
// `queueStatus` of 'malformed' | 'stale' | 'known' and the emitted text distinguishes them. The
// third state this class of condition can be in — no marker EVER written for this project — is
// unaffected and stays a silent, fail-open bail at the top of section 2: it is not a "collapsed"
// case here, it never reached the message at all, and deliberately still does not — see the
// comment on that bail for why turning it loud would recreate an always-red gate.
//
// ⚠ REGISTERED ALONGSIDE wt-actionable-gate-hook.mjs, NOT SUPERSEDED BY IT — a register-or-retire
// decision resolved by a side-by-side comparison of the two hooks' predicates.
// An earlier version of this comment called this file superseded and
// deliberately unregistered — a side-by-side comparison refuted that: wt-actionable-gate-hook.mjs
// is Planka-only, requires a project-local dependency parser, only PRODUCES its snapshot from
// specific unfiltered board reads, and gives up unconditionally after BLOCK_MAX=3 consecutive
// blocks. This file is tracker-agnostic, has no give-up cap, and fires on whatever marker an
// adopter wires — coverage the registered hook structurally cannot reach (no tracker, a filtered
// last read, a missing dependency parser, or a stale registered-hook snapshot past its own
// give-up ceiling). Both are now wired into plugin.json's Stop hooks array; they can both refuse
// the same stop, which is harmless (each throttles independently) and deliberate, not a bug.
// Their emitted messages are already distinguishable ("Actionability gate: …" vs "open work
// remains … N open …") so a reader can tell which one spoke.
// Card proposals are trusted for 15 minutes by default: this is far below the observed
// 53-minute wrong proposal age while leaving routine nearby Stops useful. Override with
// WT_QUEUE_PROPOSAL_MAX_AGE_MS; this affects wording only, never the blocking decision.

import { readFileSync, realpathSync, statSync, readdirSync, existsSync } from 'node:fs'
import { isAbsolute, join, dirname, relative, resolve } from 'node:path'
import { homedir } from 'node:os'
import { mkdirSync, writeFileSync } from 'node:fs'
import { queueSnapshotFileName, queueSnapshotSlug, resolveQueueSnapshotPath } from './lib/queue-snapshot-path.mjs'
import { recordGuardEvent } from './lib/guard-journal.mjs'
import { ACTIVITY_WINDOW_MIN, registeredWorktrees, scanLiveLaneProcesses, suiteUmbrellaWorktrees } from './lib/lane-live-scan.mjs'
import { stopActivityScan } from './lib/stop-activity-scan.mjs'
import { decisionActivity, STOP_SCAN_BUDGET_MS } from './lib/stop-scan.mjs'
import { expireMarker, expireOwnedMarkers } from './lib/queue-gate-marker-expiry.mjs'
import { parseQueueSnapshot } from './lib/queue-snapshot-contract.mjs'
import { positiveMilliseconds, proposalAge } from './lib/proposal-age.mjs'
import { naturalExit } from './lib/natural-exit.mjs'
import { readHookPayload } from './lib/host/read-hook-payload.mjs'

const STATE_DIR = process.env.WT_QUEUE_GATE_DIR
  || join(homedir(), '.local', 'state', 'wt-queue-gate')
const HELP_PATH = new URL('wt-queue-not-empty-gate-hook.help.md', import.meta.url).pathname
const COOLDOWN_MIN = 45 // never block more often than this, per session
const INFLIGHT_MIN = 3 // a subagent transcript touched this recently ⇒ work is running
const SNAPSHOT_MAX_AGE_MIN = 120
const PROPOSAL_MAX_AGE_MS = positiveMilliseconds(process.env.WT_QUEUE_PROPOSAL_MAX_AGE_MS, 15 * 60 * 1000)

function resolveActivityRoot(start) {
  try {
    let current = start
    for (;;) {
      if (existsSync(join(current, '.git'))) return current
      const parent = dirname(current)
      if (parent === current) return null
      current = parent
    }
  } catch {
    return null
  }
}

function main(payload) {
const input = payload || {}
// A Stop hook that already blocked is re-entered with this flag. The harness explicitly asks the
// hook not to continue, so return before probing or recording the same decision again.
if (input.stop_hook_active === true) return
const transcriptPath = input.transcript_path
const sessionId = input.session_id || 'unknown'
const cwd = input.cwd || process.cwd()
if (!transcriptPath || !existsSync(transcriptPath)) return

const stateFile = join(
  STATE_DIR,
  `${String(sessionId).replace(/[^A-Za-z0-9._-]/g, '-')}-${queueSnapshotSlug(cwd)}.json`,
)
runTurn(input, transcriptPath, sessionId, cwd, stateFile)
}

function runningBail(stateFile) {
  try {
    if (existsSync(stateFile)) writeFileSync(stateFile, JSON.stringify({ lastBlockedAt: 0, decisionState: null }), 'utf8')
  } catch {
    // Suppression bookkeeping never changes a running verdict.
  }
}

function runTurn(input, transcriptPath, sessionId, cwd, stateFile) {

// This is bounded at 100 names: stale queue evidence and this hook's own cooldown records cannot
// accumulate, while a Stop hook never turns into an unbounded directory sweep.
expireOwnedMarkers(STATE_DIR, ['cooldown'], Date.now())
if (subagentsRunning(transcriptPath, sessionId, stateFile)) return
const backgroundTasksVisible = Array.isArray(input.background_tasks)
const backgroundLiveCount = backgroundTasksVisible ? input.background_tasks.filter(liveBackgroundTask).length : 0
const activity = scanActivity(cwd)
if (activity.activityStatus === 'recent') { runningBail(stateFile); return }
const processes = scanProcesses(cwd, activity)
if (processes.running) { runningBail(stateFile); return }
const snapshot = findSnapshot(cwd)
if (!snapshot) return
const status = readSnapshot(snapshot.snapshot)
if (noStartableQueue(status)) return
applyKnownQueue(status)
if (status.openCount === 0) { runningBail(stateFile); return }
const context = { input, stateFile, backgroundTasksVisible, backgroundLiveCount,
  ...activity, ...processes, ...snapshot, ...status }
if (!recordDecision(context)) return
emitDecision(context)
}

function noStartableQueue(status) {
  return status === null || (status.queue.kind === 'known' && status.queue.startable === 0)
}

function liveBackgroundTask(task) {
  if (!task || typeof task !== 'object') return false
  return ['running', 'pending', 'in_progress', 'queued', 'starting'].includes(String(task.status))
}

// --- 1. Is work in flight? --------------------------------------------------------------
// A delegated agent writes to <session>/subagents/agent-*.jsonl. A recent write there means the
// arc is alive and stopping is just yielding between turns — never a decision to stop.
// An external lane writes to the driven worktree instead, so recent file activity in every
// registered worktree of the enclosing repository also counts as in-flight work. Fresh
// launcher-owned `.lane` logs are a second lane-specific signal, unless their tail ends in an
// EXIT marker. A
// non-Git suite umbrella discovers only its own `.claude/worktrees/*` Git entries, rather than
// letting arbitrary sibling directories silence the gate.
// ⚠ This reads the SUBAGENTS dir, never the session's own transcript: the session's own file is
// touched by this very turn, so it would always look "active" and the guard could never fire.
// ⚠ The filesystem scan is explicitly BOUNDED: at most 4000 entry stats/readdir steps per
// registered worktree, with known heavy/build trees skipped first. Once a budget is spent the
// answer stays distinct from an observed idle tree so the emitted stop-gate context does not
// claim more than the scan established.
function subagentsRunning(transcriptPath, sessionId, stateFile) {
const transcriptCutoff = Date.now() - INFLIGHT_MIN * 60_000
const subagentsDir = join(dirname(transcriptPath), sessionId, 'subagents')
try {
  for (const f of readdirSync(subagentsDir)) {
    if (!f.endsWith('.jsonl')) continue
    if (statSync(join(subagentsDir, f)).mtimeMs >= transcriptCutoff) { runningBail(stateFile); return true } // something is running
  }
} catch {
  /* no subagents dir yet — nothing in flight, keep going */
}
return false
}
// Harness Monitors and ordinary background jobs have the same Stop-payload shape. These entries
// are therefore diagnostic context only; filesystem and process evidence decide whether work runs.

function scanActivity(cwd) {
const activityRoot = resolveActivityRoot(cwd)
const scanDeadline = Date.now() + STOP_SCAN_BUDGET_MS
const activityCutoff = Date.now() - ACTIVITY_WINDOW_MIN * 60_000
const worktreeScan = activityRoot
  ? registeredWorktrees(activityRoot, { porcelainFile: process.env.WT_QUEUE_GATE_WORKTREE_LIST_FILE || null })
  : suiteUmbrellaWorktrees(cwd, { deadline: scanDeadline })
const activityScanFile = join(STATE_DIR, `activity-${queueSnapshotSlug(activityRoot || cwd)}.scan`)
const activityStatus = stopActivityScan(worktreeScan, activityCutoff, activityScanFile, { deadline: scanDeadline })
return { activityRoot, worktreeScan, activityStatus }
}

function scanProcesses(cwd, { activityRoot, worktreeScan }) {
const processScan = scanLiveLaneProcesses({
  procRoot: process.env.WT_QUEUE_GATE_PROC_ROOT || undefined,
  platform: process.env.WT_QUEUE_GATE_PROCESS_PLATFORM || process.platform,
})
const processScopeRoot = activityRoot || (worktreeScan.status === 'known' ? cwd : null)
return { processScan, running: processScan.processes.some((entry) => underProjectRoot(entry.dir, processScopeRoot)) }
}
function underProjectRoot(path, processScopeRoot) {
  if (!processScopeRoot || !isAbsolute(path)) return false
  let root = resolve(processScopeRoot)
  let candidate = resolve(path)
  try {
    const realRoot = realpathSync(root)
    const realCandidate = realpathSync(candidate)
    root = realRoot
    candidate = realCandidate
  } catch {
    // Lexical absolute-path comparison remains safe when either path no longer exists.
  }
  const rel = relative(root, candidate)
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'))
}

// --- 2. Does this project have a tracker wired to this guard at all? ---------------------
// ⚠ THE ABSTRACTION POINT — see the header. No marker ever written ⇒ silent, permanently, for
// this project. This is a plain existence check, never a tool-name match: it works identically
// whatever wrote the marker.
//
// An exact-key miss can also mean this session is working below a project root whose snapshot is
// present — measured on an umbrella repo holding two checkouts, where the same session, same
// state directory and same instant produced "118 open" from the root and the not-found branch
// from a sub-repo one level down. The key is a path plus a hash of that path, so every directory
// is a different key and a session that has stepped into a sub-repo loses its own snapshot.
//
// Regenerate the collision-safe key for each actual ancestor and use the nearest match. Never
// accept the readable prefix alone: it is capped at 120 characters, so two deep siblings can
// share it while differing past the cap. Walking real ancestors and rebuilding the WHOLE slug —
// hash included — makes that ambiguity unrepresentable rather than merely unlikely.
//
// ⚠ When neither an exact nor an ancestor key exists, the original SILENT bail remains, and that
// silence is deliberate — this is the one part of this block that must not be "improved" later.
// Files under STATE_DIR are never deleted once a producer writes one, so a genuine absence here
// can only mean "nothing has EVER adopted this hook for this project", never "a producer used to
// run and stopped" (that is STALE, below, which has its own snapshot to read). Making this path
// speak would turn every adopter who never wires a producer into a PERMANENT always-red gate —
// exactly the failure the header above warns against, and the same one the private twin avoids
// through its own differently-shaped "no tracker" check.
function findSnapshot(cwd) {
let snapshot = join(STATE_DIR, queueSnapshotFileName(cwd))
let snapshotAncestor = ''
if (!existsSync(snapshot)) {
  try {
    const resolved = resolveQueueSnapshotPath(STATE_DIR, cwd)
    if (resolved) {
      snapshot = resolved.path
      snapshotAncestor = resolved.ancestor
    }
  } catch {
    return null // a failed fallback lookup must never make the guard block
  }
  if (!snapshotAncestor) return null
}
return { snapshot, snapshotAncestor }
}

// --- 3. Is there open work? ---------------------------------------------------------------
// ⚠ A marker that exists but is UNREADABLE/MALFORMED and one that is simply STALE used to
// collapse into the identical text "Queue size is unknown (stale snapshot)" — literally false
// for the malformed case, and two different remedies (repair a broken write vs. just re-read
// the queue) hidden behind one word. `queueStatus` keeps them apart all the way to the emitted
// message, mirroring the same distinction already made in the private, single-project original
// this file is ported from:
//   'malformed' — the marker exists but is unreadable JSON, or fails the field-shape checks.
//   'stale'     — it exists, parses, has valid fields, but is older than SNAPSHOT_MAX_AGE_MIN.
//   'known'     — it exists, parses, is fresh, and openCount is meaningful.
// (There is no 'absent' value here — that case bails above, before this section ever runs.)
function readSnapshot(snapshot) {
const status = { openCount: null, nextItem: '', snapshotAgeMin: null,
  queueStatus: 'known', queue: { kind: 'unknown', reason: 'unreadable queue snapshot' } }
try {
  const text = readFileSync(snapshot, 'utf8')
  const snap = JSON.parse(text)
  const until = snap.workBlockedUntil
  const validDeadline = typeof until === 'number' && Number.isFinite(until)
  if (snap.workPossible === false && validDeadline && Date.now() < until) return null
  const age = Date.now() - (snap.at || 0)
  status.queue = parseQueueSnapshot(text, Date.now(), SNAPSHOT_MAX_AGE_MIN * 60_000)
  classifySnapshot(status, snapshot, age)
} catch {
  status.queueStatus = 'malformed'
}
return status
}

function classifySnapshot(status, snapshot, age) {
const queue = status.queue
if (queue.kind === 'unknown' && queue.reason === 'stale queue snapshot') {
  expireMarker('queue', snapshot, Date.now(), { queueFreshnessMs: SNAPSHOT_MAX_AGE_MIN * 60_000 })
  status.queueStatus = 'stale'
  status.snapshotAgeMin = Math.round(age / 60_000)
} else if (queue.kind === 'unknown') {
  status.queueStatus = 'malformed'
} else if (queue.kind === 'legacy') {
  status.openCount = queue.open
  status.nextItem = queue.next
  status.snapshotAgeMin = Math.round(age / 60_000)
  status.queueStatus = 'known'
}
}

function applyKnownQueue(status) {
const queue = status.queue
if (queue.kind === 'known') {
  status.openCount = queue.startable
  status.nextItem = queue.next
  status.snapshotAgeMin = Math.round((Date.now() - queue.at) / 60_000)
}
}


// --- 4. Anti-loop / identical-decision suppression -----------------------------------------
// ⚠ Keyed by session AND project (not session alone) — found by cross-family review: a bare
// session_id key would let a block recorded under one project's cooldown silence a DIFFERENT
// project sharing the same session_id. session_id is normally unique per session per project
// for its whole lifetime, so this was low-probability, but the fix is free.
function decisionKey({ activityStatus, processScan, backgroundTasksVisible, backgroundLiveCount,
  queueStatus, openCount, nextItem, queue }) {
return JSON.stringify({
  activityStatus: decisionActivity(activityStatus),
  processStatus: processScan.status,
  backgroundTasksVisible,
  backgroundLiveCount,
  queueStatus,
  openCount,
  nextItem,
  queue: queue.kind === 'known'
    ? { startable: queue.startable, awaitingOwner: queue.awaitingOwner, unclassified: queue.unclassified }
    : null,
})
}
function recordDecision(context) {
const { stateFile } = context
const decisionState = decisionKey(context)
let priorState = null
try {
  priorState = JSON.parse(readFileSync(stateFile, 'utf8'))
} catch {
  /* first time */
}
if (suppressedDecision(priorState, decisionState)) return false

try {
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(stateFile, JSON.stringify({ lastBlockedAt: Date.now(), decisionState }), 'utf8')
} catch {
  return false // cannot record the block ⇒ cannot bound it ⇒ do not block at all
}
return true
}

function suppressedDecision(priorState, decisionState) {
if (priorState?.decisionState === decisionState) {
  if (Date.now() - (priorState.lastBlockedAt || 0) < COOLDOWN_MIN * 60_000) return true
}
return !priorState?.decisionState && Date.now() - (priorState?.lastBlockedAt || 0) < COOLDOWN_MIN * 60_000
}

// Emission shape — three exist for a Stop hook; this is a deliberate choice among them, not the
// original one. Grounded against the official hook docs (2026-08-06) AND a direct terminal
// measurement, because the two disagree on one point:
//   1. stderr + exit 2                                    — blocks; renders to BOTH the model
//                                                            AND the user's terminal transcript.
//                                                            This is what this hook used to do,
//                                                            and it is the noisiest form.
//   2. stdout {"decision":"block","reason":...} + exit 0  — blocks; the docs describe `reason`
//                                                            as context fed to the model, not a
//                                                            user-facing message — but a direct
//                                                            terminal measurement on this harness
//                                                            (the sibling actionability gate, and
//                                                            this project's own private copy)
//                                                            showed `reason` STILL renders to the
//                                                            user as a "<hook> hook error". The
//                                                            measurement wins over the doc's
//                                                            paraphrase here.
//   3. stdout {"hookSpecificOutput":{"hookEventName":"Stop","additionalContext":...}} + exit 0
//                                                          — blocks (docs: "the conversation
//                                                            continues so Claude can act on the
//                                                            feedback"), and ALSO renders to the
//                                                            user, as a "<hook> hook feedback".
//                                                            Different label from shape 2, same
//                                                            visibility.
//   3 + {"suppressOutput": true}                           — blocks, and reaches NOBODY: not the
//                                                            user, and not the model either.
// An allow decision emits nothing. In particular, a known queue with zero startable work must
// not use shape 3 merely to explain that stopping is allowed, because shape 3 itself blocks Stop.
//
// ⚠ An earlier version of this comment claimed shape 3 was silent for the user, citing the docs'
// "doesn't appear as a chat message in the interface" as agreeing with measurement. That was
// WRONG, and it was wrong in the most expensive way — a doc sentence read as a measurement. Under
// direct observation on a real terminal (2026-08-06) shape 3 renders, and `suppressOutput` then
// hides it from the model too, which is strictly worse than noise: a refused turn nobody can
// explain.
//
// So: there is NO shape that reaches the model while sparing the user. LENGTH is the only lever
// anyone has demonstrated, which is why the message below is ONE line and everything else lives
// in HELP_PATH. Do not grow it back, and do not re-derive a quieter shape from the documentation
// — that path has now been walked twice and cost the user two rounds of noise.
//
// The phrasing stays FACTUAL rather than imperative: text framed as an out-of-band command can
// trigger the model's own prompt-injection defenses and be resurfaced to the user anyway.
// ⚠ RECORDED so this gate's firings can be COUNTED. Without this call the gate is absent
// from `wt-guard-journal-scan.mjs` entirely — it fires and nothing tallies it, which reads in
// that scanner exactly like a guard that does not exist. The rule that governs widening this
// gate's reach demands a false-positive rate measured on material it did not choose, and that
// number cannot exist for a guard nothing counts.
//
// `class` carries the ACTIVITY STATUS rather than a single label, deliberately: an `idle`
// firing (we looked, the tree was quiet) and a `no-root` or `bounded` firing (we could not
// look) are different qualities of evidence, and lumping them would reproduce inside the
// measurement the very conflation this gate was fixed to stop.
//
// `decision` is 'warned', not 'blocked': this hook advises and always exits 0 — it never
// denies. Recording it as blocked would overstate what it does to whoever reads the tally.
function emitDecision(context) {
const { input, activityStatus, openCount, queueStatus, queue } = context
recordGuardEvent({
  guard: 'wt-queue-not-empty-gate-hook.mjs',
  decision: 'warned',
  session: input.session_id,
  agent: input.agent_id,
  class: `activity:${activityStatus}`,
  reason: journalReason(openCount, queueStatus, queue),
})
const proposal = proposalAge(queueStatus === 'known' ? queue.at : null, Date.now(), PROPOSAL_MAX_AGE_MS)
const proposalRefusal = proposal.reason === 'future'
  ? 'The gate is not proposing a card: the snapshot timestamp is in the future and is unusable.'
  : 'The gate is not proposing a card: the snapshot is older than the proposal bound.'
process.stdout.write(
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'Stop',
      // ⚠ The UNKNOWN case must stay distinguishable from a known count. Squeezing it out to
      // save characters was caught by the suite: a reader could no longer tell "nobody measured
      // the queue" from "the queue is small", which is the whole reason the gate assumes
      // non-empty in that state.
      // ⚠ Within the UNKNOWN case, STALE and MALFORMED used to be the
      // SAME text ("stale snapshot") even when the marker was corrupt, not old. `queueStatus`
      // (computed above) keeps them apart here — the only place a reader/model actually sees it,
      // not just in an internal variable nothing surfaces.
      // ⚠ The `[for Claude, not the user]` prefix is NOT decoration. This text is addressed to the
      // model, and the harness renders it in the user's terminal with nothing saying so — a
      // human reading it cannot tell whether they are being asked to act, and the trailing file
      // path actively invites them to go and read it. Reported by a user who did exactly that.
      // Anything that cannot be hidden must at least name its addressee.
      additionalContext: decisionMessage(context, proposal, proposalRefusal),
    },
  }),
)
}

function decisionMessage({ activityStatus, processScan, backgroundTasksVisible, backgroundLiveCount,
  snapshotAncestor, openCount, queueStatus, snapshotAgeMin, queue, nextItem }, proposal, proposalRefusal) {
return (
        `[for Claude, not the user] open work remains, ${activityMessage(activityStatus)}${processMessage(processScan.status)}${backgroundTasksVisible ? '' : ' · background task list unavailable'}${backgroundMessage(backgroundLiveCount)} · ` +
        (snapshotAncestor ? `using ancestor snapshot from ${snapshotAncestor} · ` : '') +
        queueMessage(openCount, queueStatus, snapshotAgeMin, queue) +
        `${nextMessage(nextItem, proposal, proposalRefusal)} — chain or say why · ${HELP_PATH}`
)
}

function journalReason(openCount, queueStatus, queue) {
  if (openCount === null) return `queue:${queueStatus}`
  return queue.kind === 'known' ? `queue:${openCount}-startable` : `queue:${openCount}-open`
}

function activityMessage(status) {
  if (status === 'idle') return 'no recent worktree activity'
  if (status === 'no-root') return 'Worktree activity is unknown — no git root resolved'
  if (status === 'bounded') return 'Worktree activity is unknown — scan bounded out'
  return 'Worktree activity is unknown — git worktree enumeration failed'
}

function processMessage(status) {
  if (status === 'unknown') return ' · detached-runner /proc scan unavailable'
  if (status === 'capped') return ' · detached-runner /proc scan capped'
  return ''
}

function backgroundMessage(count) {
  if (count > 0) {
    return ` · ${count} harness background task${count === 1 ? ' is' : 's are'} live but not counted as work because Monitors and background jobs are indistinguishable in the Stop payload`
  }
  return ''
}

function queueMessage(openCount, queueStatus, snapshotAgeMin, queue) {
  if (openCount === null) {
    return queueStatus === 'stale'
      ? `Queue size is unknown — snapshot is stale (${snapshotAgeMin}min old)`
      : 'Queue size is unknown — snapshot is unreadable/malformed'
  }
  return queue.kind === 'known'
    ? `${queue.startable} startable (${queue.awaitingOwner} awaiting owner, ${queue.unclassified} unclassified)`
    : `${openCount} open [legacy snapshot: classification unknown]`
}

function nextMessage(nextItem, proposal, proposalRefusal) {
  if (!nextItem) return ''
  return !proposal.usable ? ` · ${proposalRefusal}` : ` · next: ${nextItem}`
}
const payload = await readHookPayload(process.stdin)
main(payload)
naturalExit(0, process.stdin)
