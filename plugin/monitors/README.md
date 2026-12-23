# Monitor Roles

Claude Code 2.1.266 was measured to accept exactly two monitor `when:` shapes:
`always` and `on-skill-invoke:<skill-name>`. The manifest has no environment-variable
condition, so it cannot express the relay role. It remains `always`: using
`on-skill-invoke:` would silently disarm a principal session that delegates without
invoking that skill, which is fail-unsafe.

A launcher that creates a relay session sets `WT_SESSION_ROLE=relay`. The value is
trimmed and case-insensitive. Any other value, including an unset marker, is the
fail-safe principal role, so principal watchers retain their existing behavior.
Each watcher exits immediately after help handling and prints this exact line:

```
<WATCHER NAME> NOT ARMED: relay session (WT_SESSION_ROLE=relay) — this session only relays; it cannot act on this watcher's events
```

Reading an environment variable is portable across the supported platforms.

## Whose silence is it

`delegated-arc-watch` sends `STALE` and `IDLE-MID-MISSION` to the main session only when nobody
closer is going to act. The parent comes from the `parentAgentId` in the agent's `.meta.json`.

| The silent agent | What happens |
|---|---|
| started by main, no background command of its own still open | main is woken |
| declared not complete, asleep on its own background command | journaled as `own-command-running`, eligible after two hours from the command's start |
| started by an agent that took part in a turn within `--stale` minutes, or is asleep in that same way | journaled as `parent-at-work`, eligible after two hours of silence |
| started by an agent not proven at work, waiting inside an `Agent` call, or missing | main is woken, and the line says so when the parent can be identified |
| just told something, or its executor lane is at work, while its silence is kept back | journaled as `answer-awaited`, eligible after two hours of silence, however many messages arrive |

Every silence kept back is judged again at each poll. A command counts as open until its notice or a
stop call appears in the agent's own transcript, and only in the current session process: a command
started before a restart proves nothing. The oldest open command decides. Its `timeout` is not used,
since the harness lets a background command run past it. Once eligible, the line names the
agent, the command and its age. Two hours bounds the hold decision, not delivery: service suppression,
the per-poll budget, unreadable evidence and suspended polling can delay or prevent a notification.

The parent's activity is read from the dates of its turns, not from the date of its file: the host
also writes bookkeeping records into the transcript of an agent that does nothing.

A silence is no longer kept back when its line was sent, when the agent works again, when the agent
declares itself complete, or, for an agent that never declared a mission, when it is recorded as
stopped or finished. A transcript that disappears is reported as `GONE`. Bookkeeping writes, a service
outage or an unreadable declaration do not cancel an established open mission. Only silences of the watch's own
session are kept back; those of other sessions, or without a session id, are sent at once. During a service outage nothing is
printed: a silence already kept back, or kept back during the outage, is reported afterwards; one that
would have been sent at once is not. A `WAITING` line is sent once the outage is over.

The list of silences kept back is in memory only. A watch that starts takes back the silences of its own
session that are within three hours of the newest one, and judges them from its first poll. The three
hours are counted from the newest silence, not from now, so a session closed for a night is covered. The
cost is one repeated line for each agent that is silent, not finished and already announced before the
restart. Older silences are not reported: one that was kept back is lost when the watch was down for
hours while the session went on. A missing declaration at restart is recoverable when the transcript
still proves an open background command; without that evidence a clean end_turn can be mistaken for
a finished mission. This is bounded recovery, not a guarantee that every unfinished agent survives a restart.

An agent waiting on its spawner still gets its `WAITING` line; while its own background command runs
or its parent is at work, the `IDLE-MID-MISSION` line only follows at the end of that proof.

## Delegated completion relay

`delegated-arc-watch` observes only its own main session transcript. `WAKE` names a raw
delegate id whose background task finished after a clean `end_turn` without a later
assistant record, with the exact `SendMessage` call: main sends it verbatim, including its
`[wt-relay ...]` marker. A background command that no subagent of this session launched is
main's own and stays silent; unattributable records produce `ARC WATCH DEGRADED`, never a
guessed target. An unresolved WAKE is announced again with backoff until its target
resumes or main acknowledges it; main's SendMessage is still a model step. Times on
WAKE lines explicitly carry the UTC `Z` suffix. A completion older than 24 hours is
never relayed, since waking an agent that late points it at stale work; the one-shot
scanner lists those as `STALE (not relayed ...)`. A delegate spawned anonymously or named
with worktree isolation self-woke in the measured majority (606 of 628 and 168 of 173 on
two installations), not every case.

