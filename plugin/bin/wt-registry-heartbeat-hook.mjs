#!/usr/bin/env node
// registry-heartbeat — the periodic invocation the spawn registry needed, without anyone arming
// anything.
//
// THE GAP THIS CLOSES. wt-session-start-registry-hook.mjs answers "what happened while this
// session was dead" — it fires once, at birth, and says so plainly: it does NOT cover an agent
// going quiet WHILE the session is alive. Closing that gap has always meant a human remembering
// to arm a periodic loop (a /loop, a cron) — discipline wearing a mechanism's clothes, the exact
// pattern this hook exists to remove.
//
// WHY THIS EVENT, AND NO EXTERNAL TIMER. `Stop` fires every single time this session's own turn
// ends, for the entire life of the session — no cron, no systemd timer, nothing to arm, nothing
// to remember. That is also the honest boundary: when Claude Code itself is not running, there is
// no session to wake and no agent in flight for this hook to report on — the gap is empty by
// construction, not silently uncovered. wt-session-start-registry-hook.mjs already covers the one
// moment this hook cannot see (what happened before this session existed); together the two cover
// "dead in the past" and "silent right now", leaving no gap while Claude Code is running at all.
//
// WHAT IT DOES ON A HIT. An agent that is open, silent past the message threshold, AND whose
// transcript has stopped growing is exactly the failure this whole registry exists to surface
// (measured incident: 6h54 of empty pings, nobody looked, because a signal existed but never
// reached an actor). So a hit BLOCKS the stop — the one mechanism available here that hands the
// finding to something that can ACT, instead of a log file nobody opens. The session is forced to
// read it and can `SendMessage` the flagged agent, or run `wt-spawn-registry-scan.mjs --ack <name>`
// once it has looked — the same contract the scan script itself documents ("an ack records that
// you looked, not that the agent finished").
//
// WHY MESSAGE-SILENCE ALONE IS NOT THE TRIGGER. An agent reading code, running a test suite, or
// awaiting a delegated run legitimately sends nothing for a long time — our own pilots only speak
// at milestones. Blocking on message-silence alone would fire on the NOMINAL case, which is
// exactly the guard-must-model-real-dispatch failure (a guard whose model of the system it
// protects is wrong doesn't degrade, it inverts). The scan script itself now carries the fix: a
// message-silent entry is only actually flagged when its own transcript has ALSO stopped growing
// (see wt-spawn-registry-scan.mjs's LIVENESS section) — this hook only forwards what the scan
// decided, it adds no threshold logic of its own.
//
// LOOP SAFETY. A blocked Stop re-enters this same hook with `stop_hook_active: true` (the harness's
// own re-processing pass). On that pass the finding is surfaced as an informational systemMessage
// but never blocks again — one block per stop ATTEMPT, mirroring the same stopHookActive guard
// stop-hook.ts already uses for workflow-audit trouble. The NEXT real stop attempt (a fresh turn)
// can block again if the entry is still open and unacked — the finding stays visible until dealt
// with, it does not get one free pass and then silence.
//
// FAILS OPEN. Malformed stdin still emits `{}` silently; internal failures below that allow the
// stop but leave one stderr trace. A guard that can hang a session shut is a worse defect than the
// silence it watches for.
//
// SHIPPED (plugin/bin/): registered on Stop in plugin/.claude-plugin/plugin.json. Reads the
// registry via its sibling wt-spawn-registry-scan.mjs (resolved relative to THIS file, never a
// hardcoded project path).

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runFailOpenHook } from './lib/fail-open-trace.mjs';
import { naturalExit } from './lib/natural-exit.mjs';
import { readHookPayload } from './lib/host/read-hook-payload.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCAN = join(HERE, 'wt-spawn-registry-scan.mjs');
const QUIET_MIN = process.env.WT_REGISTRY_HEARTBEAT_QUIET_MIN || '20';
const STALE_TRANSCRIPT_MIN = process.env.WT_REGISTRY_HEARTBEAT_STALE_TRANSCRIPT_MIN || '5';
// A wait whose agent died never resolves; the heartbeat would repeat it on every Stop forever.
// The scan's --json `waiting` array keeps every unresolved wait; only this reminder is bounded.
const WAIT_REMINDER_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function emit(json) {
  process.stdout.write(JSON.stringify(json));
  return naturalExit(0, process.stdin);
}

