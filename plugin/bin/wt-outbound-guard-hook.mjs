#!/usr/bin/env node
// outbound-guard — two jobs, one script, driven entirely by hooks.
//
//   1. REGISTER the spawn edge (who launched whom), so anyone can later ask "which of the
//      agents I started are still unaccounted for?"
//   2. NUDGE a sub-agent about to finish WITHOUT having delivered anything.
//
// WHY
// An agent's plain assistant text reaches nobody: only a message it SENDS leaves its
// transcript. Agents fail this repeatedly — and, measured rather than guessed, not because they
// believe they delivered, but because the question never arises before the turn ends. Three
// agents in one evening; each said afterwards, in its own words, "the question did not come up".
// A prose clause cannot fix a question that is never asked. A hook can: it fires whether or not
// anyone thought about it.
//
// WHY THE REGISTRY IS POSSIBLE AT ALL
// No hook payload names an agent's PARENT (feature request #24505, closed not-planned). It does
// not need to: the spawner IS the caller, and the caller is named in `agent_id` on its own
// PostToolUse record — with the child's id returned in `tool_response`. One record carries both
// ends of the edge. Measured, not assumed.
//
// HOW IT DEGRADES — the property that makes it trustworthy
// Every way a closing mechanism can fail leaves the entry OPEN, and an open entry is exactly the
// signal being looked for. Killed process, quota wall, machine death: nothing writes a close, so
// the record stands there unanswered. This guard never goes quiet when it breaks.
//
// SAFETY — the guard's OWN failure modes, which are the ones people skip:
//   * At most ONE nudge per agent per session. A guard that can block twice can block forever.
//   * The main loop is never nudged (its plain text IS delivered) — but its spawns ARE recorded.
//   * Any internal error fails open with one stderr trace. A guard that breaks agents is worse
//     than the defect it guards.
//   * It nudges and records; it never blocks permanently and never rewrites anything.
//
// A NUDGE STATES AN OBSERVATION, NOT A VERDICT. It cannot know whether the agent had anything
// worth sending — only that nothing left. So it says what it sees, and how to proceed either way.
//
// SHIPPED (plugin/bin/): registered on PostToolUse (SendMessage|Agent|Task) and
// SubagentStop in plugin/.claude-plugin/plugin.json — see spawn-registry-scan.mjs (reads the
// registry this hook writes) and wt-session-start-registry-hook.mjs (runs that scan at session
// start, from this same directory).

import { appendFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { runFailOpenHook } from './lib/fail-open-trace.mjs';
import { agentHasNoMessagingTool, finalTextIsDeliveredByHarness } from './lib/subagent-delivery-shape.mjs';
import { pluginName, resolvePluginDataDir } from './lib/plugin-data-dir.mjs';
import { pilotCardIds } from './lib/pilot-card-ids.mjs';
import { naturalExit } from './lib/natural-exit.mjs';
import { readHookPayload } from './lib/host/read-hook-payload.mjs';

function ownershipFields(input) {
  const cardIds = pilotCardIds(input?.prompt);
  return cardIds.length ? { cardIds } : {};
}

const STATE_DIR = process.env.WT_OUTBOUND_GUARD_DIR
  || resolvePluginDataDir({ fallback: join(homedir(), '.local', 'state', 'wt-outbound-guard'), pluginName: pluginName() }).dir;

// Deliberately NARROW — and narrowed twice, both times by reading the guard's own records.
//
// `Edit` was excluded first: editing source files is WORK, not REPORTING, and counting it as
// delivery opens the very hole this closes — an implementer that modifies twenty files and then
// ends in prose would look "delivered". The one agent the guard failed to nudge, on its first
// live run, was the one editing.
//
// `Write` was excluded next, for the same reason one level up: writing a working file is not
// reporting either. An agent that produced files in a scratch directory and then went silent
// looked delivered and slipped through. And the file-report contract this guard exists to
// enforce requires BOTH halves — the report written AND a one-line message saying it exists.
// An agent that wrote but never sent has broken that contract, not half-satisfied it.
//
// So the signal is the one that actually reaches somebody: a message. The cost of the strictness
// is that an agent which genuinely had nothing to say is stopped once; the cost of the laxity was
// silence about agents that had a great deal to say. Erring toward one wasted turn is correct.
const OUTBOUND_TOOLS = new Set(['SendMessage']);
const SPAWN_TOOLS = new Set(['Agent', 'Task']);

// WAITING-FOR — an agent that is about to go silent while it awaits something (a background run,
// a delegated executor) can say so, IN ITS OWN MESSAGE, so a reader of the registry alone — no
// correlation, no process inspection — can see what a silent agent is blocked on. The convention
// is deliberately a plain-text first line, not a new tool or a new SendMessage protocol type: the
// SendMessage schema only accepts a string or one of a FIXED set of structured protocol shapes
// (shutdown_request, plan_approval_request, …), so a bespoke object would fail client-side
// validation before this hook ever saw it. A recognizable first line survives that constraint
// and keeps the declaration inside a message a human recipient can also read.
//
//   WAITING-FOR: <what you are waiting for> @ <path or id a third party can arm a signal on>
//
// WHY THIS IS POSED, NEVER ACCUMULATED (the idempotence invariant this file's DOUBLE REGISTRATION
// note already established for every other record type here). This hook writes a 'waiting' record
// alongside the 'out' record it already writes for every SendMessage — same event, same `at`
// timestamp, both appended once per real send. A reader NEVER folds 'waiting' records together
// (no counter, no stack): it asks "what is the LATEST timestamp among this agent's 'out' and
// 'waiting' records, and is that latest record a 'waiting' one?" — replaying the same event N
// times (duplicate registration) writes N copies of the SAME (type, at) pair, which changes
// nothing about which record has the latest timestamp. See wt-spawn-registry-scan.mjs for the
// read side.
//
// WHY ERASURE NEEDS NO SEPARATE 'CLEARED' RECORD (closure criterion 2 — a resumed agent must not
// still look asleep). The next thing this agent tells anyone — any further SendMessage, with or
// without a new WAITING-FOR line — carries a STRICTLY LATER timestamp than the 'waiting' record,
// so the read-side "latest wins" comparison above stops seeing 'waiting' as the latest record on
// its own, with no action required from the agent beyond the message it was already going to send
// per the outbound-guard contract. An agent that stops instead is excluded from the registry's
// "open" set entirely (it has an ending), so its stale waiting state is moot by construction.
//
// RESIDUAL, NAMED HONESTLY: this signal is scoped to MESSAGES, mirroring OUTBOUND_TOOLS above (a
// Write/Edit/Bash tool call does not clear it). An agent that resumes real work without sending
// another message keeps showing its last declared wait until it next speaks or stops. That is the
// same boundary the rest of this file already draws around what counts as "the agent said
// something" — widening it to every tool call would re-open the noise problem OUTBOUND_TOOLS was
// narrowed twice to avoid (see the comment above it).
const WAITING_FOR_RE = /^WAITING-FOR:\s*(.+?)\s*@\s*(\S.*)$/;
function parseWaitingFor(message) {
  if (typeof message !== 'string') return null; // structured protocol messages never carry this
  const firstLine = message.split('\n')[0].trim();
  const m = WAITING_FOR_RE.exec(firstLine);
  if (!m) return null;
  return { artifact: m[1].trim(), path: m[2].trim() };
}

// DOUBLE REGISTRATION: nothing stops an adopter from ALSO registering this same hook at project
// level on top of the plugin-level registration — a natural mistake nobody notices, and it makes
// every hook event fire TWICE. Two 'stop' records per real stop corrupts the arc math further
// down (resolveArc-style slicing by `stopIdx` position): the duplicate is itself a 'stop' entry,
// so it shifts which index counts as "the previous stop" — sometimes collapsing the retry window
// to almost nothing, sometimes reopening an already-nudged window and firing a SECOND nudge on a
// still-silent agent, which the header above calls out as the one thing this guard must never do.
//
// FIX SHAPE: do not try to prevent the duplicate WRITE. Two hook processes racing on the same
// event both read the log before either appends, so any check-then-write guard is a TOCTOU race,
// and a lock file just adds a new crash-orphan failure mode. Instead the log stays append-only
// and lock-free, and duplicates are tolerated in the log and collapsed at READ time, wherever
// 'stop' records feed the arc math — for both a just-appended record and any duplicate already
// sitting in the log from a past event.
//
// WHY A TIME WINDOW AND NOT AN ID: PostToolUse hooks carry a genuinely unique `tool_use_id`
// (captured below on 'out' records) — but SubagentStop does not. Checked against the SDK's
// SubagentStopHookInput type: session_id/agent_id/agent_type/transcript_path/
// last_assistant_message/stop_hook_active/background_tasks, no per-invocation id anywhere on it.
// A real agent does not legitimately stop twice inside one second, so the window is the only
// signal available here, and a second is ample margin for two racing hook processes.
const STOP_DEDUP_WINDOW_MS = 1000;

// Drop any 'stop' record landing within STOP_DEDUP_WINDOW_MS of the immediately preceding KEPT
// 'stop' record — a duplicate delivery of the same real event. Non-stop records (out / nudged /
// spawn) pass through untouched and do NOT reset the window: a 'nudged' record written between
// two duplicate stops must not make the second stop look "far enough away" to survive.
function collapseDuplicateStops(recs) {
  let lastKeptAt = null;
  return recs.filter((r) => {
    if (r.t !== 'stop') return true;
    const t = Date.parse(r.at);
    if (lastKeptAt !== null && t - lastKeptAt < STOP_DEDUP_WINDOW_MS) return false;
    lastKeptAt = t;
    return true;
  });
}

const MAIN = '(main-loop)';

// ⚠ THE TWO ENDS OF AN EDGE DO NOT SHARE AN ID FORMAT — this cost a silent bug once already.
// A spawn's tool_response returns  "poc-spawn-shape@session-bd44b46b"
// while that same agent's own hooks report agent_id  "apoc-spawn-shape-ad9fb384ef5a7ae7".
// Correlating on the raw id therefore NEVER matches, and a registry that never matches looks
// exactly like a registry where nothing is wrong. So every record also carries a normalized
// NAME, and readers correlate on that.
function normalizeName(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let s = raw;
  const at = s.indexOf('@');            // "name@session-xxxx" -> "name"
  if (at > 0) s = s.slice(0, at);
  else {
    // Only strip the leading "a" when the WHOLE string has the agent-id shape
    // (prefix + trailing hex) — an unconditional `replace(/^a/, '')` also ate the
    // first letter of an explicit name that happens to start with "a" (e.g.
    // "archeo-disk" -> "rcheo-disk"), which silently broke registry correlation.
    const m = s.match(/^a(.+)-[0-9a-f]{12,}$/i);
    if (m) s = m[1];
  }
  return s || null;
}

function stateFile(sessionId) {
  const safe = String(sessionId || 'unknown').replace(/[^A-Za-z0-9._-]/g, '-');
  return join(STATE_DIR, `${safe}.jsonl`);
}

function readRecords(file) {
  if (!existsSync(file)) return [];
  try {
    return readFileSync(file, 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch { return []; }
}

function append(file, record) {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(record) + '\n');
}

let payload;

function skipDeliveredStop(event) {
  if (event === 'SubagentStop' || event === 'Stop' || event === 'StopFailure') {
    const agentType = typeof payload?.agent_type === 'string' ? payload.agent_type : '';
    const cwd = typeof payload?.cwd === 'string' ? payload.cwd : '';
    if (agentHasNoMessagingTool(agentType, cwd) || finalTextIsDeliveredByHarness(payload)) {
      naturalExit(0, process.stdin);
      return true;
    }
  }
  return false;
}

function recordSpawn(event, agentId, file, now) {
  // ---- 1. spawn edges. Recorded for EVERY spawner, main loop included: main launches most
  // agents, so gating this behind agent_id would miss almost every birth.
  if (event === 'PostToolUse' && SPAWN_TOOLS.has(payload?.tool_name)) {
    const resp = payload?.tool_response;
    const child = childId(resp);
    // ⚠ NEVER fall back to the raw child id here. A spawned agent that stops or speaks reports
    // itself under `agent_type` — which for an UNNAMED spawn is the subagent/leaf TYPE (e.g.
    // "general-purpose"), never the id the Agent/Task tool_response returned. normalizeName()
    // on that id produces something that LOOKS like a handle ("a2600ff39954b6472" ->
    // "2600ff39954b6472") but can never match what the child later reports under — a silent,
    // permanent correlation failure (found in production: a spawn that finished 9h earlier was
    // still reported as an open, silent ghost). So the correlatable name is the EXPLICIT name
    // only, exactly mirroring what a later 'out'/'stop' record can actually carry.
    const explicitName = payload?.tool_input?.name ?? resp?.name ?? null;
    const childName = normalizeName(explicitName);

    // ⚠ AN UNNAMED SPAWN CANNOT BE CORRELATED, AND MUST NOT BE DROPPED FOR IT.
    // A spawn made without a `name` returns no child identity, so nothing can later join it to
    // the stop record its subordinate will produce. The tempting shortcut is to skip the record
    // — and that is precisely the failure this guard exists to prevent: the registry would go
    // quiet about the very spawns it cannot follow, and a reader would see a clean board.
    // So it is recorded anyway, flagged as untrackable, and the response's shape is captured so
    // a later reader can see what identity WAS on offer rather than re-guessing.
    const untrackable = !childName;
    append(file, spawnRecord(agentId, resp, child, explicitName, childName, untrackable, now));
    naturalExit(0, process.stdin);
    return true;
  }
  return false;
}

function spawnRecord(agentId, resp, child, explicitName, childName, untrackable, now) {
  return {
      t: 'spawn',
      parent: agentId ?? MAIN,
      parentName: agentId ? normalizeName(agentId) : MAIN,
      child,
      childName,
      untrackable: untrackable || undefined,
       responseKeys: responseKeys(untrackable, resp),
      name: explicitName,
      subagentType: payload?.tool_input?.subagent_type ?? null,
       ...spawnOptions(),
      // ⚠ NAMED `effortRequested`, never `effort`. The Agent tool exposes no `effort` parameter
      // today (checked: description, prompt, subagent_type, model, name, isolation, mode) — this
      // reads null on every spawn right now, on purpose: the day the tool grows one, it is
      // captured with zero code change. A field named `effort` reading null would say "this agent
      // ran with no effort defined" — false, since real effort mostly comes from the agent
      // DEFINITION's frontmatter, not the spawn call. `effortRequested` says only what was asked
      // AT THE SPAWN CALL, which is what makes "pin model AND effort at every spawn, never a
      // silent inherit" mechanically auditable: a spawn with model/effortRequested both null in
      // the registry is now visible proof that pin discipline was skipped, not a claim to trust.
      at: now,
  };
}

function childId(resp) {
  return resp?.agent_id ?? resp?.teammate_id ?? resp?.agentId ?? null;
}

function responseKeys(untrackable, resp) {
  return untrackable && resp && typeof resp === 'object'
    ? Object.keys(resp).sort().slice(0, 20) : undefined;
}

function spawnOptions() {
  return {
    ...ownershipFields(payload.tool_input),
    model: payload?.tool_input?.model ?? null,
    effortRequested: payload?.tool_input?.effort ?? null,
    purpose: typeof payload?.tool_input?.description === 'string'
      ? payload.tool_input.description.slice(0, 160) : null,
  };
}

function recordOutbound(event, agentId, file, now) {
  // ---- 2. outbound acts: this agent made something leave its transcript.
  if (event === 'PostToolUse') {
    if (OUTBOUND_TOOLS.has(payload?.tool_name)) {
      // toolUseId is captured for a future reader that needs exact-duplicate detection on 'out'
      // records; the arc logic below only tests EXISTENCE of an 'out' record in the window, so a
      // duplicate 'out' (same double-registration) doesn't corrupt anything and needs no collapse.
      append(file, {
        t: 'out', agentId, name: normalizeName(payload?.agent_type ?? agentId),
        tool: payload.tool_name, toolUseId: payload?.tool_use_id ?? null, at: now,
      });
      recordWaiting(agentId, file, now);
    }
    naturalExit(0, process.stdin);
    return true;
  }
  return false;
}

function recordWaiting(agentId, file, now) {
  const waiting = parseWaitingFor(payload?.tool_input?.message);
  if (waiting) {
    append(file, {
      t: 'waiting', agentId, name: normalizeName(payload?.agent_type ?? agentId),
      artifact: waiting.artifact, path: waiting.path, at: now,
    });
  }
}

function checkStop(event, agentId, file, now) {
  // ---- 3. the agent is finishing. Did anything ever leave?
  if (event === 'SubagentStop' || event === 'Stop' || event === 'StopFailure') {
    append(file, {
      t: 'stop', agentId, name: normalizeName(payload?.agent_type ?? agentId), event, at: now,
    });

    // Scope the question to THIS ARC, not to the agent's whole life. "Has it ever delivered?"
    // lets an agent that reported once and then went silent on a follow-up slip through —
    // observed live, on the second instruction of a two-instruction arc. The arc boundary is
    // the previous stop; the current stop was just appended, so drop it and look back to the
    // one before.
    // Slice the arc by POSITION, never by timestamp. Records written in the same millisecond
    // share an `at`, so a time comparison drops a record that sits exactly on the boundary —
    // which made the guard nudge the same silent arc twice. Insertion order is exact; the log
    // is append-only, so index order IS chronological order.
    //
    // collapseDuplicateStops() runs FIRST, over this agent's whole history, not just the current
    // event: a duplicate 'stop' from an earlier arc left sitting in the log would otherwise still
    // count toward `stopIdx`, shifting which stop is "the previous one" for every later arc, not
    // only the one it duplicated.
    const arc = currentArc(file, agentId);

    // Delivered during this arc: nothing to say. Already nudged during this arc: say nothing
    // again — one nudge per arc is what makes a loop impossible.
    if (arc.some((r) => r.t === 'out') || arc.some((r) => r.t === 'nudged')) return naturalExit(0, process.stdin);

    append(file, {
      t: 'nudged', agentId, name: normalizeName(payload?.agent_type ?? agentId), event, at: now,
    });

    writeNudge();
    return naturalExit(2, process.stdin); // block the stop; stderr goes back to the model
  }

  return naturalExit(0, process.stdin);
}

function currentArc(file, agentId) {
  const mine = collapseDuplicateStops(readRecords(file).filter((r) => r.agentId === agentId));
  const stopIdx = mine.reduce((acc, r, i) => (r.t === 'stop' ? [...acc, i] : acc), []);
  // The last stop is the one just appended; the arc began right after the stop before it.
  return stopIdx.length >= 2 ? mine.slice(stopIdx[stopIdx.length - 2] + 1) : mine;
}

function writeNudge() {
  process.stderr.write(
      'OUTBOUND CHECK — nothing you produced has left your transcript.\n' +
      '\n' +
      'You sent no message during this arc. Your plain assistant text is delivered to\n' +
      'nobody, and a file you wrote is not a report until someone is told it exists. If you\n' +
      'have a report, a status, a decision, an escalation, a question or a finding, it has\n' +
      'not reached anyone.\n' +
      '\n' +
      'Send it now with SendMessage. If your contract also asks for a report FILE, write it\n' +
      'AND send the one line saying where it is — the file alone does not close the loop.\n' +
      'Filename caution: a sub-agent\n' +
      'cannot write a .md file whose name STARTS with report/summary/findings/analysis — the\n' +
      'harness refuses it. Put the word at the end instead: <something>-report.md\n' +
      '\n' +
      'If you genuinely had nothing to deliver, just end your turn again — this check fires\n' +
      'only once and will not stop you a second time.\n'
    );
}

function main() {
  const event = payload?.hook_event_name;
  const agentId = payload?.agent_id;          // absent => this turn belongs to the main loop
  const sessionId = payload?.session_id;
  const file = stateFile(sessionId);
  const now = new Date().toISOString();

  if (skipDeliveredStop(event)) return;
  if (recordSpawn(event, agentId, file, now)) return;
  // Everything below concerns a SUB-AGENT's own turn. The main loop's text is delivered.
  if (!agentId) return naturalExit(0, process.stdin);
  if (recordOutbound(event, agentId, file, now)) return;
  return checkStop(event, agentId, file, now);
}

readHookPayload(process.stdin, (input) => {
  payload = input;
  if (payload !== null) runFailOpenHook('wt-outbound-guard-hook.mjs', main);
});