The watch announces actionable WAKEs and once-only `ORPHANED BY RESTART` observations.
A background notice enqueued before the current boot or the session's parent-process
start is orphaned, whether its status is `killed` or `completed`; it never asks main to
relay to that dead agent. The watcher probes Linux `/proc/stat` `btime`, macOS
`sysctl -n kern.boottime`, or Windows CIM `LastBootUpTime` (Fast Startup shutdowns do
not reset that Windows value; restarts do). Parent start comes from `ps lstart` on
Linux/macOS and `Get-Process StartTime` on Windows. A plugin reload does not use the
watcher's own start as evidence. A wrapper parent can weaken that session boundary;
unavailable evidence stays unknown, with an explicit degraded diagnostic. Unknown boot
time produces one `ARC WATCH DEGRADED: boot time unknown (...)` per session and does not
invent a restart boundary. Historical replay ignores boundaries newer than `--at`.

Both WAKE and ORPHANED lines include an exact, absolute-path scanner command with
`--session <main-transcript> --ack <raw-agent-id>`. Paste that command to silence that
agent in this session, across watcher restarts, for at least 7 days (see the bound below). This is independent of the
spawn registry's name-keyed acknowledgement. Immutable event/acknowledgement decisions
live in `<wake-data-dir>/<session-id>.decisions/`, beside the retry throttle JSON;
`WT_DELEGATE_WAKE_DIR` overrides the default outbound registry's `delegate-wake/`.
Concurrent writers publish complete decisions atomically without overwriting each
other. Orphan claims precede output: a crash between claim and stdout can lose that
diagnostic rather than repeat it. Deleting decision storage loses those guarantees.
An orphan whose notice is older than the 24 hour relay ceiling is claimed silently:
the decision is recorded, no line is printed (the one-shot scanner lists it as `STALE`).
The decisions directory is bounded by age: each claim first deletes decision files older
than `DECISION_MAX_AGE_MS` (7 days, `plugin/bin/lib/host/delegate-wake-decisions.mjs`).
That is safe because the bound exceeds the relay ceiling: a notice an expired decision
covered is past the ceiling, so an orphan is claimed silently again and a stale wake is
never relayed. An acknowledgement and the once-only boot diagnostic lapse once older than
that bound, at the next claim that prunes them (so they last at least 7 days, sometimes longer).
`--ack` accepts a raw agent id only; anything else prints `not a raw agent id: <input>`
on stderr and exits 2, recording nothing.

Whether a nested delegate's parent received its completion
notice is inferred from missing records, and that inference did not survive real
transcripts, so `FORWARD` candidates are not announced: `wt-delegate-wake-scan.mjs` lists
them as `FORWARD (unverified)` diagnostics whose precision is unmeasured.

Declared `WAITING-FOR` entries remain in the registry even after a clean stop. The
heartbeat lists unresolved waits declared in the last 24 hours; the one-shot
`wt-spawn-registry-scan.mjs` lists all unresolved waits. A transcript-confirmed next
turn clears them. Detached work has no harness completion event, so a file appearing
does not prove it is finished.
The one-shot `wt-delegate-wake-scan.mjs --session <main transcript> [--at <iso>]`
replays the same attribution and can append transcript-confirmed `resumed` transitions
with `--write-resumed` (using `WT_OUTBOUND_GUARD_DIR` when set).
Replay reads acknowledgements but does not consume the watcher's once-only orphan
announcements. Both CLIs accept `--boot-at <iso|unknown>` and
`--session-started-at <iso|unknown>` to inject measured boundaries for replay or fixtures.
The scanner leaves session start unknown unless supplied: its invoking shell is not
the monitored session. The persistent watcher probes its own parent once at startup.

## Prompt-cache keepalive

`cache-keepalive` is registered with `when: always` and is **on by default**. Set
`WT_CACHE_KEEPALIVE_ENABLED=false` before starting a session to disable it. It emits a one-word-reply
request only after the session transcript shows no real model call for 50 minutes on a `claude-*`
model or 25 minutes on a `gpt-*` model. Synthetic zero-usage assistant records do not reset that
clock. Unrecognised model names never wake.

The thresholds are overridden by `WT_CACHE_KEEPALIVE_ANTHROPIC_MINUTES` and
`WT_CACHE_KEEPALIVE_OPENAI_MINUTES`. `WT_CACHE_KEEPALIVE_MAX_REFRESHES` caps consecutive refresh
attempts without intervening real work (default 10), and `WT_CACHE_KEEPALIVE_POLL_SECONDS` changes
the 60-second poll. `WT_CACHE_KEEPALIVE_JOURNAL_DIR` relocates the per-session state and JSONL audit
journal from `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/cache-keepalive/`.

A due wake yields to native idle compaction when compaction is enabled, the latest real call's
context (input + cache-read + cache-creation tokens, without rounding) meets the effective floor,
and a one-hour cache write is known. This gate is model-independent. It journals `skip` with
reason `native idle compaction applies` once per idle period, retaining that decision across
restarts and transient transcript read errors. The floor defaults to 200000.
`CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS` accepts positive integers in plain digits; invalid values
use the default, and values below 100000 are clamped up to 100000.