let payload = null;

// Null means nothing worth spending this stop over: 1 = flagged open+silent agents found; 0 (clean),
// 2 (no registry yet) and null (timeout/crash) carry no finding.
function scanRegistry(sessionId, cwd) {
  const res = spawnSync(
    process.execPath,
    [
      SCAN, '--session', sessionId, '--quiet-min', QUIET_MIN,
      '--stale-transcript-min', STALE_TRANSCRIPT_MIN, '--cwd', cwd, '--json',
    ],
    { encoding: 'utf8', timeout: 10_000 }
  );
  if ((res.status !== 0 && res.status !== 1) || !res.stdout) return null;
  try {
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}

function describeWaits(waiting) {
  const now = Date.now();
  const recent = (Array.isArray(waiting) ? waiting : []).filter((w) => {
    const declared = Date.parse(w?.at);
    return Number.isFinite(declared) && now - declared <= WAIT_REMINDER_MAX_AGE_MS;
  });
  if (recent.length === 0) return '';
  const lines = recent.map((w) => `  - ${w.agentId} — waiting for: ${w.artifact} @ ${w.path}`);
  return `Declared waits, unresolved:\n${lines.join('\n')}`;
}

function describeFlagged(flagged, sessionId, waitText) {
  const lines = flagged.map(
    (o) =>
      `  - ${o.name} (launched by ${o.parent}) — silent ~${o.quietMin} min` +
      (o.purpose ? `, was doing: ${o.purpose}` : '')
  );
  return (
    `${flagged.length} spawned agent(s) have no recorded ending, have gone silent mid-session ` +
    `(>= ${QUIET_MIN} min) AND their transcript has stopped growing (>= ${STALE_TRANSCRIPT_MIN} ` +
    `min) — nothing else fires for a frozen or killed agent, this scan is the only thing that ` +
    `sees it:\n\n${lines.join('\n')}\n\n` +
    'This does NOT mean they are dead: reading a large file, waiting on a delegated run, and a ' +
    'kill all look identical from here. ASK each one (SendMessage) before assuming anything — a ' +
    'substantive reply means it was working, "resumed from transcript" means it had died. Once ' +
    `you have looked, run \`node ${SCAN} --session ${sessionId} --ack <name>\` so this stops ` +
    'repeating for that entry.' + (waitText ? `\n\n${waitText}` : '')
  );
}

function payloadCwd() {
  return typeof payload?.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
}

function heartbeatOutput(data, sessionId, stopHookActive) {
  const flagged = Array.isArray(data?.flagged) ? data.flagged : [];
  const waitText = describeWaits(data?.waiting);
  if (flagged.length === 0) return waitText ? { systemMessage: waitText } : {};
  const reason = describeFlagged(flagged, sessionId, waitText);
  // already forced through once this attempt
  return stopHookActive ? { systemMessage: reason } : { decision: 'block', reason };
}

function main() {
  const sessionId = payload?.session_id;
  if (!sessionId || typeof sessionId !== 'string' || !existsSync(SCAN)) return emit({});
  return emit(heartbeatOutput(scanRegistry(sessionId, payloadCwd()), sessionId, payload.stop_hook_active === true));
}

process.stdout.on('error', () => naturalExit(0, process.stdin));

readHookPayload(process.stdin, (input) => {
  payload = input;
  runFailOpenHook('wt-registry-heartbeat-hook.mjs', main, () => emit({}));
});