The monitor reads its own environment first for that floor and `DISABLE_AUTO_COMPACT`, resolving
missing keys separately through settings `env` blocks. Only the literal strings `1` and `true`
count as a set `DISABLE_AUTO_COMPACT` switch. The independent scalar `idleCompaction` key follows
managed settings, `.claude/settings.local.json`, `.claude/settings.json`, then user `settings.json`
precedence; `false` disables the size gate. Confirmed missing files use vendor defaults;
unreadable files, malformed JSON, non-object settings, and dangling policy links leave unresolved
values unknown. Unknown eligibility inputs keep the native gate inactive. Plugin monitors run
only in interactive CLI sessions, never in noninteractive `-p` mode; SDK entrypoints `sdk-cli`,
`sdk-ts`, and `sdk-py` remain extra exclusions. See the vendor [plugins reference](https://code.claude.com/docs/en/plugins-reference#monitors),
[idleCompaction reference](https://code.claude.com/docs/en/settings-reference#idlecompaction)
and [environment variables](https://code.claude.com/docs/en/env-vars).

Native compaction also requires feature-flag fetching. `DISABLE_GROWTHBOOK` and `DO_NOT_TRACK`
block it at `1` or `true`, but not `0` or `false`. Any non-empty `DISABLE_TELEMETRY` or
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` blocks it, including `0` and `false`.
`CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`,
`CLAUDE_CODE_USE_ANTHROPIC_AWS`, and `CLAUDE_CODE_USE_MANTLE` block fetching at `1` or `true`
unless `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST` is set. Undocumented boolean values leave
eligibility unknown. These keys use the same per-key environment/settings precedence as the
floor. Claude apps gateway sessions have no documented signal available to this monitor.

Cache freshness is separate from attempt cadence. Cadence still uses the latest real-call or
wake timestamp; freshness uses real calls and confirmed `refreshed` outcomes only. A due wake
is skipped with `prompt cache freshness expired` after 60 minutes with one-hour-write evidence,
or after five minutes with five-minute-only evidence. Within the latest real call's model,
retained one-hour evidence wins over five-minute writes; evidence from another model is discarded.
Legacy evidence without a model key belongs to the latest model. Unknown TTL or an unknown
latest real-call timestamp preserves the existing wake behavior; a later timestamped call
restores normal expiry. A threshold below
five minutes can refresh before a five-minute cache expires. These checks cover stale startup
and sleep/resume. Synthetic `uncallable` outcomes do not renew freshness. A `pendingWake` older
than one threshold period without an outcome is journaled `unresolved` and cleared; another
attempt is possible only when the remaining gates allow it.

State stores the latest real context and writer evidence for each known TTL with call-id/time
provenance and the model to which it belongs. Discovery scans the transcript in bounded chunks.
Initial discovery and legacy backfill search older writers for the latest model. Normal polls
collect all streamed records for the saved stop ID and newer calls, including interleaved writer
records, without counting rewritten stop-id usage as new work. Unrelated older calls do not
repopulate incremental evidence. Usage fields must be finite numbers; TTL counters must also be
positive. Journal `usage` retains its four fields; `cacheTtl` is a separate
outcome field. File-based managed locations are Linux `/etc/claude-code`, macOS
`/Library/Application Support/ClaudeCode`, and Windows `%ProgramFiles%/ClaudeCode`.
Launch-only settings, managed drop-ins, registry/MDM, and server-delivered policy are not resolved
by this monitor. Actual native feature-flag delivery and the effect of warm turns on the native
idle timer remain unmeasured here.

The monitor resolves the current transcript as
`${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/<absolute-project-slug>/<CLAUDE_CODE_SESSION_ID>.jsonl`
and scans backward in 64 KiB chunks rather than loading the file. A missing or unreadable transcript
is journaled and retried; it never produces a wake or terminates the monitor set.

## Lane owner and orphan watch

`lane-orphan-watch` is registered with `when: always`. It reports still-running lanes after 10
minutes without a worktree write (`lane_stall_minutes` or `WT_LANE_STALL_MINUTES`) and reports each
launcher decision point with evidence; neither condition kills live work. Attributable decision,
stall, and `would-clean` notices are restricted to the recorded owning session; unattributable
warnings remain project-scoped. The default `lane_orphan_cleanup=observe` (env fallback
`WT_LANE_ORPHAN_CLEANUP`) journals `would-clean` and signals nothing. Each `stalled` and `would-clean`
event carries its supervision `runId`; promotion audits count distinct runId episodes, not repeated
sweeps of one episode. Promote to `enforce` only after at least 100 distinct audited episodes show
zero live victims. Enforcement requires an exact attributed child,
an `exited` or `abandoned` supervision record, a gone launcher, and immediate argv/cwd identity
verification. Codex brokers are only `broker-observed`: broker idleness detection is not implemented.
Unattributed warnings are project-root scoped and never killed.

The append-only version-1 JSONL journal is
`<plugin-data-dir>/lane-supervisor/lane-supervisor.jsonl`; path resolution follows
`plugin/bin/lib/plugin-data-dir.mjs`. Session-owned events are delivered on monitor stdout. A pilot
also receives its lane result synchronously from the lifecycle result.

Completion notices scan the machine-wide lane host state, independently of the project root.
`LANE exited: owner=... worktree=... runId=... state=... exit=... at=... report=<path> present`
wakes the recorded owning session for both session- and pilot-owned lanes, including exits while
the watcher was stopped. Terminal records and nonterminal records with both processes classified
gone qualify; unknown process identity does not. Missing exit codes or exit times render as `unknown`.
An unset or invalid `CLAUDE_CODE_SESSION_ID` disables completion notices with a stderr diagnostic.

The report field comes from the shared lane report resolver (`plugin/bin/lib/host/lane-report.mjs`), which
`wt-lane-wait.mjs` and `wt-lane.mjs integrate` also use. Only files modified since the run started count,
less 2 s for coarse file-system timestamps. The start is the record's `launchedAt`, else the time in a
`<pid>-<ms>` runId; with neither, no cutoff applies. A fresh `.lane/report.md` wins, else the newest
`.lane/*report*.md` (case-insensitive, regular files only, no dotfiles). Without one the field reads
`report=none found among .lane/report.md, .lane/*report*.md`, followed by `(older: <path>)` when a report
from before the start exists; `report=unknown: ...` means `.lane` could not be read.

Announced run IDs persist in `wt-lane-exit-notices/<session-id>.json` beside the lane host state root,
independently of the plugin/config directory. The archive retains 24 hours and at most 10,000 entries;
an eviction watermark prevents capped entries from being announced again. Each archive write removes
other sessions' regular archive files untouched for more than seven days, preserving archives for
sessions resumed within a week. Old supervision directories and individual records are skipped by
modification time before records are read. Unreadable or vanished records and unlistable directories
are skipped independently, with one stderr diagnostic per path during the watcher's lifetime.
On first use, or after a corrupt archive, existing completions are
recorded silently and one `LANE exit-watch baseline: <n> finished lanes recorded, not announced` line
is emitted. Later restarts deliver newly finished lanes once after successful persistence. Completion
lines are printed before the archive write: an interruption or failed write can cause a retry duplicate,
rather than marking an unprinted notice as announced. Completion-scan failures are reported
once on stderr and do not interrupt the existing owner/orphan sweep.

The adopt `scripts` set also installs `wt-arc-watch.mjs` and `wt-quota-watch.mjs` as
thin launchers in `<configDir>/scripts/`. They resolve the installed plugin on each start,
so watcher bodies and libraries update together. On POSIX with `process.execve`, the shim
keeps the same pid; older Node versions and Windows use a signal-forwarding child process.
A missing plugin or executable is reported synchronously on monitor stdout and stderr,
with exit 2. Check these copies with `--set scripts --check --global --fail-on-drift`;
SessionStart also reports stale, edited, hand-authored, and target-missing copies.

Supervision uses one host-owned `<lane-host-state-root>/<hash>/supervision[-<slot>]/<runId>.json`
record per run and an atomic `current.json` pointer in the same directory. The root is resolved by
`laneHostStateRoot()` (with `WT_LANE_HOST_STATE` available outside the lane sandbox).
Worker and child liveness is classified centrally from each
recorded pid+argv identity; unavailable identity evidence is `unknown`, never dead. The launcher
refuses another lane while the current answer is live, decision-needed, orphaned, or unknown. Only an
unknown record beyond its recorded hard bound may be superseded. Control ownership is an accident guard, not authentication.
Session and pilot timeout decisions are `extend` or `abandon`. To relaunch from the worktree's current
state, run `node plugin/bin/wt-lane-control.mjs --dir <worktree> --decision abandon`, then start a fresh
lane on that worktree with `node <configDir>/scripts/wt-lane.mjs --dir <worktree> --model
<provider/model> --brief <file>`; the worktree files are retained.

The journal rotates at 10 MiB and keeps one previous file. A notice is emitted even if its journal
write fails; journal failures are reported once per failing streak and retried. Linux provides the full watcher/control contract; other platforms
receive one availability notice per session. Detached grandchildren that call `setsid` escape the
launcher's process group and cannot be reached by group cleanup.
