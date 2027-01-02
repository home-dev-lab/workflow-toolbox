# Changelog

All notable changes to the `workflow-toolbox` Claude Code plugin are documented in this
file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

- Windows: let a timed-out process listing use the remaining cleanup retry allowance in one attempt, allowing slow PowerShell discovery to finish while retaining failed-read diagnostics.
- Windows: canonicalize shared-repository keys with native realpaths and case folding so worktree sweep reads each shared registry and reachable-object set once.
- General rules describe the user's own response channel rather than assuming a particular chat service.
  Set `chat_tool_prefix` to comma-separated MCP prefixes, including trailing `__` (for example,
  `mcp__team_chat__,mcp__plugin_team_chat__`), to enable chat-specific authorization guidance
  and chat recognition.
  `narrative_people` accepts comma- or newline-separated names; date checks remain active when empty.
  SDK roles load a context service only when `context_plugin_root` names its installed directory.
  `chat_broker_package` optionally identifies that service's chat broker in the running-work pane.
  All four settings default to empty. In the secret guard, the separate `chatToolPrefix` setting
  accepts the same comma form and enables message-body redaction for the configured `speak` tools.
  Until filled, chat recognition, message-body redaction and SDK roles' context service are inactive;
  raw secret-bearing MCP inputs are still refused. The wave preparer keeps its closed tool list: give it
  the chat messages it needs in its prompt.

- Claude executor roles reject non-Claude profile remaps before launch, report effective models and their sources, and share harness aliases with cost attribution (including Fable).
- Second opinions require the provider's terminal event and a non-empty answer; completed answers release lingering companion trees after two seconds of stdout silence.
- The TypeScript language-server wrapper exits within one second after its backend settles even if the client stops reading output, with a named drain-timeout diagnostic.
- Artifact-server status distinguishes an unreachable health endpoint from a confirmed process exit, showing unverified recorded state under an explicit unknown verdict.
- Linux resource sampling includes memory retained by surviving threads after a process's leading thread exits; incomplete status records remain unknown.
- Legacy plugin state is published without replacing concurrent canonical files; conflicting or cross-device state is retained for reconciliation.
- Lane launch checks dependency visibility in the actual sandbox namespace and names an offline install remedy for hidden linked installs.

- A card pilot now reads the quota pace before each agent it starts: under "slow down" it finishes its card with only the
  agents the next step needs, and under "take more work" it starts independent steps together.
- A lane you launch from your main session with `--launcher-agent main` now tells you as soon as it ends, instead of two
  minutes later with "launcher state unknown".
- On Windows, a process listing that times out is now tried again instead of leaving a cleanup undone. This covers the
  cleanup after a second opinion and the lane watcher's sweeps. Every listing keeps its full 5-second first attempt;
  `WT_PROCESS_CLEANUP_TIMEOUT_MS` (default 15000) sets the extra time that one cleanup, or one sweep, may spend on
  further attempts. A value that is not a positive number is replaced by the default, with one warning line.

- The process-listing guard no longer reports harmless commands: `ps` with a written-out field list that leaves out process
  arguments (`ps -eo pid,etime,comm`, `ps -o etime= -p $pid`), any `pgrep` without `-a` or `-l`, and text sent to a program
  or a script file through a heredoc. Listings that print arguments are still reported, wherever they run in the line.
- The reminder about similar earlier cards now shows only when a command really starts a run. A command that only names
  the launcher, in a search, a file read or a quoted text, no longer triggers it.
- Six more hooks end by themselves once their answer is written, instead of cutting the process short: a long answer
  always arrives whole, and a hook no longer hangs when its input stays open.
- Config-context and live-config hooks, model help, lane consent, answer extraction, and lesson harvesting now end naturally so pending output can drain. Added a regression check for new bare process exits and slow-pipe coverage for the shared natural-exit helper.
- The batch bridge to opencode, the session heartbeat hook, the wake channel and the report check now end naturally, so a slow reader gets their whole answer; the heartbeat hook no longer waits for its input to be closed.
- Artifact report pages allow local audio and video, serving MP3, WAV, MP4, and WebM with media types and streamed byte ranges for seeking; isolated rich pages permit embedded data media only.

- A plugin command loaded by `node -e` or `node -p` no longer takes itself for the program and runs: only a file started
  directly does.
- Five hooks no longer load a whole session transcript to read its end or search it: on a transcript of more than 600 MB they
  stopped with an error, or used about 750 MB of memory; they now use under 140 MB.
- Both publish guards now recognize package-manager options before `publish`, including recursive and filtered workspace releases.
- Added an effort setting for each shipped agent, with defaults matching its header and an environment fallback. Non-default settings apply to Agent-tool starts while preserving explicit per-call effort; invalid values warn and leave the call unchanged. Requires Claude Code 2.1.292 or later; `CLAUDE_CODE_EFFORT_LEVEL` still takes precedence.

- "What is running" shows what a finished test left behind as a dimmed "test leftover" row, with its age and number of
  processes: a process from a test's temporary folder, one given a path in a test folder that was removed, or a test
  runner whose temporary folder was deleted, with no parent left and older than one hour. A test runner in a project
  folder is still shown as running. The row belongs to no project, so it shows under all projects only, unless the
  process works in a project folder. The option `testLeftoverLabel` changes the wording.
- The changed-code quality check that `wt-lane integrate` runs keeps the new optional complexity scale off in a project
  that has no `toolkit/package.json`, so a lane accepted before is still accepted.
- The adopted `pilot-orchestrator` now runs without the CLAUDE.md and rules prefix (`omitClaudeMd: true`), as the
  `pilot` already does, which keeps each of its calls smaller. Its definition carries what it no longer inherits: it
  reads the project's instruction files and the rules that apply to the wave at intake (in its start directory, each
  parent, and the main checkout of each work repo), leaves merging, pushing and publishing to the main session (its
  spawn brief can open the push of a named work branch, or the merge into a named integration branch), never starts a
  conversation with the user but answers one who writes to it, and acts only on a permission the user gave the main
  session. If you relied on a user-level rule to steer a wave, put it in the spawn brief or in
  `.claude/pilot-project.md`; the `pilot-wave` skill now reminds you to. Repeated passages were condensed. Re-adopt the
  agents to get it.
- A Bash command now starts far fewer programs. Twenty-four of the plugin's Bash hooks first look for the words they
  react to (`push`, `commit`, `vitest`...) with a short shell script, and start only when one of them is there, also
  when quotes, a backslash or a line continuation cut it. What each hook refuses or says is unchanged. A gate that
  is missing, damaged or unable to decide starts the hook. The guards on file removal, on discarding changes and on
  secrets still start on every command.

### Changed

- The pilot now has an independent read-only reader challenge blocking review findings before fixes, preserves evidence for disproved findings, and reports blocking, disproved and standing counts; clear reviews, test-or-text-only fix rounds and already-targeted small follow-ups skip the extra reader.

### Fixed

- Allow named assistants without isolation when experimental agent teams are off; clarify teams-on guidance and add marketing, recruitment, and accounts workflow examples.
- On Windows, the suite lock no longer takes two different section folders for the same one when their file ids
  round to the same number. It compares the full ids, and an id of 0 never authorizes removing a folder.
- The toolkit's development dependencies no longer include the vulnerable releases of `vite`, `cross-spawn`, `minimatch` and `hono`.
- Linux process readers consistently recognize zombie and dead states (`Z`, `X`, `x`) as ended,
  including lane supervision, helper watchdogs, process censuses and resource sampling.
- The two end-of-turn hooks no longer walk every report and worktree at each turn. Each looks for under a second,
  keeps its place per folder for the whole project, and goes on from there at the next turn, whichever session ends
  it. On a project with thousands of folders the lesson hook was stopped at its time limit every turn and showed
  nothing; it now answers in under a second. A look that has not seen every folder in one turn says so instead of
  reporting that nothing runs, a running lane's log is checked every turn, and a report moved into place with an
  older date is shown once.
- Artifact links now text-scan UTF-8 `.html`/`.htm` targets (including symlink targets) for executable
  scripts, inline modules and `on...=` handlers blocked by the served policy. Refusals explain the
  blank content or dead controls and suggest a suitable first-line mode marker. Scripts with an
  absolute address, including `//host/x.js`, must be embedded; pages already allowing inline scripts
  receive only that advice. Read failures include the system error code. `url --allow-locked`
  explicitly prints the link anyway and accepts `--help`. Data scripts, comments, escaped text,
  script-like text inside `style`/`textarea`/`title`, and non-HTML targets do not trigger the script
  check. This remains a text scan, not a full HTML parser; serving policies and modes are unchanged.
- `wt-rules-on-demand`: a rule with `serving: serve` in its frontmatter is given beside the tool's result instead of
  refusing the call. An invalid value is ignored and named in a warning.
- `wt-rules-on-demand`: rules on trial are no longer blocked when a disk is renumbered.

- The unquoted-glob guard no longer refuses a command it can correct with certainty. `grep -rn foo src
  --include=*.mjs` now runs with `'--include=*.mjs'` in quotes, after the usual permission check, and the
  model is told in one line what was quoted. A word with a variable, a brace expansion or a quote, a word
  inside `$(...)`, and any syntax the guard does not model are refused as before. A Monitor
  command is still refused, never corrected. The guard journal records these corrections with the decision
  `corrected`, and `wt-guard-journal-scan` counts them in a column of their own.
- Worktree sweep runs start with the entries not yet tried, then those tried longest ago (an unfinished scan counts as a try), reread every verdict, and avoid repeated shared-repository reads; session starts continue to use detached scans.
- The quota watch of a token session no longer saves that account's usage as the usage of the profile's saved login,
  which other sessions of the profile could then show for up to 5 minutes. It files a reading by what the quota probe
  states about it (`cacheKey`, else `readVia` with `readKey`), and refuses a saved reading that states another
  account's cache. A probe of your own that states neither behaves as before. The watch also no longer uses a saved reading older than its own latest live one, which could announce crossings of a window that had already reset.
- The quota watch no longer reports a saved figure measured on another account. A figure saved under the login while it
  was measured with a token, or on another login, looked like a sudden drop or a crossed threshold of your own account.
  The watch now goes by the account the saved reading says it was measured on (`identity`), whether its figure is lower
  or higher than yours, and measures live instead. It no longer saves such a reading under the login either.
- The count of files watched by the TypeScript language server no longer fails as a whole when the server
  closes one of its handles while the count is running: that handle counts for nothing, the others are kept.
- `wt-rules-on-demand`: sub-agents that start together share one reading of the rule files instead of each reading all of them, and version-control folders inside a rules folder are no longer searched. An edited rule still reaches the next sub-agent, unless the edit keeps both the size and the time of the file: `touch` it then.
- `wt-rules-on-demand`: a tool call no longer runs without its rules because it waited for another call. All such waits of one call now share one limit of 6 seconds, below the time the host gives a hook, and the call then goes on alone. A rule sent with a call that was interrupted no longer counts as served: the next matching call gets it.
- `wt-rules-on-demand`: a rule file that changes while it is being read is read again for the next agent, a call that cannot know whether a compaction erased its rules loads them again before it serves them, and a search waiting for the language-server scan uses the scan it waited for.
- The second-opinion command no longer refuses `--out and --request name the same file` for two
  different files. It compared file ids as ordinary numbers, and a Windows file id is 64 bits, so two
  ids could round to the same value. Ids are now compared in full, and an id of 0, which some Windows
  file systems report, no longer counts as a match.
- The model-fallback hook no longer rereads the whole session transcript at every agent stop. The
  stored progress of a long session outgrew its size limit and was dropped each time, so a session
  of several gigabytes cost minutes of processor time per stop and the hook was cut off before it
  could warn. One call now reads for at most 12 seconds, saves how far it got, and the next one
  continues from there; once caught up, a call reads only the new lines. A very long line is no
  longer copied once per chunk. While a very large session is still being read for the first time,
  agents that start or stop are not checked: nothing is shown, and each one adds a `time-limit`
  line to the guard journal.
- The model-fallback hook no longer loses its stored progress to one malformed transcript record.
- The delegated-arc watch no longer wakes the main session for a silence that somebody closer will
  handle. An agent declared not complete and asleep on its own background command, and a sub-agent
  whose parent recently took part in a turn or is asleep in that way, go to the skip journal
  (`own-command-running`, `parent-at-work`) and are judged again at every poll. Neither is kept back
  for more than two hours; the line sent for a command without news of its end names the agent, the
  command and its age. Without a proof the line is sent at once, and says which parent is not proven at
  work when there is one. A service outage or a liveness record that cannot be read for a moment does
  not lose a silence kept back. A watch that starts judges again its session's silences of the last
  three hours of activity; the line of an agent that has not finished can appear once more after a
  restart, and an older silence is not reported.
  After a restart, an agent whose declaration is missing is still followed when its transcript shows a
  command still open, and a silent transcript that becomes visible late is treated as part of the start.
  The two hours limit how long a line is held back, not when it is delivered.
- A `WAITING-ON-SPAWNER` line refused by the limit of 20 lines per poll, or by a service outage, is
  sent at a later poll instead of being lost.
- A silence line refused by the watch's own limit of 20 lines per poll is sent at a later poll
  instead of being lost.
- The process-listing guard always detects BSD environment output and rejects full-command
  formats when another selector widens a one-PID query. Combined `-fp` queries for one literal
  PID and default-format `ps -p $$` queries stay silent; bare process-word mentions are
  accounted for separately from full-listing detections.
- The process-listing guard checks parsed invocations rather than mentions in quoted arguments or
  data heredocs, follows common wrappers and shell bodies, and distinguishes option values and
  single-PID queries from full listings. Enforcement requires `WT_PGREP_GUARD_MODE=enforce`;
  its default remains a warning. Ordinary commands no longer inflate the journal, and tokenizer
  failures use a journaled warning fallback even for fail-closed SDK callers.
- The lane launcher's `--dir` check no longer accepts a Git child that printed `true` but then
  timed out, was killed or exited non-zero: only a clean exit with status 0 confirms a work tree,
  and the failure prints the usual "not inside a git work tree" remedy.

### Added

- The session-start check, and every agents check or install run from a project, now say when a project copy of a pilot definition is started instead of the copy installed for the whole profile, with both files and both versions. Before, an old project copy could stay in use while the check reported nothing.
- One copy of the pilot and orchestrator definitions can serve every project of a profile. What belongs to one project goes in `<project>/.claude/pilot-project.md`, which both agents read when it exists; a project without one needs nothing.
- The effort of a pilot, of a hard pilot and of an orchestrator is now a setting used at spawn, with a default, like their models: `WT_PILOT_VARIANT` (medium), `WT_PILOT_HARD_VARIANT` (high) and `WT_ORCHESTRATOR_VARIANT` (medium). `wt-pilot-models` prints them after the three model lines, and the pilot-wave skill passes them. The orchestrator's default was high in the setting and medium in its definition; both now say medium.
- Ship an existing-tools-first rule for planning and plan critics, an `## Existing tools`
  plan section, and a critic truth check without adding a mechanical plan-shape refusal.

- Lane suite-lock brokers support an optional external light admitter with a
  versioned stdin/stdout protocol, bounded resource holds and per-broker journals;
  missing configuration and non-admissions retain the existing queue path. A
  failed journal append disables the light admitter for the rest of the process,
  and a cancelled pending admission sends the admitter process TERM, then KILL.

### Changed

- The pilot orchestrator now sizes its pilot count by the quota pace verdict around a `PILOT-CAP` base cap: no new pilot under slow down, one above the cap under take more work, and an unknown verdict never adds one
- The act-bound half of the ground-truth rule is now seven files, one per act (reading a gate,
  merging, measuring a running process, delegating, editing, reading a hosted platform, shipping).
  Where an on-demand engine serves the rules, an ordinary edit is no longer refused once to deliver
  all nine subjects: it receives one short text beside its result. A merge, a publish and a release
  are now refused once, so that their text is read before the act. No sentence was removed. After the
  update, `adopt --install` refreshes the unedited copies and writes the six new files.
- The act-bound half of `wt-sdlc` now arrives beside the first edit instead of refusing it. It still
  refuses once before an agent spawn, a review skill, a review file or an external lane.
- A pilot orchestrator wakes itself with its own bounded background wait on the reports it expects, instead of asking the main session to watch and ping it, and the pilot-wave skill no longer tells the main session to watch too: whoever started the work waits for it. Each round of a card has its own report name, so an old report cannot end a wait. Both definitions also carry the duties they need when no rule file is loaded, the message sent after a session restart, and an order to report a guard refusal instead of working around it.
- workflow-composer references: api-reference, capability-needs, model-and-agent-routing and observer-definitions now match the current code (bridge default models, required probes, verify-wrapper model precedence, guard fail-open scope, capability refusal for a required need, observer definitionFile resolution)
- The wave lifecycle `decide` tool now writes `decision.json` (through a uniquely named temporary file and a rename)
  before it marks the card decided. A failed write returns a refusal and leaves the card judging, so the same call can
  be retried once the cause is repaired; previously the card was left decided with no decision file and every retry was refused.
- Finished lane host directories can now be archived with `node plugin/bin/wt-lane-prune.mjs`
  (`--dry-run` reports counts and examples). Archiving requires that the lane's worktree is gone,
  at least 24 hours without changes, fully readable state, no launch lock, and proof that every recorded
  worker and child is gone by PID and start time. Any doubt keeps the directory; a real run refuses to
  start inside a lane sandbox.
- wt-tsls always installs its native watch cap, refuses startup only when that cap cannot be installed, and skips nested TypeScript below 5.
  Its preload now safely rolls back only its own changes and confirms compiler sharing during entry execution, including preserved symlink entries.
- The pilot template and the wt-implementer agents now set autoCompactWindow: 250000, so these sub-agents compact at about 217k tokens of context instead of inheriting the session's window (the key requires Claude Code 2.1.296 or later)
- Unmarked HTML pages from the artifact server no longer block Orca's annotation tool: they are served with `sandbox allow-scripts` and `script-src 'none'`, so the browser's injected script can run while page scripts, inline handlers and `javascript:` URLs stay blocked and the page keeps its opaque origin. Scripting enabled for the document also lets a meta refresh navigate on its own and hides `<noscript>` content. Rich, annotatable, interactive and non-HTML policies are unchanged.

## [0.206.0] - 2026-12-15

### Added

- Gate and suite-lock wrappers route completion to `WT_LAUNCHER_AGENT` through the durable
  launcher event channel, using the final wrapper exit code. Nested commands do not inherit
  the recipient; attributed gates also write `.final-exit` beside the child `.exit` artifact.

### Changed

- Declare the configurable-model default migrations: verifier first attempt and retry move
  from `openai/gpt-6-sol` to `openai/gpt-6.1-sol`; observer and envelope interception move
  from retired `openai/gpt-5.4` to `openai/gpt-6-luna`; the directory-spelling probe moves
  from retired `openai/gpt-5` to the envelope default, `openai/gpt-6-luna`.
- Astra defaults move from `gpt-6-astra` to `gpt-6.3-astra` for second opinions, and from
  `openai/gpt-6-astra` to `openai/gpt-6.3-astra` for executor review, refutation, and hard
  critic roles. The default lane allow-list adds `openai/gpt-6.3-astra` while retaining
  previously allowed explicit model selections. Implementation remains on `openai/gpt-6.1-sol`.

### Fixed

- Second opinion on Windows: a request naming a drive-letter (`C:\...`), UNC (`\\server\share`) or
  backslash path is now recognised, so an input missing from the snapshot is refused with
  `SNAPSHOT_REQUEST_PATH` instead of being let through or refused later as a containment error.
- Envelope retries preserve an explicit `--fallback-model` when a repeated trailing flag
  has no value; the configured fallback applies only when no value was supplied.
- GitHub dispatchers retain the push URL's full `github.com/owner/repo` target and reject conflicting `GH_HOST` values. Cost checks include default-branch `workflow_run` workflows. Dispatches carry a unique `wt_dispatch_id` input rendered as the run name, reject malformed run lists, and revalidate every JSON run-view identity before using it.
- GitHub workflow dispatchers refuse to push when the repository the push URL reaches is unreadable or not public, or when any workflow file of the pushed commit uses a paid or unresolved runner label; the lane integration checks visibility before merging. A newer dispatch cancels only identified older active runs of the same workflow on the exact same branch, and a failed cancellation is reported without failing the new run.
- The machine suite lock's holder publication no longer grants twice. An acquirer suspended
  between creating `holder.json` and writing it now writes through the descriptor that created the
  file, reads its holder back, and takes the lock only if it is still the published one. Otherwise,
  or when closing the file failed, the publication stays pending: it is adopted while its `lock.d`
  is the lock, or once a put-back makes it the lock again, and removed when the acquirer stops
  waiting. That removal is retried while the
  lock section is busy, a lock directory is still set aside, moving `lock.d` aside stays busy, or a
  transient `EPERM`, `EACCES` or `EBUSY` occurs; new attempts start for up to three seconds, and one
  attempt can run longer while a put-back waits. At that bound, or on any other error, a final line
  says that the unconfirmed publication may remain. The holder is now serialised before its file is created.
  On a write error the acquirer only empties and closes its own file through the descriptor that
  created it; it never removes `holder.json` by name, because by the time it would, a waiter may
  have reclaimed that `lock.d` and published its own holder there. It then removes `lock.d` only
  while it is empty, which at worst costs another acquirer one attempt. The emptied file therefore
  always stays, and the queue waits up to the one-minute bound for a half-created `lock.d`, after
  which the head waiter reclaims it: a delay of up to a minute, never a second grant.
  The fix covers acquirers' holder publication; the reservation fence and the static semaphore root
  fence still write `holder.json` without the read-back.
- On Windows, a live holder older than `--stale-s` is no longer reclaimed on age alone: the waiter
  reads the process table and reclaims only when the holder's PID now names a process created more
  than five seconds after the holder recorded itself (the tolerance absorbs clock differences).
  `status` no longer reports such a holder as stale, and `release` without `--force` no longer
  removes it. Waiters from older releases still reclaim by age on Windows.
- Lane integration on Windows no longer fails to remove its own certification checkout when the temp
  directory is reached through an 8.3 short path (the checkout path is now canonicalized before Git
  registers it).

### Quality

Against 0.205.0's figures:

- ESLint warnings rose from 629 to 638.
- Knip issues fell from 189 to 185.
- Cyclomatic complexity (82), cognitive complexity (99) and the longest function (284 lines) are unchanged.
- Coverage lines rose from 84.91 % to 85.09 %, branches from 76.81 % to 77.05 % and statements from 82.99 % to 83.36 %; functions fell from 87.89 % to 87.27 %.

| Judge | Total before -> after | Delta | Touched files before -> after | Resorbed files |
|---|---:|---:|---:|---|
| Cyclomatic complexity | 126 -> 82 | -44 | 51 -> - | - |
| Cognitive complexity | 268 -> 99 | -169 | - -> - | - |
| Biggest file (lines) | 2719 -> 2655 | -64 | 567 -> 703 | - |
| Longest function (lines) | 700 -> 284 | -416 | - -> - | - |
| Max depth | 7 -> 7 | 0 | - -> - | - |
| Max params | 7 -> 7 | 0 | 7 -> 7 | - |
| ESLint warnings | 684 -> 638 | -46 | - -> - | - |
| Duplication % | 2.432415513803064 -> 1.7466842884752043 | -0.69 | 80 -> - | - |
| Knip issues | 196 -> 185 | -11 | 3 -> 4 | - |
| Dependency cycles | 2 -> 2 | 0 | - -> - | - |
| Coverage lines % | 78.61 -> 85.09 | +6.48 | - -> - | - |
| Coverage branches % | 69.76 -> 77.05 | +7.29 | - -> - | - |
| Coverage functions % | 80.86 -> 87.27 | +6.41 | - -> - | - |
| Coverage statements % | 76.5 -> 83.36 | +6.86 | - -> - | - |

## [0.205.0] - 2026-12-11

### Added

- wave-preparer agent: a read-only check of candidate cards before an orchestrator wave. It returns READY, FIX-FIRST or DROP per card, and marks each of its ten checks done, not done or impossible with evidence, so a READY that rests on an unrun check shows as 'READY (unverified: ...)'. wt-wave-facts.mjs gathers the deterministic facts it reads (board state, labels, Depends-on, definition of done, comment completeness, commit, path and symbol references, ownership, overlaps) from a board export or a live board, read-only.

- `wt-lane` now stops a lane whose model relay refuses every request with HTTP 429, instead of
  letting it retry until its timeout. After three complete refusals with no upload byte still
  queued, the lane exits with code 123 and writes a receipt naming the refusals it saw. A 200
  response, a reject sent before the request body was read, or an upload still in flight keeps
  the lane running. The observed model helper no longer inherits `NODE_DEBUG`,
  `NODE_DEBUG_NATIVE` or `NODE_OPTIONS` from its parent.

### Changed

- The always-loaded delegation ladder keeps decision-time directives and points to its at-act companions for envelope costs, routing examples and fence expiry/lifting procedures. Existing directive sentences move verbatim.
- In a project-scoped view, the pane no longer shows the suite-lock holder line from another
  project. A liveness record without a worktree is shown only when a lifecycle, lane or spawn
  record ties it to the project.
- The lane orphan watcher no longer burns CPU scanning historical host directories for every
  worktree and supervision slot. Sweeps read host state without creating directories and reuse
  unchanged record contents. Deleted registered worktrees no longer abort the remaining orphan
  scan.

### Fixed

- The lane brief gate check accepts commands outside the known gate families when declared in a `sh`, `bash`, `shell`, `zsh` or `console` fence inside `## Gates`, and recognises Bun and `node scripts/` gates in ordinary command lines. Known gates retain their existing checks across the whole fence; split mixed known/custom commands into separate fences. Bun informational and dry-run commands do not qualify. A fenced `pnpm run build` is accepted as an explicit declaration; the same bare line remains refused.
- Declared shell fences use the first info-string word case-insensitively, so `Bash` and `bash title=x` both declare Bash commands.
- The lane waiter refuses an explicit `--pid` that no current supervision record carries while another lane pid is recorded (for example the launcher's own pid), and a gone pid while no lane is recorded, with exit 3 and one stderr line naming the recorded pids and a running one to pass. It checks again on every poll until a record carries the pid, so a waiter armed before the launch publishes its record is refused too. A wrong pid never reports another lane's exit. The recorded worker's pid keeps today's behaviour, orphaned and terminating lanes included.
- The quota watch no longer re-fires a threshold when the reading oscillates by a point around it; a drop smaller than --min-drop (0 to 100, default 5) inside the same reset window is ignored, while its reset deadline is still recorded. Without an account identity (the proxy route) a passed-and-advanced reset deadline is never reported as a RESET.
- Admission snapshots classify unresolved symlinks before inspecting or copying their targets, so Windows reports `unresolved snapshot symlink` instead of a generic stat error.
- Observer CLI checks preserve exact finding evidence and transcript truncation, and cover non-default poll and environment configuration end to end.
- Observer timing configuration and successful-delta consumption have deterministic coverage, with process integration checks waiting for child completion.
- Observer poll-pass tests use an injected clock and lane double, keeping interval and quiet-transcript checks deterministic across platforms.
- The What is running pane rejects missing or escaped worktree descendants and attributes nested worktree symlinks to their canonical target while retaining admitted extra-root links.
- The What is running pane retains deleted-worktree suite-lock evidence, discovers worktree links into admitted extra roots, and falls back to plain realpath when native resolution fails.
- The What is running pane uses canonical worktree paths consistently across process discovery, lane identities and suite-lock records, including Windows short names and directory aliases.
- Preserve artifact-server tailnet status and discovery updates during recovery, and close listeners that finish binding after shutdown begins.
- Artifact-server tailnet admission and recovery can be exercised with deterministic clocks and command doubles, keeping retry coverage independent of transient HTTP connection resets.
- The What is running pane no longer reports a read failure on a profile where no plugin has stored data yet.
- Lane gate recognition preserves all released runnable-substring acceptances, including prose and inline commands, before checking explicit command shapes for Gradle, Maven, Cargo, pytest, Go, Make and repository scripts. The added grammar handles tool-level and required/optional-value options, checks exported pytest arguments and validates whole shell fences with 200-line/20,000-character parsing bounds. Refused execution-changing exports name a checked inline assignment-and-gate remedy on its own line; refusal messages retain the 2,000-character cap and first ten line diagnoses.
- Cache keep-alive wake text now says the one-word reply applies to this wake only, and that the session's instructions and work queue are unchanged.
- `wt-second-opinion` builds its read-only repository snapshot from the files Git tracks, so ignored files such as `.env` are no longer copied when Git is available. The copy refuses sockets, FIFOs, devices and symlinks that point outside the snapshot, and stops at a size, file-count and time budget (256 MB, 10,000 files, 30 s by default).
- The quota watch no longer reports a one-point dip of a window whose reset time has not changed as a `QUOTA DROP`, and such a dip no longer re-arms a threshold already crossed; a fall of two points or more, or a new reset time, is still reported.
- `wt-second-opinion` on Windows no longer fails to build its repository snapshot with a Git configuration error: Git now reads an empty private config file instead of the null device, which Git for Windows cannot open.
- The What is running pane no longer misses live worktrees when the worktrees directory holds
  thousands of idle entries. The collector now finds live work first, from processes whose
  working directory is inside a worktree and from liveness, lane and suite-lock records. Only
  after that does it walk the directory. Its caps now limit how much detail it reads, never
  which live entries it finds. A detail cut shows as a muted note naming what was cut, not as
  the "could not be listed" warning. A worktree without a lane directory no longer makes
  discovery partial.
- When the host gives the pane's height, session headers wrap their full labels. Sessions
  that do not fit are named in a "N more not shown" marker and move below every other entry,
  where scrolling still reaches them. A session whose detail you opened is never moved.
  If fixed or opened content leaves no room for the marker, it goes first and also names
  the opened sessions. Every worktree remains named in the visible rows when the window
  can hold the marker itself. On a short pane the marker row keeps to the pane's width:
  the names that do not fit are counted as "…+K" instead of running past the edge.
- Command lines shown in the pane are redacted per argument. Secret flags and the value that
  follows them, `key=value` pairs with secret names, credentials in URLs and authorization
  headers are all redacted.

### Quality

Measured on the release tree against the committed baseline (`pnpm quality:delta`). No judge total regressed against that baseline: typecheck, lint, `pnpm quality` and `pnpm quality:delta` exited 0. Against 0.204.0's figures:

- ESLint warnings fell from 651 to 629.
- Cyclomatic complexity fell from 112 to 82, and cognitive complexity from 101 to 99.
- The longest function fell from 480 to 284 lines.
- Knip issues rose from 182 to 189, still under the baseline.
- Coverage moved up: lines 84.54 % -> 84.91 %, branches 76.51 % -> 76.81 %, functions 87.65 % -> 87.89 %, statements 82.7 % -> 82.99 %.

| Judge | Total before -> after | Delta | Touched files before -> after | Resorbed files |
|---|---:|---:|---:|---|
| Cyclomatic complexity | 126 -> 82 | -44 | 114 -> - | - |
| Cognitive complexity | 268 -> 99 | -169 | 151 -> - | - |
| Biggest file (lines) | 2719 -> 2655 | -64 | 897 -> 2005 | - |
| Longest function (lines) | 700 -> 284 | -416 | 477 -> - | - |
| Max depth | 7 -> 7 | 0 | 6 -> 6 | - |
| Max params | 7 -> 7 | 0 | 7 -> 7 | - |
| ESLint warnings | 684 -> 629 | -55 | 33 -> 27 | plugin/hooks/hooks.js |
| Duplication % | 2.432415513803064 -> 1.7558148850375197 | -0.68 | - -> - | - |
| Knip issues | 196 -> 189 | -7 | 4 -> 3 | - |
| Dependency cycles | 2 -> 2 | 0 | - -> - | - |
| Coverage lines % | 78.61 -> 84.91 | +6.3 | - -> - | - |
| Coverage branches % | 69.76 -> 76.81 | +7.05 | - -> - | - |
| Coverage functions % | 80.86 -> 87.89 | +7.03 | - -> - | - |
| Coverage statements % | 76.5 -> 82.99 | +6.49 | - -> - | - |

## [0.204.0] - 2026-11-30

### Added

- Delegate-launched lanes now retain an explicit `--launcher-agent` identity (or
  `WT_LAUNCHER_AGENT`) and route lane exits to that launcher's private event files. The extended
  `wt-lane-wait --launcher-agent <id>` wakes a delegate's own background command
  on the first unconsumed event. Main-owned work keeps its session notices;
  unconsumed events fall back to main with an orphan attribution when their
  launcher completes, goes missing or stops consuming. Publication reserves each
  logical key with an exclusive hard link, then consumes a complete staging source
  by rename; interrupted publication can be finished by a later sweep. Incomplete
  deduplication scans fail closed. One writer per launcher records claims, completed
  output and acknowledgements in a length/checksum-framed, fsync'd journal. Unreadable
  or torn evidence retains the event for retry; only a complete printed record can
  authorize acknowledgement. Failed done-renames do not replay completed output.
  Writer takeover requires positive death or comparable birth-identity evidence,
  never age. Journal compaction is bounded at 64 KiB plus three capped frames.
  A crash or failed commit between stdout and its durable printed record permits
  one additional delivery per interruption; exhausted evidence writes report
  delivery unknown (exit 1). Acknowledgement timestamps precede the done-rename
  so retention cannot immediately prune newly acknowledged old events. Gate and queue output,
  supervision notices and recovery WAKEs keep their existing main-owned channels.

### Changed

- Bash-capable agent templates cap foreground tool calls at five minutes and use background completion notifications for longer work. Delegation guidance keeps the 55-minute prompt-cache bound for background waits.
- `quality:changed` explains when an edited over-limit function forfeits its inherited allowance, including its original base values, while preserving regression verdicts and diagnostics for new functions.

### Fixed

- The suite lock no longer wedges on Windows when renaming its lock directory aside fails with `EPERM`. A directory set aside during recovery now records the holder's PID, process start time and PID namespace in its own name, written in the same atomic rename. That record is bounded and canonical: a name the encoder could not have produced is treated as malformed. `wt-suite-lock release` keeps such saved directories and reports them with a non-zero exit. `release --force` removes them unless the recorded holder is provably still alive with a matching start time. See the known-issues entry for its limits on Windows and macOS.
- Lane exit notices, `wt-lane-wait` and lane integration now find a report the brief named under another file name. One resolver serves all three: a `.lane/report.md` written since the run started wins, else the newest `.lane/*report*.md` written since then; notices and the waiter never take a report older than the run for it, while integration still accepts an older `.lane/report.md` as before. A lane with no report now reads `none found among .lane/report.md, .lane/*report*.md` (naming any older report) instead of `absent`, and `LANE DONE` adds `reportPath=<path>` for a non-standard name, prints `report=none older=<path>` for a report older than the run and `report=unknown` when `.lane` cannot be read. When the lane's supervision record cannot be read, no start time applies and integration accepts a named report of any age; that report must still carry a `## Verification` section that matches the git state. A report that is a symbolic link is no longer followed.
- The GPT-lane bound of 16 now counts only lanes that are working: a lane whose run is queued on the suite lock (its supervision record says queued, its broker holds a fresh ticket behind another live holder, and the lane itself only polls) is no longer counted by the saturation hook or by wt-lane launch admission, and the admission refusal names how many queued lanes it left out. Any lane not proved to be waiting stays counted.
- Lane-launching tests no longer fail when the machine already runs the maximum number of external lanes: the adopted-launcher consent tests and the skill-fence tests now use the isolated launcher fixture, and a saturated-counter test keeps the real cap refusal covered.

- Quota-watcher account-cache test fixtures now pin `USERPROFILE` alongside `HOME` so Windows resolves the fixture's home directory, with regression cases covering competing home variables and `os.homedir()`.
- Suite-lock resource reader: when a host's signal table has no SIGCHLD (Windows), parsing a Linux `SigIgn` line now uses Linux's generic SIGCHLD number instead of failing, so the Linux census tests also pass there. Sampling on a Linux host is unchanged, and a Windows host still reports resources as unsupported.

### Known issues

- Suite lock, Windows and macOS: the saved-directory identity check reads a process start time through Linux procfs only. That start time is unavailable on Windows and macOS. A saved lock directory whose recorded holder is still running is therefore classed as malformed rather than live, and `wt-suite-lock release --force` removes it. Use `--force` there only after confirming the holder is gone.

### Quality

Measured on the release tree against the committed baseline (`pnpm quality:delta`). No judge total regressed against that baseline: typecheck, lint, `pnpm quality` and `pnpm quality:delta` exited 0. Against 0.203.0's figures, ESLint warnings rose from 646 to 651, still under the ratchet. Cognitive complexity fell from 129 to 101 and knip issues from 183 to 182. Coverage moved up slightly: lines 84.27 % -> 84.54 %, branches 76.28 % -> 76.51 %, functions 87.34 % -> 87.65 %, statements 82.47 % -> 82.7 %.

| Judge | Total before -> after | Delta | Touched files before -> after | Resorbed files |
|---|---:|---:|---:|---|
| Cyclomatic complexity | 126 -> 112 | -14 | 114 -> 63 | - |
| Cognitive complexity | 268 -> 101 | -167 | 151 -> 73 | - |
| Biggest file (lines) | 2719 -> 2655 | -64 | 836 -> 1185 | - |
| Longest function (lines) | 700 -> 480 | -220 | 477 -> - | - |
| Max depth | 7 -> 7 | 0 | 6 -> 6 | - |
| Max params | 7 -> 7 | 0 | 6 -> 7 | - |
| ESLint warnings | 684 -> 651 | -33 | 18 -> 18 | - |
| Duplication % | 2.432415513803064 -> 1.7908652203037636 | -0.64 | - -> - | - |
| Knip issues | 196 -> 182 | -14 | 5 -> 4 | - |
| Dependency cycles | 2 -> 2 | 0 | - -> - | - |
| Coverage lines % | 78.61 -> 84.54 | +5.93 | 11.52 -> - | - |
| Coverage branches % | 69.76 -> 76.51 | +6.75 | 5.57 -> - | - |
| Coverage functions % | 80.86 -> 87.65 | +6.79 | 9.09 -> - | - |
| Coverage statements % | 76.5 -> 82.7 | +6.2 | 10.02 -> - | - |

## [0.203.0] - 2026-11-25

### Added

- Suite lock: resource-reservation admission ships switched off. When the marker file admission-reservation.enabled exists in the lock root, jobs that carry a --job-class (or WT_SUITE_LOCK_JOB_CLASS) reserve the cores and memory their past runs measurably used, and several run at once while the sum fits; without the marker the queue keeps its exclusive behaviour unchanged. See docs/public/suite-lock-admission.md.

### Changed

- Suite lock journal: the per-job CPU and memory figures changed meaning. CPU of a child that exited is no longer counted a second time when its parent reaps it, and memory is now the sum of each live process's resident high-water mark, so it can read higher than before. A process caught while it exits, after it has released its memory, counts as zero and no longer turns the whole measurement into an unknown. Rows written before and after this release are not directly comparable.

### Fixed

- The artifact server, its session holder and the Observatory server set distinct runtime process titles
  (`wt-artifact-srv`, `wt-artifact-hol` and `wt-observe-srv`), allowing Linux memory-pressure tools to
  distinguish them from other Node processes without renaming their children.

### Known issues

- Windows: the three `quota-watch-account-cache` cases listed in 0.202.0 still fail on native Windows, and the new `suite-lock-resources` case "a process past its address space release counts zero resident memory" fails there too. Linux is unaffected.
- macOS (GitHub-hosted runner only): the two `lifecycle-owned-lanes` "pending stop permits extend/abandon of the lifecycle own lane" cases listed in 0.202.0 still fail on the `macos-latest` runner. The full suite passes on a real Mac for the release candidate (0 failures in 19323 tests).

### Quality

Measured on the release tree against the committed baseline (`pnpm quality:delta`). No judge total regressed against that baseline: typecheck, lint, `pnpm quality` and `pnpm quality:delta` exited 0. Against 0.202.0's figures, coverage moved down: lines 84.91 % -> 84.27 %, branches 77.06 % -> 76.28 %, functions 88.42 % -> 87.34 %, statements 83.18 % -> 82.47 %.

| Judge | Total before -> after | Delta | Touched files before -> after | Resorbed files |
|---|---:|---:|---:|---|
| Cyclomatic complexity | 126 -> 112 | -14 | - -> - | - |
| Cognitive complexity | 268 -> 129 | -139 | 84 -> 84 | - |
| Biggest file (lines) | 2719 -> 2655 | -64 | 2719 -> 2655 | plugin/bin/wt-observe.mjs, toolkit/packages/debugger/src/observe-cli.ts |
| Longest function (lines) | 700 -> 480 | -220 | 238 -> - | - |
| Max depth | 7 -> 7 | 0 | 7 -> 7 | - |
| Max params | 7 -> 7 | 0 | 7 -> 7 | - |
| ESLint warnings | 684 -> 646 | -38 | 36 -> 35 | plugin/bin/wt-observe.mjs, plugin/bin/wt-artifact-server.mjs |
| Duplication % | 2.432415513803064 -> 1.8115942028985508 | -0.62 | - -> - | - |
| Knip issues | 196 -> 183 | -13 | - -> - | - |
| Dependency cycles | 2 -> 2 | 0 | - -> - | - |
| Coverage lines % | 78.61 -> 84.27 | +5.66 | 0 -> 0 | plugin/bin/wt-observe.mjs |
| Coverage branches % | 69.76 -> 76.28 | +6.52 | 0 -> 0 | plugin/bin/wt-observe.mjs |
| Coverage functions % | 80.86 -> 87.34 | +6.48 | 0 -> 0 | plugin/bin/wt-observe.mjs |
| Coverage statements % | 76.5 -> 82.47 | +5.97 | 0 -> 0 | plugin/bin/wt-observe.mjs |

## [0.202.0] - 2026-11-24

### Added

- Suite-lock journals record sampled process-tree CPU and resident-memory peaks, wall time and exits; status reports history-based job classes without changing admission.

- `wt-suite-lock run --replace <ticket-number> -- <command> [args...]` can replace a
  queued exclusive CLI command without losing its rank. The original waiter executes
  the latest command with its existing working directory, environment and output
  streams. Started, stale, legacy, parked, light and broker tickets are refused.
  On storage without hard links, queued tickets still start their original command
  and `--replace` refuses with a filesystem limitation message.

### Fixed

- pr-review no longer approves while any finding went unchecked: a failed Verify stage keeps its findings as unverified instead of dropping them, cap-cut and all-null-vote findings count as unchecked, a reviewer reply without a findings list counts as a missing review, an approve with any gap becomes incomplete with the unchecked count in the summary, a docs routing that touches non-prose files adds the correctness and security lenses with a warning (.txt files count as code, not prose), and untrusted PR text and findings are fenced in every prompt (reduced-dag variant included)
- The quota watcher now honors an inherited session config-directory flag before the config-directory environment variable, using that single decision for account fingerprints and its child probe. This prevents wrong-account cache acceptance or rejection when a wrapper pins or removes the config-directory variable.
- The quota watcher now shares the hook's login cache for pool-named login sessions, resolves the session's global config before pinning its probe environment, and passes that config choice to the probe. Cache fingerprint checks and token-session cache ownership remain enforced.
- Every suite-lock lease that reached its request now gets a terminal journal line, and the journal reader reports exactly one outcome per lease: when racing writers append more than one terminal line, it keeps the first in append order (rotated generation first) and counts the rest in `ignoredDuplicateTerminals`. The ending paths: a waiting client killed by TERM, INT or HUP records an abort with the signal and exits 128+n, any other failure after the request records an abort with its error code, a waiter proven dead is journaled when the next waiter reaps its ticket, a dead holder is journaled when its lock is reclaimed, and release --force journals and checks the holder's identity before removing it. The reclaimed or force-released line also carries `heldS`, the time held in seconds at full precision (null when it cannot be known), and `result: 'unknown'`.
- A lifecycle with a pending stop can still extend or abandon its own timed-out lane; other run kinds remain refused, and a completed stop refuses every run kind.
- Stream-end lifecycle finalization now retains owned worker PIDs and submits best-effort abandon decisions before archiving, recording each submission or failure in the partial summary.
- A single Workflow run in a session no longer exempts an unrelated delegate from the outbound and cancelled-call guards; the session-level lookup now requires the agent's own transcript, and the harness-delivery classification uses the same Workflow-payload predicate

### Changed
- The arc watch no longer wakes a session for a WAITING-ON-SPAWNER record that a complete transcript scan proves belongs to another project, nor for STALE or IDLE-MID-MISSION silence of an observer transcript; each skipped line is written with its reason to a per-session journal under the plugin data directory, and an incomplete scan, undecidable ownership or a failed journal write still emits the line.
- Eligible plain single-file Node tests (one existing test file, built-in test options only) requested with `run --light` now run immediately without a queue ticket, with a warning after 60 seconds; exclusive, static and park requests keep admission.
- The `pilot` and `pilot-orchestrator` agent templates now bound every wait at 55 minutes and re-arm it on expiry, so a wake lands inside the one-hour prompt-cache lifetime instead of rewriting the whole context at a higher price.
- A general-purpose Agent spawn that pins model and effort now also needs a `general-purpose because:` reason line outside code fences; pinning no longer exempts the call from the right-sized spawn guard.

### Known issues

- macOS (GitHub-hosted runner only): three tests fail on the `macos-latest` runner of the cross-OS workflow: two `lifecycle-owned-lanes` "pending stop permits extend/abandon of the lifecycle own lane" cases and the `liveness` "refreshes the cached local transcript ids" case. The same tests pass on a real Mac for the same commit (full run of 764e26ebb: 0 failures in 19243 tests). Under investigation as a runner condition.
- Windows: three `quota-watch-account-cache` cases and the `shipped-rules-on-demand` "runs dependency-free Node tests" case fail on native Windows. The quota-watch fixture fix (pin `USERPROFILE` beside `HOME`) ships in a later release; the rules-on-demand failure is not yet diagnosed. Linux is unaffected.

### Quality

Measured on the release tree against the committed baseline (`pnpm quality:delta`). No judge regressed: typecheck, lint, the full test suite, coverage and `pnpm quality` all exited 0.

| Judge | Total before -> after | Delta | Touched files before -> after | Resorbed files |
|---|---:|---:|---:|---|
| Cyclomatic complexity | 126 -> 112 | -14 | 125 -> - | - |
| Cognitive complexity | 268 -> 129 | -139 | 194 -> - | - |
| Biggest file (lines) | 2719 -> 2719 | 0 | 1298 -> 1641 | - |
| Longest function (lines) | 700 -> 480 | -220 | 700 -> - | - |
| Max depth | 7 -> 7 | 0 | 6 -> 6 | - |
| Max params | 7 -> 7 | 0 | 7 -> 7 | - |
| ESLint warnings | 684 -> 642 | -42 | 38 -> 36 | plugin/bin/lib/lifecycle-state-machine.mjs |
| Duplication % | 2.432415513803064 -> 1.8254034735019826 | -0.61 | - -> - | - |
| Knip issues | 196 -> 186 | -10 | 3 -> 3 | - |
| Dependency cycles | 2 -> 2 | 0 | - -> - | - |
| Coverage lines % | 78.61 -> 84.91 | +6.3 | 11.52 -> - | - |
| Coverage branches % | 69.76 -> 77.06 | +7.3 | 5.57 -> - | - |
| Coverage functions % | 80.86 -> 88.42 | +7.56 | 9.09 -> - | - |
| Coverage statements % | 76.5 -> 83.18 | +6.68 | 10.02 -> - | - |

One touched file grew (biggest touched file 1298 -> 1641 lines); the repository-wide biggest file is unchanged.

## [0.201.0] - 2026-11-20

### Fixed

- A second opinion run against a repository no longer lets the reviewing model read that repository's git history: the review sandbox masks the repository's git directory and common directory, refuses to start when it cannot work out which paths to mask, and names what it held back in its plan line.
- Cached suite-lock writers now refuse main-queue admission with exit 78 when the
  effective enabled install has a higher queue-order version and passes a bounded
  loadability check. Direct invocations print the replacement command; broker and
  library writers name the install to restart from. Unknown or incomplete installs
  fail open, and static tickets, bypasses and inherited leases retain their routes.
  Resuming an older parked ticket upgrades its ordering version while preserving
  its saved priority and queue class. Long-lived writers reuse currency verdicts
  for at most 60 seconds, invalidating on registry, manifest and executable stat
  identities. Project-scoped selection follows the acquisition directory or the
  broker's selection-only root, with null roots using the project environment.
  Broker tickets retain the service working directory. Replacement commands preserve the
  running Node interpreter and execution flags; unrenderable Windows commands
  retain the refusal with restart guidance.

- Run cost on Windows: capture and the reader now match the forward-slash directory spelling OpenCode stores for the worktree realpath, so Windows lanes are priced instead of reported missing
- wt-tsls no longer exits by its own SIGTERM when its forced stop ends a backend that was slow to exit after the client closed its input; it now exits 0, while a crash, a client signal, a SIGTERM that ended the backend before the forced stop, or one received after the forced stop failed to send its own TERM still surfaces (a foreign SIGTERM arriving inside the one-second forced window after its own TERM was delivered is indistinguishable and reads as 0)
- The session-start duplicate-hook notice now reads settings hook commands word by word: it recognises `node` after a
  separator without a space, after leading blanks or a newline, as an absolute binary or behind `env NAME=value`, and with
  redirections or expansions elsewhere in the command. A `node` call in an OR branch, inside a here-document or in a
  malformed command no longer counts as a hook run.
- When several installed copies of the loaded plugin apply and none sits at the running root, the session-start notice
  now says it cannot tell which copy a reload would load, instead of naming whichever registry entry came first. Copies
  that all match the running version produce no notice.

### Changed
- `wt-artifact-server url` now prints the tailnet URL (the Serve HTTPS name or the tailnet address) by default when one exists, and falls back to the local URL only when there is none, with the reason on stderr; `--check` then checks the printed URL, from the Tailscale host when it is the tailnet one. Use the new `--local` for tools on the same host (Playwright, curl, a local fetch); `--remote` still refuses to fall back. The session-start line now tells sessions to run `url <file> --remote` and hand over the tailnet link.

### Added

- wt-suite-lock warns when a light run covers several test files or a whole suite (node --test, vitest, pnpm/npm test; the toolkit's Vitest globalSetup for 2 to 8 selected files too), records each firing and its hold in light-scope.jsonl under the lock root, and lists them with wt-suite-lock light-scope. WT_SUITE_LOCK_LIGHT_SCOPE=refuse refuses instead; the default stays warn until at least 20 firings over at least 3 days are each confirmed to cover two or more test files with no false hit. The message names the command to run instead: with WT_SUITE_LOCK_HEAVY_JOB set to a heavy-job wrapper, that wrapper with --project, --expected-min and --suite-lock; with the variable unset (the public default) or inside a lane, the exclusive wt-suite-lock run -- <command>, with that reason. Blind spot: a script file (bash x.sh) and a shell string (bash -c "...") are opaque and never flagged; in a lane the warning prints but the host record is not written.

## [0.200.1] - 2026-11-13

Patch release: fixes the two native-Windows test defects listed under Known issues in 0.200.0.

### Fixed

- On native Windows, the `wt-secret-guard` selftest no longer fails: its traversal locks spawned their own file through a
  file URL's pathname (`/D:/...`), which Windows resolved to a path that does not exist. Every lock file now converts the
  URL with `fileURLToPath`, so a lock that spawns a helper also really runs it on Windows. The suite-lock test for a command
  ended by a signal now expects exit code 1 on Windows, where Node ends the process without a POSIX signal; the turn is
  still consumed. The guard's runtime hooks were not affected.

### Changed

- Marketplace plugin version in this release: `wt-secret-guard` 0.1.10 (its selftest locks run on native Windows). Update it with the plugin for the change to load.

### Quality

Patch release: measured on a clean checkout of the release tree against the 0.189.0 baseline (`node scripts/quality.mjs delta`; the baseline was not refreshed at 0.190.0 through 0.200.0). No judge total regressed against that baseline. Against 0.200.0's figures: line coverage moved from 84.65 % to 84.63 % and statement coverage from 82.87 % to 82.85 %; every other judge is unchanged.

| Judge | Total before -> after | Delta |
|---|---:|---:|
| Cyclomatic complexity | 126 -> 112 | -14 |
| Cognitive complexity | 268 -> 129 | -139 |
| Biggest file (lines) | 2719 -> 2719 | 0 |
| Longest function (lines) | 700 -> 480 | -220 |
| Max depth | 7 -> 7 | 0 |
| Max params | 7 -> 7 | 0 |
| ESLint warnings | 684 -> 647 | -37 |
| Duplication % | 2.4324 -> 1.8662 | -0.57 |
| Knip issues | 196 -> 189 | -7 |
| Dependency cycles | 2 -> 2 | 0 |
| Coverage lines % | 78.61 -> 84.63 | +6.02 |
| Coverage branches % | 69.76 -> 76.66 | +6.90 |
| Coverage functions % | 80.86 -> 88.11 | +7.25 |
| Coverage statements % | 76.50 -> 82.85 | +6.35 |

## [0.200.0] - 2026-11-12

### Added

- Suite-lock queue ranking now combines declared priority, bounded light bypass,
  job size and completed project turns. `run --size S|M|L --project NAME` declares
  work; short exclusive jobs gain one level unless that project's latest short job overran
  ten minutes. Commands that started and ended, by exit or signal, consume project
  turns unless parked, lost or refused. Exclusive, non-release S leases exceeding
  ten minutes withhold the bonus even when interrupted, reclaimed or force-released;
  the penalty persists until that project's next S job. Host operators can set project
  precedence for up to seven days. Waiting lines,
  status and the journal explain the computed rank. Mixed-version queues retain
  the exact legacy order until older tickets drain.

### Fixed

- Count every started command's project turn, including light jobs, release-priority
  jobs, and commands exiting 75. Keep S-bonus history exclusive and non-release;
  order equal-rank lights by project turn. Read damaged rank state conservatively
  without blocking admission, and recover abandoned S durations using boot-relative
  time when the holder's boot identity matches.

- The secret guard's refusals no longer print what they refuse. The outbound check now walks a tool input once (string values, object keys, numbers, CONCEALED objects), and every tool-call refusal is redacted at one final step against the current findings and the held values; a key prints only when it is a plain identifier. The guard now also refuses a native CONCEALED object, a held value used as an object key, and a held value sent as a JSON number (exact decimal comparison, so a held `1e-400` does not refuse `0`). Very deep or wide inputs no longer throw. An input over 1,000,000 nodes or 64 Mi characters is refused with an empty refusal text, because text the guard did not inspect could match any wording.
- The live-config-tree guard now folds letter case on Windows and macOS, so a git command spelling the live rules directory as .Claude/Rules (or CLAUDE_CONFIG_DIR in another case) is warned or denied like .claude/rules.

### Changed

- Marketplace plugin version in this release: `wt-secret-guard` 0.1.9 (refusals no longer print what they refuse; one outbound traversal). Update it with the plugin for the change to load.

### Known issues

- On native Windows, two continuous-integration checks fail in this release. The suite-lock test for a command ended by a signal expects the POSIX exit code 143, while Windows reports such a command with exit code 1. The `wt-secret-guard` selftest's traversal locks start a helper through a file URL path that Windows cannot resolve. Both are defects in the tests, not in the shipped hooks: the guard's runtime does not use that path. Linux and macOS pass. Both are fixed in the next patch release.

### Quality

Minor release: measured on a clean checkout of the release tree against the 0.189.0 baseline (`node scripts/quality.mjs delta`; the baseline was not refreshed at 0.190.0 through 0.199.0). No judge total regressed against that baseline. Against 0.199.0's figures: ESLint warnings rose from 644 to 647 (still under the ratchet ceiling of 685) and Knip issues from 188 to 189; line coverage rose from 84.57 % to 84.65 %, branch coverage from 76.55 % to 76.66 %, duplication fell from 1.870 % to 1.866 %; the longest function (480 lines), biggest file, complexity and dependency cycles are unchanged. On files this release touched, Knip issues went from 3 to 4 and one touched file reaches the maximum of 7 parameters, both inside the totals above. Coverage comes from this release tree's own test run (558 files, 18508 passed, 91 skipped).

| Judge | Total before -> after | Delta |
|---|---:|---:|
| Cyclomatic complexity | 126 -> 112 | -14 |
| Cognitive complexity | 268 -> 129 | -139 |
| Biggest file (lines) | 2719 -> 2719 | 0 |
| Longest function (lines) | 700 -> 480 | -220 |
| Max depth | 7 -> 7 | 0 |
| Max params | 7 -> 7 | 0 |
| ESLint warnings | 684 -> 647 | -37 |
| Duplication % | 2.4324 -> 1.8662 | -0.57 |
| Knip issues | 196 -> 189 | -7 |
| Dependency cycles | 2 -> 2 | 0 |
| Coverage lines % | 78.61 -> 84.65 | +6.04 |
| Coverage branches % | 69.76 -> 76.66 | +6.90 |
| Coverage functions % | 80.86 -> 88.11 | +7.25 |
| Coverage statements % | 76.50 -> 82.87 | +6.37 |

## [0.199.0] - 2026-11-11

### Added

- The pinned pre-push signature guard can spend a fresh, signed owner Yes from Atrium
  `request_authorization` for one exact destination/ref/new-tip update attempt. The Claude
  hook previews it only through an active pinned install. Install-time `--owner-keys` and
  `--exception-state` flags fix the pin and attestation inbox/claim locations independently
  of push-time HOME; older installs must be reinstalled to support exceptions. Setup uses
  `wt-signature-exception.mjs pin --repo <repo> --attestation <file>` and is trust-on-first-use
  (TOFU), not an independently owner-confirmed key fingerprint; key rotation requires
  deliberately deleting and repinning. Only relayed answers are visible. New remote refs
  now undergo signature checks against advertised object ids, including when tracking refs
  are stale. Refusals read GitHub's branch rules and classic signature protection, reporting
  a requirement or named uncertainty without predicting bypass rights or push success.
- Warn-only stray tool-call markup guard for Write, Edit and MultiEdit, plus stored
  commit messages after Bash invokes git commit. Closed fenced examples are exempt;
  warnings include line-specific cleanup instructions and content-free journal evidence.
  The guard journal now keeps `toolUseId` evidence values up to 128 characters and `kinds` up
  to 64 for every guard using those keys; `wt-suite-lock-bypass-guard-hook.mjs` already
  recorded `toolUseId` and was truncating it at 24 characters, which broke its transcript lookup.

### Fixed

- `wt-lane` no longer holds the machine-wide launch admission for up to 15 minutes when the lane's
  model command never runs under a process named `opencode` or `codex` (a Node script, for example).
  Once the lane's process family has shown no such process for 30 seconds, the launcher releases
  admission, leaves the lane running, and warns that this lane is not counted against the lane cap.
  A counted lane is now confirmed on two consecutive checks before admission is released.

- A `wt-rules-on-demand` refusal now states on its first line that only that call was
  refused, names its tool and description when present, says that the other calls sent in
  the same message ran normally unless their own result is also a refusal, and asks to
  re-send exactly the refused calls.
- OpenCode lane sandboxes withhold global and OPENCODE_CONFIG credential-file references and hard-link aliases, sanitize missing references, and refuse unsafe environment substitutions, mount exposure or selected-provider credentials.
- Four Bash guards now catch cases they used to miss. The find -newermt guard checks a `find` inside `$(...)` or inside a `sh -c`/`bash -c`/`zsh -c` script, and warns on a fractional `@epoch`. The git-commit backtick guard warns on an `--allow-empty` commit whose message does not say it is a marker. The missing-package-script guard now prints a notice when a `pnpm`/`npm` script it names is missing (enforce mode; `WT_GUARD_MODE=observe` keeps it silent). The notice is context for the model; it was journal-only, and it never approves a call. The live-config-tree guard ignores an empty `-C` target, no longer slows down on long runs of spaces, and points to the Edit/Write tools when the git text is data.
- The live-config-tree guard now refuses a tree-changing git command hidden behind global options (`-c`, `--no-pager`, `--git-dir`, `--work-tree`, a chain of `-C`), and `checkout --detach` and the other option-led checkouts that switch. It also follows the `cd`s inside a `bash -c` script, and reads a long command in linear time. The missing-package-script guard reads a literal private-use character, a word built from quoted and bare pieces, and escaped quotes inside a `-c` script correctly. The find -newermt guard keeps reading a substitution past a quoted `)`, and no longer warns on `echo bash -c '…'`. The empty-commit warning judges each `git commit` on its own, reads `-mmsg` and `--message=msg`, and no longer claims the commit is empty.
- On Windows, the live-config-tree guard catches the live rules directory spelled as a Git Bash
  drive path (`/c/Users/…/.claude/rules`). Such a path used to resolve on the current drive
  (`C:\c\Users\…`), so the guard stayed silent. An unquoted backslash is read as Git Bash reads it,
  an escape: `C:\Users\x` names `C:Usersx`, and `.cl\aude` names `.claude`.
- A process that exits while `/proc` is being listed no longer fails the whole listing. The lane-launch
  count (`lane count NOT MEASURED: ENOENT`), the idle reader, the watcher-orphan check and the wake-floor
  scan now list plain pid names and read a vanished pid as gone, while a listing that genuinely cannot be
  read still reports unknown or unavailable.

- The arc watcher's credential scrubber no longer stalls on a long line: its two patterns
  ran in super-linear time (a 50 000-character line took over a second each) and now run
  in linear time, redacting exactly what they redacted before.
- The critic and delegate return contract now reads the same in every place that states it: the pilot template chooses the final-report channel by `Write` (never by `SendMessage`), the delegation-chain skill restricts its foreground exception to an anonymous call and gives the file-report completion line as `REPORT WRITTEN: <verdict>` like the templates, and the content test now fails on an inverted contract, a deleted persistence clause, a removed SendMessage fallback, or a launch-agents copy that drifts from its template.
- Routed findings reconcile ambiguous card-creation answers by exact title and a unique per-call provenance section, never adopt quoted copies or one of several matches, retain recovered card identities, and report post-creation recording failures without claiming creation was refused.
- The pilot and pilot-orchestrator templates, and the delegation-chain skill, no longer tell a read-only critic or verifier (a type with no Write tool) to write a report file, which the spawn-capability guard refuses. Such a type is now spawned anonymously in the foreground and its final message is the report, which the spawner saves; the file-report contract stays for named spawns and types that have Write.
- The suite-lock lane runner honours an explicit `--light` launcher prefix, preserves the real command in queued tickets, and refuses unsupported or repeated launcher flags before taking the lock.
- The arc watch no longer reports a sub-agent as stale when the harness has marked it finished (its `finished` flag was written after the last transcript record), even if its last message did not end in a clean end-of-turn. An agent that was resumed after finishing still gets reported.

### Changed

- Marketplace plugin version in this release: `wt-rules-on-demand` 0.1.5 (a refusal names the one call it refuses). Update it with the plugin for the change to load.

### Quality

Minor release: measured on a clean checkout of the release tree against the 0.189.0 baseline (`node scripts/quality.mjs delta`; the baseline was not refreshed at 0.190.0 through 0.198.0). No judge total regressed against that baseline. Against 0.193.0's figures, the last release that published this section: ESLint warnings fell from 647 to 644, line coverage rose from 81.75 % to 84.57 %, branch coverage from 73.30 % to 76.55 %, duplication fell from 2.153 % to 1.869 %, longest function from 628 to 480 lines; Knip issues and dependency cycles are unchanged. On files this release touched, the biggest file grew from 1298 to 1640 lines and Knip issues from 3 to 4, both inside the unchanged totals. Coverage comes from this release tree's own test run (18349 passed, 90 skipped).

| Judge | Total before -> after | Delta |
|---|---:|---:|
| Cyclomatic complexity | 126 -> 112 | -14 |
| Cognitive complexity | 268 -> 129 | -139 |
| Biggest file (lines) | 2719 -> 2719 | 0 |
| Longest function (lines) | 700 -> 480 | -220 |
| Max depth | 7 -> 7 | 0 |
| Max params | 7 -> 7 | 0 |
| ESLint warnings | 684 -> 644 | -40 |
| Duplication % | 2.4324 -> 1.8695 | -0.56 |
| Knip issues | 196 -> 188 | -8 |
| Dependency cycles | 2 -> 2 | 0 |
| Coverage lines % | 78.61 -> 84.57 | +5.96 |
| Coverage branches % | 69.76 -> 76.55 | +6.79 |
| Coverage functions % | 80.86 -> 88.00 | +7.14 |
| Coverage statements % | 76.50 -> 82.76 | +6.26 |

## [0.198.0] - 2026-11-08

### Added

- Suite-lock host clients can park and resume a ticket within a bounded window using
  `--park-dir`, `--park-s` and `--park-owner-pid`; optional `--yield-to-parked` preserves
  shared queue ordering while ordinary gates continue, with private outcomes and parked status rows.
- wt-loaded-version lists every live Claude Code session of the current user, on every profile, with the version of a named plugin that its server processes actually load (read from each process's module path), and exits 0 when all load --expect, 1 when one is stale, 2 when it cannot judge (a process unreadable, no session visible without --allow-none, or a platform without /proc)
- Independent analysis accepts an optional `maxVerifyClaims` positive-integer argument
  to bound verification work. It prioritizes the most severe critiques and reports
  every critique beyond the cap as not verified, with its reason and a count.
  Omitting the argument keeps verification uncapped. A cap larger than the critique
  count verifies everything.
- Behaviour change: Independent analysis now validates its top-level arguments like the
  other composition examples. An argument it does not recognise (for example
  `verifierType`) used to be silently ignored; it now fails before any agent runs, with
  an error naming the argument.
- Read-only worktree sweep with ordered KEEP reasons, conservative liveness verdicts,
  an explicit JSON output, and throttled report-only session/prompt hooks. Reports
  never archive, move, purge or delete worktrees; apply remains unavailable.
- Artifact-server HTML can opt into scripts and browser annotation tools with a first-content `<!-- wt-artifact-server: interactive -->` marker within 256 bytes. Existing raw, rich, and annotatable policies are unchanged. Markdown `mermaid` fences render escaped diagram source with a reserved local Mermaid asset and a hash-pinned initializer; Markdown without diagrams remains script-free. Mermaid 11.17.2 asset placeholders include installation instructions for network-restricted checkouts.

### Fixed

- Adopt refresh no longer fails on Windows when another process holds the rule file open at the moment it publishes (for example a second refresh running at the same time): it retries the replacement briefly, stops as soon as the file already holds the new text, and still skips a file that someone changed in the meantime.
- Worktree sweep discovers enclosing and bare worktree registries without a local `.git`, reports failed discovery as unknown, and retains differently cased index-lock filenames as activity evidence.
- Worktree sweep shares parent-only native path identity across registry and index-lock checks, keeps unmatched registrations, and reports incomplete outside counts as unknown.
- Dev-plan stops before synthesis unless a candidate has both an accepting Critique verdict and an accepting verifier vote, reports every rejection or unaccepted verdict with vote reasons and rerun guidance, and includes code-owned rejection reasons in every emitted plan artifact.
- Quota watch help names the five-hour window as optional and says each window is watched
  on its own, matching plans whose only bound is the seven-day window.
- External lanes default `pnpm_config_verify_deps_before_run=false` through the worker and sandboxed child environment, preserving explicit caller overrides. Launches warn when a brief names only the ineffective `npm_config_verify_deps_before_run` spelling, with the exact pnpm variable to use.
- The delegated-arc watch no longer reports a normally finished sub-agent as STALE when harness records (SubagentStop hook attachments, request bookkeeping, system records) follow its final end_turn; it now skips every non-conversational trailing record instead of only observer heartbeats.
- Lane launch admission now uses FIFO waiting without a default burst deadline, recovers dead
  waiters' staging claims, and never suggests removing a live admission lock; a launch still
  waiting after 30 seconds names the lock holder once instead of waiting silently. Worker visibility
  allows bounded startup under load and admits with a warning when ancestry cannot be measured.
  Failed launcher exits are refused by the lifecycle with their original diagnostics; success PID
  output follows admission. Queued termination is handled before publishing success, including
  when the count is unmeasured. The launch and
  saturation-hook defaults now share a cap of 16, and process counts use the lock owner's OS user.
  macOS process snapshots force the C locale and report unparseable rows as unmeasured.
  Atomic launch admission covers `wt-lane` only; envelope and second-opinion launches do not
  reserve slots under its mutex. Other exact-name opencode/codex processes are still counted.
- Routine lane gates use one priority resolver across worker environments, brokers, direct/light leases and static package-script wrappers. Missing, empty or malformed lane priorities warn and default to P2; valid declarations retain P1 or P0, including without a broker and through gate-chain children. Ordinary callers keep their existing defaults, static FIFO and release behavior; sandboxed release remains refused.
- The quota watcher watches each numeric window independently, names unreported windows once, and preserves their history. Partial live readings cannot weaken later cache requirements or postpone live rechecks beyond the cache tolerance; login caches require the current account fingerprint. Drops baseline only their own window, advancing reset deadlines on the same verified account re-arm thresholds even when usage rises, and recovery names the watched windows. A deadline that moves later before the previous one has passed is no longer announced as a reset: a drop before the deadline is still reported as "reset unverified", and a rise is checked against the thresholds as usual; a reset time too large to be a date counts as no reset time. A reading taken while the login account changed is discarded with a one-line notice and probed again on the next poll, instead of being cached or becoming the new account's starting point; a cached reading counts for the account checked around the cache read. Empty bundled-probe responses degrade with backoff instead of claiming no subscription and stopping; repeated readings emit each crossing once.
- Worktree sweep reports now name unavailable mount-boundary discovery on macOS and
  Windows instead of treating an empty mount list as verified. Cross-platform sweep
  fixtures use an actual isolated Git config file, and hook crash-safety checks wait
  for detached report workers to exit before removing their sandboxes. Windows path
  spelling is normalized when identifying Git index locks, merging registrations,
  and counting outside-sweep entries. Explicit report outputs reject occupied paths,
  including dangling symlinks, before opening them. Prunable-state fixtures also
  cover alternate Windows path spellings without relying on exact-string rewrites.
- Report-only worktree sweeps require a preserving remote-tracking or separate base-branch ref,
  inspect directories named `index.lock`, retain verified holders despite unrelated device
  mismatches, and include locked and missing/prunable Git registrations in KEEP reports.
  Direct background-worker apply refusal is now regression-tested on a populated project.
- Adopt now installs new at-act rules in on-demand directories with their trigger head and stamp, and repairs existing headless managed copies with a head-only write that preserves their bodies.
- The read-only agents `wt-reviewer`, `index-groomer`, `leaf-readonly` and `lean` now set `omitClaudeMd: true`, so their spawns no longer carry the project and user CLAUDE.md files in their prefix; they take everything they need from the delegation prompt.
- Added regression tests for the secret guard's streaming mask.
- The secret guard (`wt-secret-guard` 0.1.8) now locates where a detected value ends (quotes, brackets, line ends) before it applies the outbound reference exemption, and key scrubbing uses the same boundaries; raw keys are handled in more spellings. Installed copies update with the version bump.
- Linux lane sandboxes find and mask sockets under the bound paths, and refuse to start when that socket scan cannot complete instead of starting without the mask.
- Cross-OS result collection refuses a run whose identity (event, branch, commit) does not match the requested merge before it writes any card.
- Ground-truth at-act guidance rides alongside verification commands and Agent results; every SendMessage at-act rule, including delegation ladder, routing, addressing, and proportionate verification, skips exact raw-agent-id messages while retaining named recipients and near-miss ids; concurrent-session worktree guidance skips list/prune while retaining add/remove/move and the existing reset, rebase, and merge triggers.
- Plugin-launched opencode children no longer load `~/.claude/CLAUDE.md` automatically (an `instructions` entry you add to your own opencode config still applies); project `CLAUDE.md` files are loaded through config `instructions`. Repositories with both `AGENTS.md` and `CLAUDE.md` now load both. Nested sub-directory `CLAUDE.md` files are no longer attached on file reads.
- Every `wt-lane.mjs` launch, including script callers, now counts live opencode/codex lanes under a machine-shared admission lock and refuses at 16 before starting a worker. The exported `laneLaunchAdmissionLockPath()` names `~/.local/state/wt-lane-host/launch-admission.lock` on Linux, `~/Library/Application Support/wt-lane-host/launch-admission.lock` on macOS and `%LOCALAPPDATA%/wt-lane-host/launch-admission.lock` on Windows; other scripts may take the same lock with the exported admission helpers. The OS user's profile home keeps project-isolated `HOME` and per-worktree state overrides from splitting admission. The lock stays held until the worker has recorded its real lane spawn and the counter sees that process or a descendant of it (preflight `opencode` probes never count), or until its worker finishes; a visibility timeout force-stops only the worker this launch spawned, after verifying its identity, and its error states the cleanup outcome observed. An acquisition timeout names the lock file, its owner pid and the manual remedy. An unavailable count, including a `pgrep` that does not answer within 5 seconds (it is then killed, in the lane saturation hook too), explicitly warns `lane count NOT MEASURED` and admits under the lock, so a broken or hung counter never blocks every lane; a process returned under both lane names counts once. Failing to remove the lock's temporary staging link is reported and never loses a claim already taken; Windows has no counter, so there the cap is not enforced and every launch prints `NOT MEASURED`. A launcher killed with SIGKILL between its worker spawn and that lane being counted can let one extra lane past the cap. Because a launcher can now outlive a short lane, the SDK pilot lifecycle reads the launcher's output through the descriptors it opened rather than by path, so a lane whose worker removes the brief cleanup directory before its launcher exits no longer leaves the lifecycle waiting forever, and an unreadable launcher output, or a failure closing either output file, now fails the launch instead of hanging it, and both files are always closed or attempted.
- Second-opinion detached launches resolve the current plugin at launch time, preserve startup diagnostics beside the answer, and check startup within a minute on Linux, macOS, and Windows. On Windows the documented launch starts the answer process through a short Node detacher with file-backed output and records its process id beside the answer. When PATH holds several `node` executables, it uses the first one, as a bare `node` command would. A project or local installation now applies when its registered project path and the working directory spell the same Windows folder differently (an 8.3 short name such as `RUNNER~1` against its long name).
- `wt-lane.mjs` now also refuses a launch whose directory (or an immediate subdirectory) declares `yarn.lock`, `bun.lock` or `bun.lockb` with a missing `node_modules` or one holding only dot entries (`.cache`, `.bin`, `.DS_Store`), as it already did for `pnpm-lock.yaml` and `package-lock.json`. Every refusal names the host command to run from that directory without `--offline` (`pnpm install --frozen-lockfile`, `npm ci`, `yarn install --frozen-lockfile`, `bun install --frozen-lockfile`) and the `--allow-missing-install` override, so a sandboxed lane no longer retries a registry install while holding the suite lock. A Yarn Plug'n'Play project (`yarn.lock` beside `.pnp.cjs` or `.pnp.js`) counts as installed, and a directory named `node_modules` in any letter case is never scanned as a project.
- The memory index probe warns within the final 15% of its applied byte ceiling, alongside the existing line-headroom notice, without changing findings or exit codes.
- Admission runner and supervisor now use one-way module dependencies, preserving detached-process cleanup and existing admission results without a circular import.
- Admission on Linux installs a child subreaper before executing policy, then kills and reaps detached descendants, including double-forked daemons, before returning. Cleanup survives Node-supervisor death and needs neither pidfds nor unrelated procfs records. Unavailable containment (including macOS and Windows) refuses before policy execution; abnormal containment-owner exit reports an explicit unknown.
- The admission containment owner now ignores interrupt, terminate, hangup and quit signals so it cannot be stopped before its contained descendants are cleaned up, and its shutdown steps are time-bounded so a stuck child cannot hang admission.
- `wt-tsls` CPU budgets now warn only: stopping an over-budget server is disabled until a later version. Individual or combined tsserver usage above 100% of one core for 120 sampled seconds produces one stderr warning with the measured excess and duration, then sampling continues without signalling processes or delaying the client's normal disconnect. Samples run every five seconds using Linux user/system ticks or macOS `ps` CPU time, pinned to the backend's spawn-time identity; polling ends on backend exit. Brief unavailable measurements pause evidence, gaps longer than 15 seconds reset it, and proven idle recovery resets sustained evidence while sibling replacement preserves accepted combined-CPU history. Unsupported platforms and failed measurements explicitly report an unavailable, unenforced budget instead of idle CPU. The existing native-watch bound remains active.
- Retain every artifact-server health responder until proven exited, coalesce unknown process observations, and carry self-read birth evidence across monitor handoffs.
- Bind artifact-server attachments to identity-bracketed health observations, permanently retire exited instances, and use recorded birth identity for CLI stop/restart confirmation.
- Retain unresolved artifact-server processes across monitor attachment changes, and require confirmed exit for every prior attachment before spawning a replacement.
- Keep the artifact session monitor from replacing a still-draining server; defer restart when process-exit evidence is unavailable.
- Release-record and release-push guards explicitly deliver denials to delegates and record `blocked` only when output was emitted. Right-sized spawn keeps delegate style checks context-only with a `silent` journal record; main-session refusals retain their existing output. Other delegate guard notices continue to project context only unless the caller explicitly opts into a PreToolUse deny.
- The lane orphan watcher distinguishes failed `/proc` lookups and listings from unsupported platforms or missing procfs, reports the read error code with a retry notice, preserves pending recovery across unavailable sweeps, and re-announces failures after recovery or a changed error reason.
- The opencode envelope catches stream-log failures when a child closes or reports a spawn error, preserving an earlier integrity refusal and its exit-3 response instead of crashing.
- Artifact-server tailnet detection and remote URL checks try standard Tailscale and WSL PowerShell install locations after PATH lookup, preserving an explicitly configured Tailscale binary. Status names the resolved executable and warns when unavailable detection will reject a known Serve route with HTTP 421. Failed detection retries on the first tailnet-Host request, at most once per minute, and publishes recovered URLs and Host admission without a restart.
- `wt-crossos-dispatch` preview-merge recovery commands preserve the selected repository, including a trailing carriage return, and use the installed dispatcher's absolute path, so they work from another directory. If the worktree root is unavailable, the ancestry refusal and recovery recipe remain visible with an explicit repository placeholder. Paths are shell-quoted for POSIX shells, including Git Bash on Windows; historical collection and release checks remain valid when local `develop` advances or is absent.
- The opencode envelope reports the pool's first failure after draining running tasks, so a sibling's later output-write error cannot replace an integrity refusal or its exit-3 protocol. Successful output-writability probes are regression-tested for cleanup.

### Changed
- wt-sdlc: the "Revise only blocking critic findings" and "Proportionality" sections move verbatim to wt-sdlc-at-act.md, served before the first edit, agent spawn, or second-opinion/independent-analysis skill call; the core keeps a one-line pointer for each and keeps the before-coding sections static
- wt-verify-by-ground-truth: the hosted-platform reasoning and the full three high-impact questions move to the at-act half, which is now also served after gh/glab CI, API, merge and release commands, git push, and npm/pnpm/yarn or changeset publish; the core keeps a one-line anchor for each moved duty (core 8,817 to 7,612 characters)

## [0.197.0] - 2026-10-26

### Added

- Artifact server HTML can opt into owner review and annotation in Orca with `<!-- wt-artifact-server: annotatable -->` as its first non-whitespace content within the first 256 bytes. This mode retains the server's real origin while blocking all page scripts; native `<details>` provides script-free expand/collapse. Default and rich sandbox policies are unchanged.
- Linux lane suite-lock brokers support an opt-in operator-configured offload command for exclusive requests behind a configured queue threshold. Capability negotiation preserves older clients and brokers; framed logs and request-bound completion relay the reported exit while fallback retains the local ticket. Local acquisition and client disconnect cancel the offload process group. See the public suite-lock offload reference for configuration and protocol details.
- Offload execution is bound to a fresh launch capability and a pinned working directory. An independent guardian cleans up after broker disposal, log delivery keeps its deadline under backpressure, stdout bounds are independent of chunking, and negotiation metadata preserves the existing command-size budget.
- The broker captures trusted guardian code before lane exposure and executes it from host-only memory, preventing later checkout edits or file replacement from gaining host execution or forging completion. Guardian and broker group-termination paths remove temporary log directories before killing cleanup owners; already-open log readers preserve output delivery.
- `adopt --set ssh-sign-retry --install` optionally installs a standalone Node SSH-signing wrapper and sets an absent `gpg.ssh.program` (project-local by default, global with `--global`). Only stdin signing retries matched agent failures, once: two attempts total, one second apart, with visible reasons and isolated signature output. POSIX PATH lookup preserves native symlink/`..` traversal. Existing Git values are reported and preserved; `--set all` excludes this opt-in. Adoption locks only its write target and verifies the effective signer and unchanged key-selection configuration with Git after publication, restoring its file and refusing without `WROTE` on mismatch. A concurrent included-config change is detected only if it lands before that postcondition check and changes the effective values; after the check it is the user's own configuration change. Crash-stale locks still require manual recovery; successful exit alone does not establish installation, and key-file contents are not pinned between attempts. Older worktree commands need the documented exact-origin manual migration. Linux fake-binary behavior is tested; Windows and macOS host execution remain unverified.
- The opencode envelope and verifier accept optional caller-owned admission modules through `WT_OPENCODE_ENVELOPE_ADMISSION` and `WT_OPENCODE_VERIFY_ADMISSION`. Their shared deadline-bounded worker runner also serves second-opinion without changing its file protocol. Admission sees the absolute repository and every rendered prompt before any content-bearing task or retry; refusals and hook failures emit one `OPENCODE_REFUSED:` line and exit 3. Each bridge supports a matching `_TIMEOUT_MS` override (default 10000 ms); an unset hook keeps normal execution.
- Both opencode bridges bind admitted request bytes with SHA-256 checks before each launch and retry, and use the same canonical repository directory for policy and process execution. Envelope requests use invocation-unique directories; verifier cleanup failures warn without replacing the result.
- `wt-suite-lock` keeps an append-only ticket journal (`request`, `grant`, `release`, `timeout`, `abort`) joined by lease id, with command exits, lost broker leases and censored unfinished holds. Aborted waits are terminal; lint wrapper argv retains its lint label. `journal --json [--since <ISO>]` reads both generations and reports full-precision wait/hold percentiles. Rotation at 4 MiB retains one previous generation (about 8 MiB per lock root), recovering abandoned rotation and reclaim claims; unavailable telemetry warns once and does not fail acquisition.
- Static-only gates use a separate FIFO semaphore of concurrency one, controlled independently by `WT_SUITE_LOCK_STATIC_LANE=1|0` (default on). `run --static` and the static package scripts use it; the broker recognizes both package commands and their real wrapper argv. Static grants carry a `static:` lease-token prefix and cover only static children: nested exclusive work queues for the main lock, while an exclusive parent's static children remain covered. Status includes its holder and waiting count, with malformed pid/age reported as unknown. Static analysis runs **beside a full suite**, adding CPU load that can raise false reds in timing-sensitive tests; assess that effect with alternating-arm measurements. Switching to `0` restores pre-static classification: bare CLI gates are exclusive, existing light wrappers remain light, the previously unleased `quality:host` runs directly, and broker `quality:*` commands gain no automatic light priority. A client-side switch does not disable a running broker; switching off does not drain running static leases. `--priority release` on a static command always selects the main release queue (and remains unavailable inside lane sandboxes).
- Broker classification uses client-supplied argv, not authenticated execution. The lock is a cooperative scheduler: a non-cooperating client can obtain a static grant for arbitrary work. Refusing a client `static` key is no trust boundary; typed static lease inheritance constrains cooperative nested requests only. Bypass enforcement is outside this change. Older brokers retain their main-queue admission for wrapper argv.
- Suite-lock status now flags a light holder past its class in text and JSON (`lightPastClass`, `lightHoldBoundS`), with a configurable `WT_SUITE_LOCK_LIGHT_HOLD_S` bound (default 600 seconds). Its owning run writes one stderr warning while the command still runs, on direct and lane-broker routes; notices never pre-empt a holder. Lane priority remains host-owned via `wt-lane --lock-priority` or the launcher's `WT_SUITE_LOCK_PRIORITY`, and sandboxed `release` now refuses explicitly with exit 2. A light run granted on the static lane holds no exclusive lock and is never flagged; a static request that queues on the exclusive lock instead (`WT_SUITE_LOCK_STATIC_LANE=0`, or a broker that does not classify the command as static) queues as light and is flagged like any light lease.

### Fixed

- Admission opts out for a missing settings file only after native resolution proves that its profile directory exists. Missing or undecidable profiles, including intermediate dangling symlinks, refuse with a repair remedy. Quoted sibling repository paths retain their original spelling, and second-opinion validates repository symlink/`..` paths natively before launch.
- Portable Codex sandbox-plan tests use an explicit fixture suite-lock root, so building a Linux plan on Windows does not interpret the Windows account home as a POSIX path. Production suite locks still follow the OS account home or an explicit state-root override.
- `wt-crossos-dispatch` refuses `decide` and `run` (including dry runs) when the selected commit does not contain the current local `develop` tip, prints preview-merge commands, and refuses explicitly when the local branch is unavailable.
- Suite locks resolve their default home from the OS account, so HOME and USERPROFILE isolation keeps the shared machine queue. Sandbox brokers and Windows writable-path preflight use the same resolver, absolute state-root overrides retain priority, invalid relative XDG state roots are ignored, and unavailable account homes fail with a named error.
- `wt-tsls` defaults to at most 64 nonrecursive native registrations per compatible Node tsserver (`WT_TSLS_NATIVE_WATCH_BUDGET`). The preload requires a TypeScript 5/6 watch surface and observes the server importing that same compiler module before installing the bound. Older, unknown or incompatible layouts start without these patches and emit one versioned warning; their native watch usage is not capped by the preload. Failed installation restores the original watch methods. Overflow and recursive native requests report `ENOSPC` to TypeScript. Closed program inputs also receive individual TypeScript-owned 500 ms file polls, while the original metadata and directory subscriptions remain active with supplemental TypeScript directory polling. Linux fixture tests with TypeScript 6.0.3 cover mtime-changing dependency declaration and generated-input edits, refreshed diagnostics, and the native budget, including zero. The preload's custom polling scanner, path exclusions and project-layout prediction are removed.
- `wt-tsls` preserves watch persistence, cancellation and filename encodings, and standalone tsserver symlinks resolve their real TypeScript library. Automatic type acquisition is disabled for agent navigation. Linux reports one stderr warning when a tsserver exceeds 25% of `max_user_watches`; `WT_TSLS_WATCH_WARN_PCT` accepts a percentage from 0 to 100. Other platforms explicitly skip the Linux watch census.
- Admission snapshots check every remaining byte occurrence of each live repository spelling, independent of formatting or escaping. Only native proof of a longer existing outside-repository sibling permits it to remain; sibling symlinks back into the repository refuse rather than becoming invalid snapshot paths.
- Admission snapshot hardening refuses every unresolved symlink, preserves native symlink/`..` profile-directory resolution, validates settings container shapes, and rewrites angle-bracket repository references without rewriting comma-suffixed sibling names. Snapshot termination handlers survive repeated signals, handle POSIX SIGQUIT, and bound model shutdown before cleanup. Windows directory read-only limitations and SIGKILL leftovers remain documented.
- Second-opinion, opencode envelope and opencode verifier resolve admission once per invocation: a defined environment value wins (including empty values, which refuse), otherwise the matching profile plugin option supplies the module. Invalid/unreadable settings, conflicting entries and non-string admission values refuse with a repair remedy; absent configuration preserves existing execution. Configured calls scan and execute against a private repository snapshot, excluding `.git` at every level. Absolute repository paths are rewritten on component boundaries; relative paths stay relative to the snapshot cwd. Inputs become read-only before admission (Windows directories remain writable), with separate writable scratch; same-user chmod remains possible. Escaping symlinks, special files and copy errors refuse; cleanup restores permissions and waits for every envelope task to settle. Timeout overrides remain environment-only, and snapshot copying is outside the policy deadline.
- The warn-only `find -newermt` guard now recommends timestamps with an explicit UTC offset to avoid ambiguous local time at a DST fall-back. It also warns on offsetless timestamp literals, accepts timestamps with `Z` or signed offsets (including fractional seconds) and epoch arguments, and stays silent on whole shell-variable arguments whose values it cannot inspect. Shell separators and concatenated quotes respect argument boundaries; single-quoted variable names remain literals. Visible `find` or `bfs` words enable checking subsequent unquoted predicates in the same simple command, including after wrappers, control keywords and redirections. Quoted review text, quoted predicates and shell comments stay silent; backslash-newline continuations are removed before matching.
- Artifact server stop/restart re-read recorded process birth identity immediately before signalling, refuse ambiguous listener identity or unavailable discovery without claiming a stop, and serialize concurrent controllers through replacement readiness. Unavailable birth identity refuses even with `--force`.
- Artifact server shutdown recognizes exited, unreaped Linux processes; unavailable execution-state evidence remains explicitly unknown. Restart readiness now matches the spawned child's PID, port and unique launch token, and rejects a failed or exited replacement.
- Artifact server stop/restart now waits for host-confirmed process exit even after its listener closes or another endpoint answers. Restart rejects malformed health PIDs, and a verified process disappearing before SIGTERM counts as an already-completed stop.
- SSH-sign-retry adoption rejects invalid UTF-8 Git output before decoding, preventing distinct signing keys or signer commands from comparing equal through replacement characters. Refusal restores the original config inode via a retained hard link, preserving bytes, special mode bits, owner and ACLs. Filesystems that cannot retain that identity refuse before publication; rollback failures explicitly report incomplete restoration and retain the original backup.
- The model-fallback hooks no longer re-read the whole parent session transcript on every agent spawn or stop. A per-transcript cache in the plugin state directory lets each call read only the bytes appended since the previous one plus two 4 KiB check windows; a missing or outdated cache entry, a truncated or replaced transcript, or any cache error falls back to a full scan with the same warnings; an in-place rewrite that keeps the transcript's identity is not detected. The full targets-only scan itself now searches raw bytes and decodes only matching lines.
- A sub-agent guard notice now always carries a string hook event name (the guard's own, else the triggering event); when neither is a string it delivers nothing instead of an invalid envelope. The gate-evidence guard keeps its sub-agent skip as a visible guard-level return.
- Opt-in idle enforcement now works on a full Linux host, where the kernel's `kthreadd` (PID 2, PPID 0, kernel-thread flag) previously made idle evidence unknown. The idle scan now reads each path once in exact form for both identity and metadata, so Windows file ids beyond 2^53 no longer collapse, and the Linux `/proc` readers build POSIX paths on every host. Outside Linux, idle evidence stays named unknown and the lane is never idle-stopped.
- Admission policies now run inside a child process with piped, discarded stdout/stderr, so direct writes to descriptors 1 and 2 cannot corrupt either opencode bridge's one-line refusal. The shared runner preserves second-opinion's refusal-file protocol and worker failure handling; the deadline terminates the child and its worker even during synchronous loops, without waiting for descendants to close inherited output pipes. Processes a policy detaches are not stopped. Send policy diagnostics to a file.
- The lane launcher's brief gate check no longer refuses a `## Gates` section written as `pnpm run <script>`: every pnpm script it accepts as `pnpm <script>` is now also accepted in the `run` form, and `pnpm exec vitest run` counts as a runnable gate (a script named `exec` run as `pnpm run exec` does not). A Gates section whose only commands are other scripts (`pnpm run build`) is still refused.
- The rm critical-path guard (and the suite-lock bypass guard sharing its parser) now fails closed when classifying heredoc data. It skips only one fully terminated, standalone leading `cat` (optionally redirecting to a literal path) or `git commit -F -` heredoc with a plain alphanumeric/underscore delimiter, optionally quoted whole, and simple command lines afterward. CR, backslashes, complex expansions, backticks, here-strings, arithmetic, compound syntax and any uncertain command line preserve the entire input for checking. This replaces the partial Bash span reader that could hide executed commands at neighbouring grammar boundaries; complex but valid heredocs can now produce conservative refusals.
- Idle enforcement recognizes the visible namespace init (PID 1, PPID 0) as valid ancestry, so a successful native census can certify a readable lane family instead of permanently suppressing idle enforcement. Before reading that census, it verifies that `/proc/self` names the supervisor's own PID; mismatched or unavailable namespace evidence is named unknown and cannot trigger an idle stop. Other invalid parents and unreadable PIDs remain conservative unknown evidence; the enforcement-off timeout path is unchanged.
- A living lane descendant now prevents an opt-in idle stop even without CPU progress, protecting work sleeping in the suite-lock queue. Zombie (`Z`) and dead (`X`) descendants do not count as living for idle protection. Once no living descendant remains, a known silent lane still reaches its idle stop; the hard lane timeout continues to bound live-child stalls, and enforcement-off behavior is unchanged.
- Lane idle enforcement remains **EXPERIMENTAL**, off by default (explicit `--idle-timeout <seconds>` opt-in). Its activity signal includes per-family Linux fault counters, directory changes and read-only symlink-target metadata; supervisor aliases are excluded by device/inode identity, and unreadable identities or ancestry yield named unknown evidence. Sampled counters cannot reconstruct all between-poll work. Timeout/grace/extensions use the base max-mtime and process-presence signal independently of idle-only measurements, including the base Linux reader's first-parent observation; enhanced process counters and validation use a separate opt-in read.
- Rules-on-demand's `check-rules` excludes startup from the timing deadline, never reports an already delivered answer as a timeout, and reports a worker that never answers after at least 5 seconds.
- Warn-only guard notices now reach the sub-agent whose command triggered them, as hook additional context (previously dropped for every sub-agent unless a guard opted in); permission decisions still never reach a sub-agent, and the live-config-tree guard's warning follows the same path
- Include the required event name in version, commit-gate, and release-push responses, and make the rule-convention writer own its event, so Claude Code can apply hook denials and notices.
- Artifact server pages no longer all carry the tab title "Markdown artifact". A Markdown page is titled by its first ATX heading (inline markup stripped, headings inside code fences and empty headings skipped, capped at 120 characters), else by its file name; a directory listing leads with the directory's own name (`reports/ — /artifacts/reports/`), and the root index is titled `/`.
- The delegated arc watcher classifies background notices predating boot or session-process start as `ORPHANED BY RESTART` once across polls and watcher restarts, instead of repeatedly requesting relays to dead agents. WAKE and orphan lines print an absolute-path acknowledgement command in the existing wake scanner; raw-agent acknowledgements persist independently of retry state. Replay accepts explicit restart boundaries, unknown boot evidence is diagnosed, and WAKE clocks now mark UTC. An orphan older than the 24 hour relay ceiling is settled silently (decision recorded, nothing printed; the scanner lists it as stale), the once-only decisions directory is pruned of files older than 7 days at write time, and `--ack` with anything but a raw agent id says `not a raw agent id: <input>`.
- The concurrent-test guard's lock-coverage check now resolves `cd`, `pnpm -C` and `--dir` targets, and walks up for the Vitest config, in Git Bash path spelling on every host, so a Windows drive-letter working directory or home (`C:\repo`) is read as `/c/repo`; a working directory or home that is not a drive-letter path (a UNC share, a drive-relative path, a bare `C:`) leaves a relative target unresolved, and the journalled run directory is recorded as unresolved. A drive-letter target (`cd C:/x`, `pnpm -C C:/x`) under a Windows working directory or home is likewise left unresolved. The `C:\` to `/c/` rewrite moved into the shared `git-bash-path.mjs` module, used by this check and the critical-path `rm` guard.
- The lane-wait deadline-outcome test fixture now runs every case under both POSIX and Windows path spellings, so its expectations no longer depend on the host's path module.

## [0.196.1] - 2026-10-18

### Added

- `wt-rules-on-demand` can serve chosen rules to chosen agent types at sub-agent start: `WT_ROD_PRESERVE_RULES` (`type=rule[,rule...][;type=...]`, in a project's settings `env` block) makes a `SubagentStart` hook place those rules in the sub-agent's first context in the engine's exact served form, so its first matching action is not refused. Rules resolve as the engine resolves them for the session (nearest project copy, static duplicates excluded, unreadable directories empty) and are read fresh at every start; when the sub-agent's directory differs from the session root, a rule is placed only if both roots give the same text. The injected text stays within 9,500 characters; a rule that does not fit is skipped whole, and one line names the listed rules not placed and why, up to a 600-character cap. Unlisted or unknown types get nothing, a failure injects nothing and never blocks the spawn, and SessionStart names the configured types.

### Changed

- Marketplace plugin version in this release: `wt-rules-on-demand` 0.1.3 (rules served at sub-agent start). Update it with the plugin for the change to load.

## [0.196.0] - 2026-10-18

- Lane integration now certifies the pending merge from a detached checkout of the target commit, using its quality entry, checker, configuration and existing installed dependencies. The target owner checker measures pending-merge inputs and must return a per-run execution receipt; missing checks refuse with a remedy. Candidate configuration is never swapped into the certification runtime, and compliant checker/configuration deletions integrate. Failed rollbacks report changed HEAD, tracked changes and new untracked residue; the certified working tree must match a rebuilt private index. Forced integration and changelog-only conflict resolution use the same certification. Every added or changed function must meet the owner limits (40 lines, complexity 10, no explicit `any`); only provably unchanged functions retain existing violations. Checks independently assert the required rules, include extensionless Node shebang scripts and case-variant code extensions, distinguish positional block scopes and method modifiers, and judge moved files as added code. Exemptions name exact target-owned paths, so fixture/vendor directory names confer no exemption. Documentation symlinks remain usable. Cross-OS quality uses explicit first-parent history without an environment skip.

### Added

- SDK pilots can wake their launching session through a dedicated, fenced SendMessage query when an unexpired Definition-of-done decision request is published. Parent identity includes its session ref unless an explicit bare-name reason is logged; launch checks the effective peer registry and card-id alphabet. Windows wakes include Git Bash and PowerShell commands. The input hold starts at the correlated send result or the turn result, including denied and no-call turns, and a timeout during that hold preserves an already-ended turn's outcome. Wake outcomes and usage are reported separately, and the request log remains the fallback signal. A wake is an unauthenticated pointer; only the parent's `decide` invocation can bind a reading. Short canonical bodies are sent verbatim, with at most three attempts only for denied or no-call receipts before any send is admitted.
- `wt-rules-on-demand` can skip its refusal round for exact agent types listed in `WT_ROD_NO_REFUSE_AGENT_TYPES` in a project's settings `env` block, delivers matched rules with the result, and names the configured types at SessionStart. One synchronous decision immediately before the act checks current membership and evidence; main calls and in-flight resumes retain refusals. Spawn types are learned independently of configuration in arrival order and survive setting changes; ticketed environment reads and gap-only, single-flight lookups preserve newer evidence. The decision reads nothing from the host and logs only after the act has started. A spawn completion that can no longer be ordered clears the identity's type. At most 32 host list requests may be outstanding, counted until the host settles them, so 32 requests that never settle keep every later unknown identity refused, with or without a host clock; retry deadlines back off from 1 to 60 seconds and are never evicted before they pass. Resumes past the 256-identity bound suspend every waiver until they settle. Unreadable spawn results invalidate the resolved identity. A rule file whose name cannot be read as text refuses every tool call until it is renamed or removed, instead of silently leaving the rule set.
- SDK pilots can wake their launching session through a dedicated, fenced SendMessage query when a Definition-of-done decision request is published. Parent identity and permission class are explicit launch flags; only the parent's `decide` invocation can bind a reading. Wake outcomes and usage are reported separately, and the request log remains the fallback signal.

### Changed

- Marketplace plugin versions in this release: `wt-rules-on-demand` 0.1.2 (the per-agent-type refusal opt-out, compaction detection, and the judge changes listed below) and `wt-secret-guard` 0.1.7 (the guard's notes reach the model). Update both with the plugin for the changes to load.
- Shorten seven bundled rule texts by compressing grammar and removing incident narrative while preserving directives, headings, thresholds, and required wording.
- Rules-on-demand delivery omits the leading adopt provenance stamp while preserving directive text; transcript drift comparisons normalize provenance and static cost uses the harness comment model.
- The pilot suite can be adopted once per user config dir (`adopt --set agents --global`) instead of once per project: the watchdog pairing works there too, `pilot-wave` resolves the project copy first and the user copy second, and the docs ask for one copy per name because a project copy shadows the user copy. A watchdog now reads extra project tells from `.claude/watchdog-tells/<watchdog>.md` when the file exists, so a project keeps its own tells without editing the adopted definition. The pilot definition carries the duties it needs from the shipped rules (labels and dependencies before starting, step-back routes with priors, escalations that name a recommendation, refuting a stated cause, the cross-platform verdict, the five report sections with a pasted e2e) and warns that an isolated delegate tree can be removed under a running external lane.
- `wt-suite-lock`: a declared P0 is now served before P1/P2 tickets that have waited more than an hour, whether they queued before or after it. Aging still lifts a P2 to P1, but a P1/P2 ticket no longer ages to P0 until 16 declared-P0 admissions (light or exclusive) have passed it since it queued; after the 16th it ages to P0 as before and is served in queue order, so declared P0 work can pass a waiting ticket only a bounded number of times. The count lives in a `p0-grants` file beside `light-grants` in the lock directory; if it is lost or unreadable, tickets age as they did before. A P0 admission whose count cannot be written removes the file instead (every waiting ticket then ages as before, with one warning line); if even that fails, the P0 run reports an error rather than overtaking uncounted. The new order applies only once every queued client runs this version: while any queued ticket comes from an older client, every client keeps the previous order, and `wt-suite-lock status` says so in one line (`levelOrder: "legacy"` in `--json`, `"bounded-p0"` otherwise). Status now shows the level a ticket is actually ordered by, so an aged P1 still inside its P0 budget reads `P1`, and `P0 (declared P1)` once the budget is spent.
- `wt-lane --lock-priority P0|P1|P2` sets the suite-lock level at which the lane's gates queue on the host, so a lane working a P0 card no longer queues as P1 (without the flag the ambient `WT_SUITE_LOCK_PRIORITY`, else P1, applies as before; `release` is refused).
- The adopted `pilot` now runs without the CLAUDE.md and rules prefix (`omitClaudeMd: true`), which keeps each of its calls far smaller, and reads the project's own `CLAUDE.md` or `AGENTS.md` at intake instead. Rules a project serves at the act still reach it.

### Fixed

- Parent-wake guidance now directs the parent to run the wake's exact absolute decide command, filling only the DoD and reading; the Watch docs explain the byte-exact fence and keep lane-written command paths untrusted.
- The parent-wake end-to-end fixture supplies a local board contract and in-memory routed-card stub, recording each finding in the fixture's `routed-findings.jsonl` so routing can proceed without a real board.
- Parent-wake receipts report unconfirmed delivery after an admitted send without a correlated result, or after a non-hold recipient notice; approval holds remain not delivered and unconfirmed sends never retry.
- Parent wakes recheck deadlines and aborts at deferred query launch and send admission, retain recipient notices received during the final drain without promoting late transport success, and reject whitespace or attribute variants of body markers.
- Run cost on Windows: a worktree whose path continues beneath a regular file now has no identity there too. Windows reports such a path as missing rather than "not a directory", so the walk now checks that the resolved ancestor is a directory before keeping the rest of the path.
- The artifact server's health probe opens a new connection each time instead of reusing a pooled keep-alive socket, which may belong to a server that has since stopped.
- The artifact server's health probe always answers within its timeout. A reply cut off after its headers used to leave the probe waiting forever, and so did a reply that keeps sending bytes without ever finishing. Now the probe reports that the port's owner is unknown: at once for a cut-off reply, and when its timeout runs out for one still unfinished, the same verdict a reply that starts too late already got.
- Adopt reporting (research preview): partial post-refresh re-checks overlay confirmed statuses while retaining unreached findings and prior orphans; only a successful re-check covering every previously checked filename supersedes them. Live symlinked agent templates count as shipped files, while dangling links and directory targets remain excluded.
- `wt-lane-wait` distinguishes its own wait budget from a lane timeout: a verified live worker now reports `WAIT BUDGET ENDED` and exits 125. Unverifiable process identity is explicitly unknown, and a surviving child is named separately. Terminal lane exits still propagate; supervisor deadline/abandonment records no longer get confused with the waiter's cap. CLI help and pilot/external-lane guidance document the outcomes.
  **Breaking:** `LANE TIMEOUT exit=124` is removed. A pending terminal publication with a live worker changes from `LANE DIED` (exit 1) to `WAIT BUDGET ENDED` (exit 125). Update output parsers and re-adopt the scripts and the pilot template together. Abandoned records add `cause=timeout|idle|owner|grace-error` from `decisionSource`; non-running budget lines add `state`, and decision-needed lines also include `timeoutAt` and `decisionDueAt`.
- `wt-rules-on-demand`: rules served before a compaction are served again after it even where the host does not dispatch `session.compact` to the plugin (managed machines since Claude Code 2.1.299). When the main context is created, the plugin notes where the session transcript ends; it then reads only the `compact_boundary` rows the host writes there afterwards, at every main turn end, at the first sign of a turn that the live window's input tokens fell or went absent, and, while a rule counts as served, once at the first event after a turn end when no reading has completed since it (at most one more child per turn). The end is noted before the conversation is read, so a compaction between the two is not missed. Because the row is written just after the compaction ends, an empty reading after a sign, and every dispatched `session.compact`, starts a few follow-up readings over up to 10 seconds that a turn end does not cancel. A boundary not seen before resets the context under the reason `compaction-detected` (counted in the context journal `resets`); a session id that changes under the main loop (`/clear`) resets it under `session-changed` and follows the new transcript, unless the new id names the same file, which is adopted with no reset. The conversation text no longer decides: a summary quoting a served rule does not hide a compaction, and a block another plugin rewrote with no compaction is never reset. The transcript is read by `node` running the plugin's `scripts/compact-boundary.mjs`, one child at a time, each reading starting where the last one stopped and bounded in time; a transcript replaced, truncated, or rewritten before that point is read again from its start, counting only boundaries dated after the previous reading (also on the readings that continue a re-read stopped by its time budget); a line over 256 KiB is skipped and the next reading resumes past it; and an unreadable transcript prints one progress line and the next good reading catches up. Each host read on this path, and the conversation read at `prompt.context`, counts as unreadable when it has not answered within its deadline, so a host call that never answers no longer holds later tool calls and prompts (the transcript reading's deadline covers its session and environment reads too, and a preparation past it pauses the readings until the next turn end); a live-window reading past its deadline pauses the mid-turn readings until a turn end reads it again. A dispatched `session.compact` and its own boundary reset once. Its tests that create git history no longer read the global git configuration or `GIT_CONFIG_COUNT`, so a machine that signs commits does not fail them.
- `wt-check-commit-signatures` rejects dash-prefixed revision ranges and terminates Git options before revisions, so Git help opening successfully on macOS or Windows cannot silently pass the signature guard. `wt-crossos-dispatch` also refuses option-like values forwarded to Git or GitHub CLI and hardens revision lookup and release-range traversal.
- `wt-lane` refuses code-writing session briefs without a level-two Gates section naming a runnable gate, before creating lane state. The refusal gives a pasteable gate command; pilot-owned and read-only review lanes are exempt, and `--no-gate-section <reason>` records an explicit read-only opt-out beside the brief hash in the run log.
- The default-on prompt-cache keepalive yields to native idle compaction for eligible large one-hour-cache contexts, reading the token floor and compaction switches from its environment and per-key settings precedence. Due requests also skip expired known-TTL caches at startup and after sleep/resume. The regression `does not count synthetic assistant records as activity and records an uncallable wake` now uses one-hour evidence and expects an expiry skip instead of the former second wake at 100 minutes; unknown-TTL synthetic outcomes retain that second wake. Legacy state backfills context and writer provenance, streamed usage rewrites do not count as work, and orphaned pending requests become `unresolved`. The monitor guide and known-issues now describe the default-on behavior and these gates. It assumes native idle compaction only when feature-flag fetching is on (no fetch opt-out switch, no third-party provider unless host-managed), scopes one-hour evidence to the latest model, treats an unknown latest timestamp as unknown freshness, and counts usage and TTL counters only as finite numbers.
- The concurrent-test guard no longer counts a run that waits for the suite lock as contention. A test start the lock covers (a Vitest config whose global setup takes the lease, or a `test` script that wraps it) next to runners that are all the live lock holder, a live queued waiter or their descendants is journalled as a queued start. Stale or unreadable lock records cannot prove membership; anything outside is still journalled as a warning with its count. Lock-domain overrides and disabled leases bypass coverage, and ambiguous lease settings read as unknown. `vitest --version` and `--help` are no longer treated as test starts, and when one command starts several runs the least covered one decides. Each journal record says how the start and the live runners were covered, with the run directory and call id (never the command text), so a firing can be classified without the transcript. Warnings stay journal-only, for main sessions and sub-agents alike.
- The always-on lane orphan watcher now delivers persistent, owning-session completion notices for session and pilot lanes across project roots and watcher restarts. First use baselines existing exits without flooding the session; the announced archive is bounded and independent of the config directory. Completion lines precede persistence, allowing retry duplicates after interruption instead of lost output. Old records are skipped before reading, unreadable paths are isolated and reported once, and archive writes remove other sessions' regular archives untouched for more than seven days.
- Run cost on macOS and Windows: OpenCode lane usage is read from the documented session store (XDG_DATA_HOME when absolute, else the home directory's .local/share/opencode, USERPROFILE on Windows) instead of being reported unverified, and session rows recorded under the worktree path as passed or under its resolved real path are both attributed.
- Run cost attributes OpenCode lane rows by the directory spelling the lane was actually launched with, not by a guess made when the report runs. Before the OpenCode process starts, the launcher writes a create-once launch record beside the lane's usage receipt (`<receipt>.launch.json`: the `--dir` as given, its real path, the evidenced spellings, the store kind and the launch time). The receipt queries every evidenced spelling and states whether an alias still resolves to the same real path when usage is captured. Rows under an alias are counted only when that binding stayed stable; otherwise they are listed as unknown with the reason, and the lane call reads missing. A private store with no receipt, or an unusable, stale or mismatched launch record, now reads missing instead of falling back to the shared store. Lanes started by this version are marked in the run timeline (`launch_evidence`): for them, no receipt and no launch record also reads missing. Only unmarked lanes from older runs keep the previous real-path fallback. A session row that falls in no lane window is priced as unmatched only under the worktree's real path; under any other spelling it is listed as unknown. Only evidence the reader accepts takes part: a rejected receipt does not withhold its sessions from another lane, a lane whose end time was never recorded keeps its observed receipt rows and stays incomplete, and shared-store rows with invalid token counts are listed as unknown instead of being priced. The run timeline records the worktree's real path, and a report computed against a different worktree is refused instead of priced. A worktree has no identity, and reads unavailable, when its path contains `..` and no longer resolves, when it is a dangling link, or when one of its components is a file. A deleted worktree under a live symbolic link resolves through that link.
- The SDK pilot runner log names a designed phase-session close as `phase session N closed after phase <x> accepted`, once per session, including a session that ends on its own after the phase is accepted. A real stream error after initialization still logs as `phase session N: SDK stream error: …` and fails the run as before; the distinction comes from the runner's own record of refusing a call past the accepted phase, never from the error text.
- Lifecycle timeout control retains ownership from launch through receipt publication, waits on running lanes before another decision, and permits independent critic-slot recovery with aggregate receipts; routed ownership or receipt blockers end the pilot with blocked-run evidence preserved in local and archived summaries.
- Recover attested red VERIFY gates with plain canonical remediation markers: runner-derived gate blockers are exempt from same-finding recurrence while blocking-count convergence still bounds retries, and exact extracted test names remain valid even when shaped like gate markers. Route independent follow-up cards with safely escaped provenance and preserved dependency-verification status after creation.
- Protect SDK pilot owner drafts across staging and review, honor repository quality gates, and carry decision rules into planning and reports.
- SDK pilot reports are classified partial only from the draft the report edge judges: a refused draft (for example one that numbered its acceptance criteria) no longer forces `Partial:` onto the corrected report, and a criterion the parser cannot find is refused as a schema problem instead of counted as unmet.
- SDK pilot `cost.json` now counts the GPT lane. When a lane's OpenCode process closes, its usage rows are read from the lane's private session store before the sandbox deletes it, and written as a receipt beside the lane log in the host-owned lane directory. Each phase gains `lane` (the lane's own models and dollars) and `lane_share` (its share of the phase's billed tokens and dollars, or the reason a dollar share cannot be given). `coverage.lanes` lists expected, counted and missing lane calls; coverage reads `complete` only when every lane call was counted from its own receipt, so a missing, failed, shared-store or orphaned lane call reads `incomplete`.
- `wt-crossos-dispatch.mjs run` and `collect` no longer make you wait for the slowest operating system before you can read the others. While the run is in progress, each job prints an `EARLY JOB <job>: green|red …` line as soon as it finishes, in the order the jobs finished, and a red job adds one `EARLY TEST <job> [gating step: …] <test>` line per failed test. Once every job of an operating system has finished, one `EARLY OS <os>: green|red (<jobs>)` line follows. A red operating system also gets an early card draft, `<sha>.<os>.card.md` (announced by `EARLY CARD DRAFT`), so an Ubuntu or macOS failure can be acted on while the Windows shards are still running; the aggregate `<sha>.card.md`, written when the run completes, stays the complete one. `gh run view --log` refuses job logs until the whole run has completed, so early logs are read through `gh api` from GitHub's job-log endpoint, and the step of each failed test is recovered from the job's step times; the final summary still reads `gh run view --log` once the run has completed. The final `JOB`, `BLOCKER` and `RESULT` lines and the exit codes do not change, and a failure in the early report prints `EARLY REPORT UNAVAILABLE` without changing them.
- `wt-rules-on-demand` offline judge (EXPERIMENTAL, measurement-only): `judge` now defaults to the `sonnet` model. Measured against blind-labelled real transcripts, `haiku` was wrong on most of the cases it decided and called violations where none occurred. `score` adds a violation-detector line (violation precision and recall, no-violation precision, share of determinate cases decided), and extracted cases now say whether the excerpt hit its budget (`excerptBudgetHit`) or only had single items cut (`itemsCut`), next to the existing `truncated`.
- SDK pilot and executor sessions now receive the repository's committed contributor guides, declared gate commands and plugin validation commands in their first prompt, read from the commit the run started from so a lane cannot change them mid-run. When the pilot writes its plan it is also told the checks the repository declares: a check the repository guide makes mandatory for the change cannot be marked not applicable, and when the guide and the declared gate file disagree on a command the plan runs both. The pilot runner accepts --stop-after <phase> to end a run after one phase, and refuses a phase the card's route never leaves.
- `pnpm quality:delta` and `pnpm quality:baseline` no longer print coverage numbers from an older run as if they described the current tree. The coverage run now writes `coverage-stamp.json` beside `coverage-summary.json`, naming the git tree it measured, whether that tree had uncommitted changes, and whether the whole suite ran (every test file of every project, with no file, project, shard, test-name or changed-files selection). Before running the other linters, both commands refuse a summary with no stamp, one measured at another tree or on uncommitted changes, one whose tree changed during the run, one from a partial run, and one written by `--merge-reports`; the refusal names `pnpm quality:coverage`. Edits made after a clean full run are not detected. The release quality guard's refusal now says that a full coverage run on the same tree must precede the delta.
- The secret guard's notes now reach the model. The measurement-mode warning on a guarded credential-file read (`WOULD BLOCK; executed in measurement mode`), the note explaining that a `secret:<kind>#<id>` token is not a secret, and the count of rewritten references were appended to a tool result's `text`, which Claude Code does not read back from a hook. On a real host (Claude Code 2.1.287, Bash calls) neither the warning nor the redaction note reached the model, and on a refused call the warning was silently dropped; the rewrite count travels the same way and was not probed separately. A refusal now ends with a warning that does not claim the command ran (a refusal can come before anything ran), and an answered call carries the notes as context the model reads right after the result. In that probe the old shape exposed no raw value: Claude Code honoured the refusal and ignored the extra field. The guard now scrubs its assembled answer once more, so its own wording joined to a result or a refusal can no longer complete a held value.
- The `pilot` template's Report step no longer moves the card to Done. A pilot whose branch is READY leaves the card In Progress and records `READY` with the branch and the tip in the card's metadata; Done is moved at the merge, by whoever merges. The `pilot-orchestrator` template says the same and treats a READY card as delivered rather than open work in its stop test.
- A test now refuses a shipped PreToolUse or PermissionRequest hook entry that current Claude Code cannot use: a malformed entry (missing `command` or `url`, unknown `type`, a `timeout` that is not a positive number, a non-boolean `async`) makes it load none of the plugin's hooks, and an uncompilable regular-expression matcher or an unparseable `if` makes it skip that hook, which `claude plugin validate` does not report. The host validator test now also covers the nested launch-agents plugin.

## [0.195.1] - 2026-10-12

### Fixed

- The secret guard (`wt-secret-guard` 0.1.6) no longer stalls on long inputs. Nine pattern checks whose run time grew faster than the input (word segmentation, JWT, private-key, email and prose-punctuation detection, trailing backslashes and newlines, heredoc context, template references) are replaced by linear scanners, and the op-output and environment-dump captures now run in linear time. A long credential, several long credentials, and a credential after a long non-matching prefix are still found and captured whole.

## [0.195.0] - 2026-10-12

- `wt-second-opinion` now optionally checks `WT_SECOND_OPINION_ADMISSION`, an absolute ES module path whose default `admit({ repo, request, env })` returns `null` or a refusal string, before starting a model or sandbox. Admission and launch share canonical paths; output naming the request is refused without modifying it. Invalid configuration, module failures and timeouts refuse closed with stderr and a completed output file ending in `EXIT=3`, replacing stale success even on a read-only output file; the 10-second import/admission deadline is overridable through `WT_SECOND_OPINION_ADMISSION_TIMEOUT_MS`.
- Lane timeout decisions and extensions now emit matchable run-log receipts and record the full unattended bound. Known idle lanes default to abandon at their timeout; an observe-only idle watchdog records silence and warnings, with explicit `--idle-timeout` enforcement using `EXIT=126` and `TERMINATION=idle`.
- Actionability snapshots now accept spills up to 64 MiB and publish atomically, retaining a newer acquisition when an older writer finishes later. Refresh uses 5000-card pages, bounded stable re-scans and a 90 s default deadline (`--timeout-s` or `WT_ACTIONABLE_REFRESH_TIMEOUT_MS`), including HTTP aborts and forced parser termination. An unrefreshable reading passes Stop with a diagnostic. Projects may opt into throttled detached refresh with `"actionableAutoRefresh": true` in their board pointer; nested Stops use that ancestor project's state and refresh cwd, and guard journal evidence records snapshot age, producer reason and refresh status.
- PostToolUse producer reads declare the same 90 s computation budget, and their hook host allows 95 s including cleanup. Large boards using a project parser no longer hit the former 10 s host cutoff; a killed read can be recognized once its recorded deadline expires.
- Refreshes finishing past their bound after publication now preserve the snapshot while reporting the overrun on stderr and exiting 1. Stop also recognizes expired detached launches that never wrote a producer heartbeat. Unrefreshable diagnostics require a live or unknown mandate and appear once per failure heartbeat per session.
- The secret guard (`wt-secret-guard` 0.1.5) no longer writes a console line for each scrub or forwarded redaction. Each kind of failure notice appears at most once per session, and a failed notice never interrupts a protection decision. Its two Atrium speak adapters can now carry one exact first-part release line for an issued token in root `text`, while active code-bearing inputs on every tool (including numeric codes, with or without release grammar), raw or base64 non-ephemeral held values in content fields or keys outside issued-token spans, standalone six-hex words outside the line, other tools and fields, and decoded nonliteral grammar (including NEL, default-ignorable and format characters) remain refused; the host's root tool name is exempt from held-value scanning, and owner-origin confirmation is still required.

## [0.194.1] - 2026-10-12

### Removed

- The work journal's hooks are removed: nothing records project acts any more at PreToolUse, PostToolUse, SessionStart or Stop, and a session start no longer prints the journal digest or its `retire-progress`, `setup-board` and "no acts recorded yet" notices. Commits already live in Git. The hook script, its recorder, Git-capture and lifecycle modules and the default recorder configuration are deleted. `wt-work-journal.mjs` stays, marked retired, so an existing journal can still be read, verified, restored and exported (`show`, `digest`, `verify`, `restore`, `unlock`, `export-closed`).

## [0.194.0] - 2026-10-12

### Added
- **EXPERIMENTAL:** The adoption SessionStart hook now refreshes proven-unedited stale rules
  and agents itself through `adopt --install --refresh-only`, using unique same-directory temps
  and atomic rename, then re-checks disk and reports one line across both sets. It skips detected
  body/head edits, noncanonical banners, absent copies and settings, and excludes duplicate,
  misplaced and unverified findings per file. An edit or removal after the final byte re-check
  and before rename can still be overwritten or recreated; no portable compare-and-swap exists.
  `notice-only` and PostToolUse keep their existing behavior. Adopted orphan names are reported
  with a quoted POSIX-shell removal command (Bash; Git Bash on Windows) and never deleted.
  Linux isolated-fixture and concurrent-process proofs cover this
  increment; real-host E2E and macOS/Windows execution remain pending.
- `wt-secret-guard` 0.1.5 now warns when a write is about to store a redaction token as literal text. A token is the placeholder the guard puts in place of a masked value; written into a file it stays a placeholder forever. When Write, Edit, MultiEdit or NotebookEdit content, a git commit message (including a `-F` message file of at most 1 MiB) or an Atrium message carries one, the model is told after the call how many tokens went in and asked to repair the text with the plain word it meant. The hook never blocks and never shows a token or a secret. The guard's own tests, fixtures and docs are exempt. Editor, template and piped commit messages are reported as unscannable rather than clean.
- `wt-rules-on-demand`: every verdict record now carries an applicability label (applicable, not applicable, no act, or unknown). A model window that closes with no call records "no act" without calling the judge. A rule already served in a context is not injected again, but each later matching act still gets its own record, with `later: true` and `servedDeliveryId`; an unchanged retry of a refused call counts as one act. `compliance-report` shows the applicability counts and the later count per rule.
### Changed
- Pilots now wait for toolbox-launched lanes through the bounded launcher-record waiter; lane-written `EXIT=0` log lines and report files cannot signal completion. Re-adopt the pilot template to pick up the guidance.
- The `pilot-wave` skill gains a "Which pilot" section: the adopted harness pilot is the default, and the SDK pilot, still EXPERIMENTAL, is launched only on an explicit request for an SDK trial. The section names what would change that choice: a complete real SDK run, measured and published. `sdk-pilot` and `delegation-chain` point at it.
### Fixed
- The adoption SessionStart hook writes only when `hook_event_name` is exactly `SessionStart`; a missing or different event keeps the message and writes nothing. Before this fix, during development, a test that spawned the hook with the developer's real home directory and an event-less payload made it refresh four adopted agent copies in that home; they were restored from the tagged releases the same evening. Every test that spawns the adopt hook, its shim or a writing installer must now run with an isolated `HOME` and `CLAUDE_CONFIG_DIR`, and a structural test refuses one that does not.

### Maturity and known limits

- The adoption hook's automatic refresh is **EXPERIMENTAL**. Known residual, rated HIGH by the cross-family review: an edit or a removal made to an adopted copy after the hook's final byte re-check and before its atomic rename can still be overwritten or recreated. No portable compare-and-swap exists to close that window; it is documented in the adopt skill, not removed. The refresh was proven on Linux with isolated fixtures and concurrent processes; a real-host end-to-end run and macOS and Windows execution are not yet exercised.
- The release eval gate fails one case, `external-lane-names-launcher`, as it already did on 0.193.0: the case still asks the model to state that the lane launcher writes an `EXIT=` marker after its timeout, which the launcher no longer does.

### Quality

Minor release: measured on the release tree against the 0.189.0 baseline (`node scripts/quality.mjs delta`; the baseline was not refreshed at 0.190.0 through 0.193.0). No judge regressed against that baseline. Against 0.193.0's figures: ESLint warnings rose from 645 to 647, still below the ratchet ceiling; line coverage 81.67 % to 81.75 %, branch coverage 73.24 % to 73.30 %, duplication 2.157 % to 2.153 %; the other judges are unchanged. Coverage comes from this release tree's own test run (12483 passed, 26 skipped).

| Judge | Total before -> after | Delta |
|---|---:|---:|
| Cyclomatic complexity | 126 -> 120 | -6 |
| Cognitive complexity | 268 -> 185 | -83 |
| Biggest file (lines) | 2719 -> 2719 | 0 |
| Longest function (lines) | 700 -> 628 | -72 |
| Max depth | 7 -> 7 | 0 |
| Max params | 7 -> 7 | 0 |
| ESLint warnings | 684 -> 647 | -37 |
| Duplication % | 2.4324 -> 2.1527 | -0.28 |
| Knip issues | 196 -> 188 | -8 |
| Dependency cycles | 2 -> 2 | 0 |
| Coverage lines % | 78.61 -> 81.75 | +3.14 |
| Coverage branches % | 69.76 -> 73.30 | +3.54 |

## [0.193.0] - 2026-10-11

### Added
- Report shipped `SKILL.md` bodies above 8000 Unicode characters in `pnpm quality`
  (`WT_SKILL_SIZE_WARN_CHARS` override), with sizes and guidance to move sections to
  `references/` and keep the body short. This is informational while existing shipped
  bodies exceed the default. The invocation-time `wt-skill-size-guard` hook was removed
  before release to avoid adding latency to Skill calls. Adopt has no user/project
  skill-directory scan; delegation-chain retains section-scoped reading/delegation guidance.
### Changed
- The `pilot` and `pilot-orchestrator` agent templates now set `observeSubagents: false`. The pilot and the orchestrator keep their own watchdog, but the sub-agents they spawn (critics, reviewers, implementers) no longer each get a copy of it. Before, Claude Code paired every spawned sub-agent with its own watchdog by default, so one pilot run started one extra watchdog per sub-agent; a pilot that the orchestrator spawns should still get the pilot watchdog from its own definition (read from the Claude Code 2.1.296 source, where an agent's own `observer:` is paired before any inherited one; not exercised by a run). Measured on Claude Code 2.1.296 with a parent agent spawning one sub-agent: two watchdogs started without the key, one with it. Re-adopt the agent templates to pick it up.
- The `pilot-watchdog` and `pilot-orchestrator-watchdog` agent templates now set `omitClaudeMd: true`, so each watchdog starts without the user and project CLAUDE.md files and rules. Measured on Claude Code 2.1.296 with a real user and project prefix: a watchdog's first call went from about 48,600 input tokens to about 2,700. The watchdogs no longer watch boundary concerns (publish surface, permission scope, irreversibility) in general, because guards and permissions refuse those acts before they run; they keep one boundary tell, an act that was refused and then attempted again by another route. Two tells replace what the rules used to supply: production code integrated without a counterexample review from a different model family, and a bare deferral with no card created and named. A project copy may add its own tells numbered after the shipped ones; `adopt --audit-overlap` accepts those rows. Re-adopt the agent templates to pick it up.
- The SDK pilot runs one Claude query per lifecycle phase instead of one conversation that carries every earlier phase. A later phase opens from a runner-built opener: the card, the findings and lane runs so far, the artifacts that phase needs inlined, the transition result that opened it, and every bound decision and delivered mailbox note. Context re-read by each call no longer grows with the whole run. `summary.json` gains `phase_sessions`, `handoffs` and `account_sessions`; `model_usage` no longer over-counts by adding every result's running total. See `autonomy/PILOT-RUNNER.md`, "One query per lifecycle phase".
- A `general-purpose` (or untyped) Agent spawn that pins both `model` and `effort` now passes the right-sized-spawn guard without a `general-purpose because:` line. The Agent tool honours both parameters per spawn, and they override an agent type's own frontmatter, so naming them is no longer the expensive inherited default. A spawn that pins only one of the two, uses `model: inherit`, or names an effort outside `low`, `medium`, `high`, `xhigh`, `max` is still refused as before, and the `general-purpose because:` escape is unchanged. The refusal now names the model-and-effort pin first.
- The read-only agents `wt-reviewer`, `index-groomer`, `leaf-readonly` and `lean` now set `omitClaudeMd: true`, so their spawns no longer carry the project and user CLAUDE.md files in their prefix; they take everything they need from the delegation prompt.
- Adopted script launchers now inline smaller resolver and execution helpers under the owner quality limits. The toolbox quality gate also checks changed code against its Git base at complexity 10, 40 lines per function, and no explicit TypeScript `any`, while preserving unchanged or shrinking legacy violations.
- Added regression tests for the secret guard's streaming mask; no behaviour change.
- `wt-rules-on-demand`: the daily static-prefix check now also appends one JSON line per run (time with offset, floor characters, status, per-root totals) to `static-prefix-history.jsonl` beside `static-prefix-latest.json`, keeping the newest 400 lines, so the prefix size can be read as a trend. The latest file's shape is unchanged.

### Removed
- The `wt-chores` agent type. It only pinned a model and an effort; spawn `general-purpose` with `model: "sonnet"` and `effort: "low"` for the same board/card, CI-triage and summary work.
- SessionStart hooks no longer re-inject start-of-session information after a compaction. When SessionStart fires with source `compact`, the delegation ladder, the configuration summary, the artifact-server line, the guard-recurrence notice and the adoption check print nothing (the compaction digests of the last two are removed), and the agent-liveness hook drops its standing coverage line while still reporting a stale plugin root, a duplicate registration or unfinished agent arcs. Startup, resume and clear output is unchanged.
- The knowledge-base index notice no longer lists one "fronts N fiche(s)" line per index entry; it keeps the summary, the flags and the unreachable fiches, and names the command that prints the full report. A clean store still prints nothing.

### Quality

Minor release: measured on the release tree against the 0.189.0 baseline (`node scripts/quality.mjs delta`; no baseline was recorded at 0.190.0, 0.191.0, 0.191.1 or 0.192.0). No judge regressed against that baseline. Against 0.192.0's figures: cyclomatic complexity 124 to 120, cognitive complexity 243 to 185, longest function 700 to 628 lines, line coverage 81.62 % to 81.67 %, branch coverage 73.19 % to 73.24 %, duplication 2.16 % unchanged, Knip issues 188 unchanged; ESLint warnings rose from 639 to 645, still below the ratchet ceiling. Coverage comes from this release tree's own test run (12408 passed, 26 skipped).

| Judge | Total before -> after | Delta |
|---|---:|---:|
| Cyclomatic complexity | 126 -> 120 | -6 |
| Cognitive complexity | 268 -> 185 | -83 |
| Biggest file (lines) | 2719 -> 2719 | 0 |
| Longest function (lines) | 700 -> 628 | -72 |
| Max depth | 7 -> 7 | 0 |
| Max params | 7 -> 7 | 0 |
| ESLint warnings | 684 -> 645 | -39 |
| Duplication % | 2.4324 -> 2.1574 | -0.28 |
| Knip issues | 196 -> 188 | -8 |
| Dependency cycles | 2 -> 2 | 0 |
| Coverage lines % | 78.61 -> 81.67 | +3.06 |
| Coverage branches % | 69.76 -> 73.24 | +3.48 |

## [0.192.0] - 2026-10-10

### Added
- A daily work journal mechanically indexes project acts with a hash chain across daily files and a never-rotated mirror outside repositories, separated by configuration profile and project. SessionStart verifies integrity, recovers interrupted writes, details the last two worked days and condenses earlier worked days in a fourteen-day window, with on-demand day pointers and folded card subjects. The digest stays within 7,000 characters and follows loud notices inside a 9,500-character SessionStart total; CLI digest verifies first. SessionStart surfaces unsynced details; Stop warns about missing per-act outcomes. The journal CLI supports verified historical task-file retirement, explicit restore and unlock, board setup, unsynced reconciliation and closed-day export. Planka onboarding archives history before creating cards, and managed projects retire the Markdown task-file fallback.
### Fixed
- TypeScript and JavaScript diagnostics now start in a session whose root folder has no TypeScript. Before, the TypeScript language server was launched anyway and stopped with "Could not find a valid TypeScript installation". The launcher now looks for a TypeScript in the sub-folders of the session root (the shallowest project first, `.claude` ahead of its siblings, up to three levels deep), then on the host (TypeScript 7 or `tsserver.js` where `typescript-language-server` would find its own, behind `tsc` on PATH, or in the global npm and pnpm roots), and hands the one it finds to the server. When there is none, the session gets an error naming every place searched and the install command instead of a server that fails. One TypeScript serves the whole workspace, so sub-projects pinned to different TypeScript versions are all checked with the first one found.
- `wt-rules-on-demand` archive retention now actually deletes: the Function Hooks host offers no file deletion, so the old in-module retention never removed anything and verdict archives grew without bound. Retention now runs through Node at every session start (startup, resume, clear and compact), including when the engine is disabled. It keeps verdict history under its 49 MB budget, removes empty partial archives older than ten minutes after checking them again just before removal, and keeps non-empty store archives, unrelated files and symlinks. A file the system refuses to delete is reported and no longer stops the rest of the sweep. A rejected archive write is now emptied in place instead of calling the missing deletion method.
- `wt-secret-guard` 0.1.4 no longer replaces ordinary help text with an `op-output` token. A line such as `password: see the docs for the details here` in a completed tool result now stays readable when its value is a plain sentence (six or more letter-only words, with common function words) that the vault would never hold. Output of `op` or `op.exe`, in any path, quoted, escaped or joined spelling, still masks such lines, and so does any command containing `$`, a backtick, a brace or a glob character. Unfinished assistant text and structured outbound fields also keep the mask. Residual: a password that is itself such a sentence, printed after an unquoted password key by a command other than `op`, is no longer masked on first sight.
- Detached lane workers now end their run logs with a clear failure reason and `EXIT=1` when startup fails before OpenCode starts. A startup that never reports back is cut off after a bounded wait and reported the same way.
- Two lane launches started at the same moment no longer risk refusing each other with "lane host state root is inside a lane worktree". A launch records its worktree in a marker file under the host state root, and that file existed, empty, for an instant before its path was written; a concurrent launch could read the empty marker as a worktree containing every path. The marker is now written to a private file and published without ever replacing a marker already in place, and the path check ignores a marker that is empty, lacks its final newline, or is not absolute.
- Linux lane sandboxes now skip PATH toolchain candidates whose real targets live on Windows drive mounts and continue to the next Linux candidate. Mount detection supports configurable WSL drive roots, escaped mount points, and nested mounts, avoiding socket scans of unusable Windows toolchain directories.
- The lane orphan watch no longer warns about the opencode calls of a live wt-opencode-envelope.mjs run or of a record-less lane sandbox whose creator is alive, and warns once per launcher tree instead of once per process
- Lifecycle receipt waits now allow a bounded settling window for a matching live pilot worker after its child exits, including the brief moment when the exiting child's identity cannot be read, so genuine completion receipts are not mistaken for inconsistent-record or unreadable-identity timeouts.
- A FULL SDK pilot run now states the required plan sections in its first prompt. Before, the pilot saw them only in a plan->critic refusal or an idle-turn reminder, so a first plan without those sections was refused and had to be rewritten.

- The quota watcher now reads the cache named for its latest live account and rejects foreign-account entries. It refills only the login cache, leaves token-account cache writes to the per-turn hook, and re-baselines on account-key changes. The bundled probe emits a hashed account key without exposing its token; ambiguous or unsafe keys bypass caching.

- Repository quality gates now exclude Git-ignored generated inputs from ESLint, dependency-cruiser, Knip and the host-primitive census. Plugin TypeScript configuration and generated host typings are ignored rather than tracked.

- Act-bound verification diversity, SDLC, summary-checking, delegation and task-board details now live in on-demand companions, with static anchors and SDK routing preserved; no directive was dropped. With an on-demand engine, the first file edit of a context is now refused once to serve the SDLC and verification companions. Re-adopt the rules and the pilot agent templates: both carry the new `proportionate-verification-decorrelation` block.

- The artifact server no longer offers a remote URL that no peer can open when it runs in WSL and Tailscale runs on Windows. Without a Tailscale Serve route to the server, `url --remote` now prints no URL and names the reason with the command that creates the route (`tailscale serve --bg --set-path /artifacts http://127.0.0.1:<port>`); before, it printed `http://<tailnet address>:<port>`, which only WSL itself could reach. A Serve route's HTTPS URL is kept even when the server cannot listen on the tailnet address, since the route forwards to the loopback listener. Outside Windows, a resolved Tailscale command ending in `.exe` (configured or found) counts as Windows Tailscale. When `serve status` or `status --json` cannot be read there, no URL is offered and the reason says so instead of advising a route. `status` shows how Tailscale was reached (`tailnetVia: native`, `windows-interop`, or `unknown` for a server started by an older version). `url <path> --check` fetches the printed URL and reports `reachable`, `unreachable` or `unverified` on stderr (exit 0, 4 or 5); with `--remote` the request runs on the host where Tailscale runs (the side the server recorded), through PowerShell when that is Windows, so `reachable` is measured from that host, not from a peer.

### Quality

Minor release: measured on the release tree against the 0.189.0 baseline (`node scripts/quality.mjs delta`; no baseline was recorded at 0.190.0, 0.191.0 or 0.191.1). No judge regressed. Against 0.191.1's figures: ESLint warnings 640 to 639, Knip issues 189 to 188, duplication 2.21 % to 2.16 %, line coverage 81.06 % to 81.62 %, branch coverage 72.81 % to 73.19 %; the complexity, depth and size judges are unchanged. Coverage comes from this release tree's own test run (12298 passed, 26 skipped).

| Judge | Total before -> after | Delta |
|---|---:|---:|
| Cyclomatic complexity | 126 -> 124 | -2 |
| Cognitive complexity | 268 -> 243 | -25 |
| Biggest file (lines) | 2719 -> 2719 | 0 |
| Longest function (lines) | 700 -> 700 | 0 |
| Max depth | 7 -> 7 | 0 |
| Max params | 7 -> 7 | 0 |
| ESLint warnings | 684 -> 639 | -45 |
| Duplication % | 2.4324 -> 2.1648 | -0.27 |
| Knip issues | 196 -> 188 | -8 |
| Dependency cycles | 2 -> 2 | 0 |
| Coverage lines % | 78.61 -> 81.62 | +3.01 |
| Coverage branches % | 69.76 -> 73.19 | +3.43 |

## [0.191.1] - 2026-10-08

### Fixed
- Mouse clicks in the Claude Code console land where you click again. In 0.191.0 the What is running buttons were drawn by a custom client module that listened to the pointer, and a pointer listener makes Claude Code ask the terminal for mouse positions in pixels. A multiplexer that only knows cells (herdr on WSL, for example) still sent cell positions, so every click in the console landed several lines away. The pane and the prompt hint now draw the host's native buttons again, and a test refuses any shipped plugin file that mentions `onPointer`. If clicks still misbehave after updating, restart the session.

### Quality

Patch release: measured on the release tree against the 0.189.0 baseline (`node scripts/quality.mjs delta`; no baseline was recorded at 0.190.0 or 0.191.0). No judge regressed. The static totals equal 0.191.0's. Coverage comes from this release tree's own test run. The ESLint scope now excludes the git-ignored type stubs Claude Code writes into `plugin/.claude-plugin/types/` when a session loads the plugin from a checkout; a test keeps every committed plugin file in scope.

| Judge | Total before -> after | Delta |
|---|---:|---:|
| Cyclomatic complexity | 126 -> 124 | -2 |
| Cognitive complexity | 268 -> 243 | -25 |
| Biggest file (lines) | 2719 -> 2719 | 0 |
| Longest function (lines) | 700 -> 700 | 0 |
| Max depth | 7 -> 7 | 0 |
| Max params | 7 -> 7 | 0 |
| ESLint warnings | 684 -> 640 | -44 |
| Duplication % | 2.43 -> 2.21 | -0.23 |
| Knip issues | 196 -> 189 | -7 |
| Dependency cycles | 2 -> 2 | 0 |
| Coverage lines % | 78.61 -> 81.06 | +2.45 |
| Coverage branches % | 69.76 -> 72.81 | +3.05 |
| Coverage functions % | 80.86 -> 83.35 | +2.49 |
| Coverage statements % | 76.5 -> 79.06 | +2.56 |

## [0.191.0] - 2026-10-08

### Changed
- The rule-convention guard now warns about month dates, dated attributions, message references and incident stories in newly added rule or agent-definition lines. Its existing refusals and whole-line allow marker remain intact. Feedback preserves the flagged original lines as HISTORY and offers optional, checked RULE wording through an isolated small-model call; unavailable or slow calls leave the decision intact. Set `WT_RULE_NARRATIVE_SPLIT=off` to disable proposals.
- Adopted lane, waiter, arc watcher, and quota watcher scripts are now fingerprinted thin launchers for the installed plugin's canonical executables. Existing copied lane launchers need one re-adoption; later executable updates are picked up at launch. POSIX Node runtimes with `process.execve` preserve the pid; the spawn fallback forwards signals and re-raises child signals after removing its handlers.
- The adopted `pilot` template no longer runs the full test suite for every card. After its fix rounds, a pilot now runs only the tests its change affects, using the project's affected-test selection when the project has one. A change to shared test infrastructure (the suite lock, test setup, test runners, dependency manifests) still runs the full suite. The full suite runs once per integration batch, where the cards are merged. With several pilots working at once, each card's gate now holds the machine's suite lock for minutes, not for a whole suite. Re-adopt the template to pick this up.
### Fixed
- Legacy state carry-over no longer deletes a file an older plugin writes into the legacy directory while it is being emptied: the emptied directory is now removed only by a non-recursive call that the OS refuses when the directory is not empty
- `adopt --set scripts --check --fail-on-drift` now fails for stale, edited, symlinked, hand-authored shipped-name copies and missing canonical targets. Executable edits on the banner line remain visible. Script resolution refuses a broken preferred installation, ignores unknown scopes and relative paths, and supports project descendants. Shims preserve Node interpreter options, preflight execute access, and diagnose failures even with a closed output descriptor. The SessionStart scripts check suppresses stale-loaded-root comparisons and names failed checks. The old launcher import-rewrite transform has been removed.
- FULL pilot plans now require non-empty quality coverage, gates, and state/recovery answers, plus card-term readings when card acceptance criteria are present. The runner refuses missing or empty sections and labels with a named example; the plan critic checks each answer's truth, including reasoned `N/A` exemptions.
- The workflow-composer, adopt, pilot-wave, delegation-chain, upgrade-canary, and workflow-debugger skills now keep their detailed guides in linked references opened on demand, preserving the full instructions. A new size-and-link test keeps every shipped skill within 15,000 characters and checks that its references are discoverable from the skill body.
- The adopted `pilot` template no longer runs the full test suite for every card. After its fix rounds, a pilot now runs only the tests its change affects, using the project's affected-test selection when the project has one. A change to shared test infrastructure (the suite lock, test setup, test runners, dependency manifests) still runs the full suite. The full suite runs once per integration batch, where the cards are merged. With several pilots working at once, each card's gate now holds the machine's suite lock for minutes, not for a whole suite. Re-adopt the template to pick this up.
- The command the adoption check's compaction digest prints for re-running the full remedies now survives a Windows command line into Git Bash. Each backslash inside the JSON payload (a Windows project path) is written as the JSON escape `\u005c`, so the payload carries no doubled backslash for the command line to collapse; before, the collapse broke the JSON, the check found no project directory and the command printed nothing. The re-run output is unchanged byte for byte.
### Fixed
- The commit-chain lexer now preserves uncertain heredoc and quote text instead of hiding later commands, recognizes arithmetic shifts and mixed-quoted heredoc delimiters with bash quote removal, keeps quotes in a removed heredoc body from pairing with later quotes, treats an escaped space before `#` as part of a word, and skips leading redirections when identifying gates and commits. Malformed-quote scanning is linear; shared merge detection benefits from the same repairs.
- The zsh word-split guard now warns after `emulate foo sh` and `emulate sh -c cmd`. Before, it treated `sh`, `ksh` or `bash` anywhere in an `emulate` command as turning word splitting on. In zsh, only the first argument after the flags sets the emulation mode, and `-c` limits that mode to the one command it runs. So both forms leave splitting off, and the guard used to miss real word splits after them.
- `wt-secret-guard` 0.1.3 no longer appends "N candidates not tokenised - entropy only" to prompts and tool results. Nothing was masked or held for those strings, so the line only made ordinary paths and long identifiers look like leaked secrets on almost every turn.
- `wt-secret-guard` 0.1.3: generic credential-key matches no longer hold ordinary letter-only identifiers, passphrases with few case transitions, dates, versions or paths across the session. Explicit references promote those values to monotonic trusted protection; token ids are opaque random draws. A false generic hold can be forgotten only through an engine-attested owner prompt and a UI-only confirmation within five minutes, and deletion republishes the held table. The fixed Atrium speak adapters redact only their message body, including repeated values and held-value base64, then re-classify before forwarding; routing fields retain refusal. `ownerChannelRedaction` defaults to true and can disable that adapter. Trusted entries cannot be released.
- `wt-secret-guard` 0.1.3 on Windows: transcript repair works again under Windows PowerShell 5.1. Its range helper passed a JSON depth option that 5.1 does not support, so every write that checked its record was refused and secrets stayed in Claude Code storage. A write that names no record keeps the byte-only check, as on macOS and Linux. Repair of a recorded tool call, which never worked on 5.1, now works too.
- The report-channel and nested self-review spawn advisories now require message-delivery cues or a direct request to review the caller's work, instead of warning on unrelated report nouns and ownership words. Delivery includes sending the spawner a plan and replying to an agent; self-review tolerates nearby modifiers and includes pull requests, commits and branches. Both guards remain warn-only and continue to ignore quoted and fenced examples.
- Depends-on parser: a line with an unclosed parenthesis is now held as unparseable instead of silently dropping every dependency after it, so the card is no longer released early
- A flag value spelled --help or -h no longer makes a wt-* CLI print usage and exit 0: help is recognised only where the CLI's own grammar puts a flag, an unknown option next to a help request is refused (exit 2) before anything runs, and wt-artifact-server serve now refuses extra arguments.
- SDK pilot runner: a review, refutation or critic finding anchored to a plan task now blocks, as intended, when the plan numbers its tasks (`1.`, `2.`) or names them with `### Task N` headings. These anchors used to resolve only for `- T1`-style lines, so the runner routed such findings instead of sending them back for a fix. The critic, review and refutation briefs now also list the anchors that resolve for the run.
- The adoption check no longer re-injects every per-file remedy after a compaction. When SessionStart fires with source `compact`, it prints one names-only line per finding bucket plus a single command that prints the full remedies again; startup, resume, clear and PostToolUse output is unchanged.
- The guard-recurrence SessionStart notice no longer re-injects every recurring guard after a compaction. When SessionStart fires with source `compact`, it shows the three highest groups, the count of the others and the command for the full picture; other sources are unchanged.
- The SDK orchestrator's mission discovery no longer pilots part of a list as if it were the whole list, or a mix of two states of it. Each paged `find_cards` read must carry the list's total, and a page without a non-negative integer total stops the wave at once. A list is accepted only when two consecutive complete scans return the same cards. A scan that sees the list change (a total that moves, an empty page before the total, more cards than the total, or a card returned twice) is discarded. After four scans without an agreeing pair, the wave stops as "board unavailable".
- Guard-journal readers now select ISO-week bucket files, so auxiliary human-review verdict files cannot displace the latest firing week or suppress guard counts.
- `adopt --set scripts --install` (and `--set all`) now refuses to install `wt-lane.mjs` and `wt-lane-wait.mjs` from a source tree ahead of the installed plugin: newer, or the same version with different libraries. Those adopted scripts load their libraries from the installed plugin when they run, so such a pair used to install cleanly and then fail on first use with a missing function. The refusal names both versions and prints the commands that clear it. `--allow-ahead` installs anyway and records the installed version in each script's banner. The rules, agents and autonomy sets are not checked.
- Merge-chain, concurrent-test, and missing-package-script warn paths now write only their journal records instead of granting tool permission through an allow decision whose reason reaches no model. Existing deny paths are preserved.
- wt-rules-on-demand: `rules.mjs migrate --user` no longer refuses a profile on Claude Code 2.1.287 or later for a missing CLAUDE_CODE_ENABLE_FUNCTION_HOOKS (mods are on by default there), accepts a plugin loaded with --plugin-dir once that profile's store counts engine calls in the last 7 days, and now refuses a profile whose engine option is off or that sets disableAllHooks.
- Dead-code checking now follows the adoption installer and recognises its computed-import test seams and platform executables. Module-private helpers no longer expose unused exports; the Knip ceiling is tightened from 221 to the measured 189 issues.
- wt-rules-on-demand: user migration uses readable affirmative engine enablement, plugin/hook policy and engine presence as a refusal-only static pre-filter; historical health and `--assume-loaded` cannot authorize removal. Each unrefused profile is reported as provisional on stderr until the engine is observed serving the rule; a matching manifest name does not prove loading. Managed values override user values, including hook permissions and Function Hooks environment; managed-only enablement works with no user settings file. Hidden managed drop-ins are ignored, and visible JSON drop-ins retain sorted override order. It validates examined types, skips stale installation records, refuses shared-static/separate-on-demand mirrors, and preserves literal comma-containing mirror paths throughout migration and rollback. Process evidence is scoped to the resolved running profile; launch-time policy remains explicitly unexamined.
- wt-rules-on-demand: `rules.mjs migrate --user` accepts Claude Code 2.1.287 or later without CLAUDE_CODE_ENABLE_FUNCTION_HOOKS (mods are on by default there); older or unknown builds require an effective enable flag. Inline sources require readable affirmative enablement and an engine manifest rather than historical activity.
- The artifact server's SessionStart line now names the link command by its resolved absolute path, so a session can run it as written; it previously carried a literal ${CLAUDE_PLUGIN_ROOT} that a session's shell leaves empty.
- Suite-lock waiters now renew their wait budget when their queue position improves, so a steadily advancing ticket can wait past the former total-time limit; a ticket at the head waits up to the stale bound, while a stalled queue still times out naming its holder. The lane broker forwards progress separately from periodic wait notices.

- `wt-rules-on-demand`: a `bash-command` compliance check now reads a path held in a shell variable assigned earlier in the same command. `W=<path>; git worktree add "$W"` used to be judged on the literal `"$W"` and counted as not followed, which made a migrated rule look followed less on demand than it was static, and the nightly rollback moved it back to the static prefix. Each governed segment is now also judged with the variables of earlier unconditional top-level assignments (`NAME=value`, `export NAME=value`; last assignment wins, `unset` removes) substituted. An assignment inside `( )`, an `if`/loop/`case`/`{ }` body, a pipeline, a background job or after `&&`/`||` is not used, nor is a prefix assignment (`NAME=value cmd`); single-quoted and backslash-escaped `$` stay literal, and the substituted text stays within the existing subject cap. Replayed on the real rows of that rollback: static 79.9 %, on demand 84.0 %, no revert. A path reached through `cd` and a relative argument is still judged literally.
### Fixed
- The spawn-capability guard now gives an advisory instead of refusing a read-only agent brief when a matched write instruction is a clean prohibition or uses “output” as a noun. Refusals, advisories and journal records name the matched phrase, while reversed prohibitions, destination corrections across clauses and later affirmative write instructions remain refused. Repeated clauses no longer rescan the whole brief, and observe mode keeps these advisories silent.
- The spawn-capability guard now recognises French write instructions in the infinitive, future and subjunctive (`écrire`, `écriras`, `écrives`, `écrivez`, with or without accents, composed or decomposed), so a brief such as « Tu dois écrire ton rapport dans /tmp/r.md » sent to a read-only agent type is refused instead of spawned. A prohibition that governs the infinitive directly (`ne pas`, `ne jamais`, `tu ne dois pas`, `sans`, `pas besoin de`, `interdit de`) gives the advisory instead; double negatives (« n'oublie pas d'écrire », « tu ne peux pas ne pas rédiger »), a negation elsewhere in the clause, restrictions (« ne … que », « seulement ») and corrections (« mais dans … ») still refuse. The French verb must now end as a verb and the preposition must start a word, so « écrivains » or a word ending in « a » before a path no longer reads as a write instruction.

### Added

- Suite-lock runs can declare `P0`, `P1` or `P2` with `--priority` or `WT_SUITE_LOCK_PRIORITY`. Levels age one step every 30 minutes; release stays first and holders are never pre-empted. Every non-release exclusive ticket, including P0, becomes unpassable by later light tickets of the same effective level after 30 minutes, with ticket-number order breaking equal-tier/rank ties. Mixed queues retain the existing comparator, and lane priority comes from the host broker. Read-only text/JSON status now shows service order, waiting times, declared/effective levels, stale tickets and holder age, with a configurable long-hold notice. Waiters also renew on admissions missed between polls.
- Add a sequential duplicate-pilot spawn guard with explicit card ownership, RESPAWN-OF handoffs, and human-reviewed probation before refusals; hook registration is left to integration.
- The commit-chain guard warns through additional context, including to subagents, when a gate precedes a git commit without a pure success-only `&&` chain from an unnegated gate. Shell-option and status-test patterns also warn by design. It remains warn-only pending precision measurement; recall is unmeasured.

- `wt-rules-on-demand` now measures the static instruction prefix, the instruction files Claude Code loads at every session start, the way the harness counts them (frontmatter and HTML comment blocks removed, path-scoped rules left out, each file counted once). Run `node scripts/prefix-size.mjs` for one line per profile and recently used project. The nightly `daily-rollback.mjs` records the result per profile, sends one notification when a check is over the limit (150,000 characters on a 1M-token context window), and exits 4 on an otherwise clean night. The SessionStart hook reports an over-limit, near-limit, failed or stale measurement for the session's own project, and names a check over the limit elsewhere. A file over the per-file limit, which the harness leaves out of its combined count but still loads, makes the check at least near the limit.
- `wt-suite-lock run --priority release -- <command>` queues main-session release and merge-train gates ahead of pilot gates, before light and ordinary full-suite waiters, while keeping one holder at a time. Release priority has no per-waiter bypass bound and writes no grant state; release tickets order by ticket number among themselves. The light-run bound remains eight, and releases are not counted as light grants. Ordinary waiters keep their full hold window while a release holds and restart their wait window at each observed holder handover. Progress budgets ignore arriving release tickets, renew on the first observed release holder, and retain the release-hold budget until the holder changes, regardless of progress-message order. Mixed versions may order tickets differently but never leave a free lock unclaimed through mutual deferral. Lane brokers refuse release priority, and the sub-agent suite-lock guard warns on attempts to request it.

### Removed

- The `what-next` skill is removed from the plugin (`/what-next` no longer exists), and `planka-tracking` no longer offers to copy it into a project. It was never invoked as a skill in the last five weeks. The label-intent hook stays: it runs on any `get_board` read, not only on a `/what-next` pass. `what-next` is also dropped from the refused-lane-skill list, so a lane that names it is no longer refused for that name.

### Quality

Minor release: measured on the release tree against the 0.189.0 baseline (`node scripts/quality.mjs delta`; no baseline was recorded at 0.190.0). No judge regressed. Against 0.190.0's figures, Knip issues fell from 215 to 189 and duplication from 2.30 % to 2.21 %; the other totals are unchanged. Coverage is not reported: the coverage artifact the delta read dates from 2026-10-02 and predates this release tree, so its figures would not describe this release.

| Judge | Total before -> after | Delta |
|---|---:|---:|
| Cyclomatic complexity | 126 -> 124 | -2 |
| Cognitive complexity | 268 -> 243 | -25 |
| Biggest file (lines) | 2719 -> 2719 | 0 |
| Longest function (lines) | 700 -> 700 | 0 |
| Max depth | 7 -> 7 | 0 |
| Max params | 7 -> 7 | 0 |
| ESLint warnings | 684 -> 640 | -44 |
| Duplication % | 2.4324 -> 2.2063 | -0.23 |
| Knip issues | 196 -> 189 | -7 |
| Dependency cycles | 2 -> 2 | 0 |

## [0.190.0] - 2026-10-02

### Quality

Minor release: measured on the release tree against the 0.189.0 baseline (`node scripts/quality.mjs delta`). Cyclomatic and cognitive complexity, ESLint warnings and duplication improved. Knip issues rose by 19; the cause has not been analysed yet and is tracked for the next release. Coverage is not reported: the coverage artifact the delta read predates this release tree (no fresh `pnpm quality:coverage` ran before the measurement), so its figures would not describe this release.

| Judge | Total before -> after | Delta |
|---|---:|---:|
| Cyclomatic complexity | 126 -> 124 | -2 |
| Cognitive complexity | 268 -> 243 | -25 |
| Biggest file (lines) | 2719 -> 2719 | 0 |
| Longest function (lines) | 700 -> 700 | 0 |
| Max depth | 7 -> 7 | 0 |
| Max params | 7 -> 7 | 0 |
| ESLint warnings | 684 -> 640 | -44 |
| Duplication % | 2.4324 -> 2.2988 | -0.13 |
| Knip issues | 196 -> 215 | +19 |
| Dependency cycles | 2 -> 2 | 0 |

### Added
- A SessionStart hook, `wt-session-env-dedup-hook.mjs`, stops a session from reaching `E2BIG` through repeated appends to its session-env files. At each start it removes duplicate literal `export` lines (keeping the last of each) from the current session's `sessionstart-hook-*.sh` files, and warns when the directory exceeds 64 KiB, naming the file and its size. Files with any non-literal line, other sessions' directories and a `CLAUDE_ENV_FILE` outside a `session-env` directory are never touched; on any harness without that variable it is a silent no-op. On Windows it rewrites nothing, because Windows refuses to replace a file that another handle holds open; the size alarm still runs there and says deduplication is unavailable on this platform.
- A new `SubagentStop` hook (`wt-cancelled-call-relay-guard-hook.mjs`) for delegates whose tool call is cancelled with the generic "The user doesn't want to take this action right now. STOP…" text. It reads the delegate's own transcript and, when the newest such cancellation was not followed by a message, blocks the stop once. It asks for one `SendMessage` to the spawner with the tool name and the verbatim text, background work kept running, then a wait for the answer, and says that relaying is how a delegate waits for instructions. The message states only what the transcript shows, including when it records the hook run on that call as cancelled. It blocks at most once per stop cycle, never twice for duplicate registrations, and not again when a message sent after its nudge is itself cancelled. An unreadable transcript makes it silent. It ignores the main loop, real permission refusals (`user-rejected`), agents without a messaging tool and Workflow subagents. Each block is counted in the shared guard journal. The pilot template carries the same instruction for sessions without the hook.
- A delegate that ends its turn while its own background command runs is no longer left asleep when that command finishes. The arc watch reads its main session's transcript and prints a `WAKE` line naming the delegate, the finished task and the exact `SendMessage` relay for main to send verbatim, with a `[wt-relay …]` marker. It repeats the line with backoff until the delegate resumes. Ownership comes only from the harness's structured launch receipt. A command no subagent launched stays silent, unattributable records print `ARC WATCH DEGRADED`, and a completion older than 24 hours is never relayed. `wt-delegate-wake-scan.mjs --session <main transcript> [--at <iso>] [--json] [--write-resumed]` replays the same attribution. Its nested-notice `FORWARD (unverified)` candidates are diagnostic only (`actionable: false` in JSON). Declared `WAITING-FOR` waits stay listed by the registry scan until a transcript-confirmed next turn clears them, and the Stop heartbeat lists those declared in the last 24 hours. Two watchers can write its throttle state at once (the last write wins). Windows refuses to replace a file another process holds open, so a write refused with `EPERM`, `EACCES` or `EBUSY` is now retried for under a second, on every platform, and reported as `throttle state unwritable` only if the refusal lasts.
- Short runs no longer wait behind every full suite queued before them. `wt-suite-lock run --light -- <command>` (and `with-suite-lease.mjs --light`) marks a run as light: it goes before full-suite waiters queued earlier, and a full suite is passed by at most eight light runs. Typecheck, lint, quality, the census checks and Vitest runs whose resolved project selects one to eight files without coverage ask for it; lane runners classify `pnpm typecheck|lint|quality` the same way (a lane `vitest run <file>` stays exclusive), and the lane broker accepts the request (an older broker queues the run without priority and says so). While a launcher from an older release is queued, everyone orders by ticket number only. This changes order only: one holder at a time, same stale-holder rules. Acquisition by this version also withdraws while a stale-holder reclaim or an operator `release` is in progress, which narrows the window in which a reclaim can displace a live holder; it does not close it (a reclaimer that dies mid-reclaim, an older launcher, and an acquirer suspended inside its `holder.json` write remain). The lane broker's `status` does not report `stale`. `wt-suite-lock status` says when the recorded holder is stale (gone or expired) and `release` clears it; its JSON carries `stale`.
- A delegated sub-agent that steps around the machine suite lock is now told so at once: `WT_SUITE_LOCK=0`, a `WT_SUITE_LOCK_DIR` or `WT_SUITE_LEASE` it sets itself, `wt-suite-lock release --force`, a moved state or home directory for a test gate, and (on Windows) `--stale-s 0` each bring a warning naming the queue to wait in and what to do on a queue timeout. A lock directory under the temporary directory, or set from an expansion, brings a different warning: an isolated lock is only for a bounded mutation or red-proof run under an outer `timeout`, never for a gate whose result is reported. Forms inside `bash -c`, `cmd /c set` and PowerShell `$env:` are read too, while mentions in grep patterns, echo text, heredocs and commit messages stay silent. It never blocks, and it is a deliberate exception to plugin hooks staying silent for sub-agents: the warning is about that agent's own command. The main session and Workflow-tool subagents get no message. The header of `wt-suite-lock-bypass-guard-hook.mjs` states what it does not cover and the condition for turning its clearest cases into refusals.

### Fixed
- SDK pilot, executor and orchestrator-judge runs no longer die at start with "initialization receipt never arrived: the first message was system/commands_changed". Agent SDK 0.3.280 sends its slash-command list before the init message; that notice, like an account rate-limit notice, is now skipped while waiting for init.
- The secret guard no longer treats a non-distinctive value as a secret. Before this fix, a 1Password field that read back as a lone newline was stored as a secret, and from then on every newline in output was replaced by a token and every multi-line Bash command was refused. A value that is only whitespace, shorter than 4 characters after trimming, or a common English word is still replaced where it was seen, but it is no longer held: it is not masked elsewhere and does not refuse outbound input. Each refused registration is logged by kind, reason and count, never by value. A 1Password or file reference whose value falls under that floor refuses the command and states why; an empty file still binds an empty argument. A real secret of normal length is masked exactly as before.
- A secret-guard refusal of outbound input (an Agent prompt, a Write, an Edit, a Bash command) now says what matched, never the value: the detector's name, or the token of the held value (or "base64 of held value"), the field, the position and the length. For a held value it names the token to put in its place, so the call can be corrected in the same turn. A held value shorter than 6 characters now counts only where it stands alone, with no letter or digit beside it: a PIN sent as `pin=7342`, or its base64, is still refused, while a card id that merely contains those digits is not. Measured on fixtures (random values against card ids, issue keys, channel ids and prose), 4 digits occurred by chance inside an id 6% of the time and 6 characters of any kind never. A field name that would itself be refused is printed as `<key>`, and the suggested token is never one spelled like another held value. The key-based detectors (`password: …`, `token=…`, a quoted `"secret": "…"`, `API_TOKEN=…`) now capture the value on its own line only, never the key, the indentation or the next line: a YAML key with a nested child (`token:` followed by an indented `type: reference`) used to become a held value that refused every later text with the same structure. A value shorter than 6 characters keeps its key so the scrub does not mask every `true` in the output.
- The secret guard no longer turns a failed tool call into `tool.call step resolved <tool> with a result that does not match its output shape: expected object, received string`. When a command exited non-zero, or a tool reported an error, and the guard scrubbed a value from that error text, it returned the scrubbed text where Claude Code expects the tool's typed record. Claude Code then dropped the call and replaced its real error. A scrubbed error now comes back as a refusal carrying the scrubbed error itself, plus any context from other hooks, so the model reads the real failure without the secret; the assembled refusal is scrubbed again, so a value revealed by a later field, or rebuilt by joining the context, never leaves raw. Successful results, and errors with nothing to scrub (compared by value, as Claude Code compares them), are returned unchanged. Every scrubbed result is now scrubbed until nothing changes, so a value that only a later field revealed is masked in the earlier fields too.
- Agent-definition lookup no longer fails on non-`.md` special files during discovery; unreadable entries report their error code and actual path, while vanished entries, dangling child links, and potentially hidden definitions remain unresolved.
- The orchestrator's mission pick, `pickable-cards` and `card-hygiene-lens` now read `Depends-on:` lines with the plugin's shipped dependency parser, so every picker reads a card's dependencies the same way and reaches the same dependency verdict (their label requirements still differ). A mission card with no `Depends-on:` line is skipped as not checked (write `Depends-on: none` for an independent card), a bulleted or bold label, a bare id and several ids on one line are read, and an id mentioned inside parentheses is no longer taken as a dependency. A mission card whose dependency the board reports as not found (404) is skipped by name and the rest of the wave runs; any other board failure, including an unreadable get_card answer, still stops the wave. A mission dependency id beyond the board's 64-bit id range skips the card instead of stopping the wave, and the mission check reads only the card description. `pickable-cards` lists a card with no line as unjudgeable, and `card-hygiene-lens` reports an unreadable line on an open card. The shipped parser accepts `none` only as the whole entry (trailing punctuation and a parenthesised note allowed): `Depends-on: none until #<id> lands` is now unreadable and holds the card instead of reading as independent. Both scripts' `--board` mode reads the paged `find_cards` answer the Planka MCP server now returns under the same rule as the actionability producer (integer `total` and `offset`, offset 0, exactly `total` cards), refuses any other page rather than treat it as the whole board, and stops on a `find_cards` error result.
- `wt-rules-on-demand` now serves a project's on-demand rules to a session whose working directory is a subdirectory or a git worktree of that project, including a sub-agent running elsewhere and a session reloading its rules after a compaction. Project rules are resolved from the session's project root and every directory above it, the way Claude Code loads static `.claude/rules` (measured on Claude Code 2.1.286 with headless probes): a plain subdirectory sees its ancestors' rules, and a linked worktree nested inside its main repository sees only its own and those above the main repository, never the main checkout's. The worktree is detected from git's own `.git` and `commondir` files, by the hook, the startup check and the replay tool alike; when those files cannot be read the engine says `nested-worktree check unknown` instead of guessing. Cross-profile behaviour: an ancestor directory's `.claude/rules-on-demand` is served as project rules whichever config directory the session uses, so a session running under another config directory below your home directory also gets the home directory's on-demand rules, matching the static load measured in the same probes; when that directory is the active config directory itself it is served once, as user rules. When the host cannot give the session root the engine falls back to the event's working directory and says so once.
- Worktree removal can resolve a missing retention-marker board id from `--board-id` or the nearest `.claude/planka.json` above the canonical worktree, then above the invocation directory. Unreadable or invalid nearest pointers refuse rather than falling back. Conflicting board ids (including an adapter contradicting the marker), foreign markers, and cards whose membership on a flag- or pointer-selected board cannot be proven refuse removal. The marker is read again after the board answers, before any Git call, and just before `git worktree remove`; a changed card or board id there refuses, while a writer racing the Git removal itself is not coordinated. A missing card expires retention only when the marker itself recorded the board; otherwise the owner must remove the worktree. A card that names a board other than the one used also refuses; refusals name the remedy or the owner action needed without instructing operators to edit markers.
- Actionability snapshots now use a shipped dependency parser when a project has no local parser, while a project's parser still takes precedence. Cards without a `Depends-on:` line are reported separately and never counted as startable. Failed reads persist a specific reason; Stop holds give one matching remedy, and refresh refuses to claim success based on an older snapshot. A board read in which any card lacks its description field (a `get_board` summary read, or `find_cards` without descriptions) writes no snapshot. The refresh remedy names the portable step first (read the whole board once with an unfiltered `get_board`, summary off) and the refresh command second. A snapshot write failure names the snapshot file, and a failed producer-state write is no longer reported as one. A failure newer than the snapshot is shown beside its count. A refresh that cannot reach the board (the connection fails or the HTTP status is not OK) records that, and the hold says to check the board endpoint; a refresh whose board endpoint answers with an unreadable result records a failed read, and the hold names what could not be read. A board read that never finished, or a snapshot that disappeared after being written, is no longer reported as a stale heartbeat. The shipped parser also accepts `- **Depends-on:** #<id>`, `**Depends-on:** none`, several `#<id>` in one entry, and a bare id, and ignores numbers inside parentheses, including after a comma inside a parenthesised title.
- OpenCode `--file=` values containing a `..` path segment are now refused rather than ignored; pass a path without `..`. Separate `-f`/`--file` values get the same actionable refusal before sandbox resources are acquired.
- The lane sandbox no longer drops a bind you named without saying so. A forbidden path passed by the caller or with OpenCode's `-f`/`--file` is named on the sandbox plan line, and OpenCode launches also print it on stderr together with any refused `WT_LANE_SANDBOX_READ`/`WT_LANE_SANDBOX_WRITE` entry. The inline spellings `--file=<path>` and `--dir=<path>` are now checked like the separate ones. A `HOME` containing a `..` segment refuses the sandboxed launch with a message asking for its resolved spelling, and no READ remedy is suggested under it.
- A delegated agent removing an archive assigned from `$PWD/$R/x` now gets an immediate refusal with advice to type the literal path rather than waiting on a permission prompt; positional-parameter globs receive safe-path advice too. Refusals no longer guess an expanded path, and derived targets follow the harness's exact whole-variable shape.

### Changed
- A sandboxed lane can no longer hold the machine-wide suite lock for a command that never finishes. After 2700 seconds (set another bound on the host with `WT_LANE_SUITE_LOCK_MAX_HOLD_S`; an invalid value stops the broker from starting, so the lane launch refuses), the lane's suite-lock broker tells the lane its hold has expired, and `wt-suite-lock` stops the command's whole process tree (SIGTERM, then SIGKILL after 5 seconds, to the command's own process group) before giving the lock back. The next suite therefore never overlaps the stopped one. A lane that does not answer loses the lock 30 seconds after the bound anyway. `wt-suite-lock` prints `suite lock lost (hold bound: …); command stopped` and exits 75, and a Vitest run prints `vitest: suite lease lost (hold bound: …); stopping run`. A broker that disappears still reads `(broker gone)`.
- `wt-lane.mjs` refuses to launch a lane on a worktree whose dependencies are not installed, because a lane cannot install them inside its sandbox. It checks the lane directory and each immediate non-hidden subdirectory: a `pnpm-lock.yaml` needs `node_modules/.pnpm/lock.yaml` with the same bytes, a `package-lock.json` needs `node_modules/.package-lock.json`. A lockfile checked out with CRLF line ends still matches pnpm's LF copy. The check reads these pnpm/npm install markers only, one directory level deep; it does not prove that every package is present. The refusal names the directory and the command to run on the host first (`pnpm install --offline --frozen-lockfile`, or `npm ci --offline`). `--allow-missing-install` skips the check for a lane that needs no dependencies. Yarn projects are not checked.
- `wt-lane.mjs --owner pilot` now requires `--owner-token <token>`. Without a token, `wt-lane-control` could never verify the pilot, so the pilot could not abandon its own lane; the refusal prints a command that generates a token.
- The spawn-shape guard now refuses a named spawn without `isolation` everywhere, including outside a git repository and from a subagent. Such a spawn becomes an in-process teammate that loses its observer and is not reliably woken by its own background tasks. The refusal says to spawn anonymously, which is the choice for an agent that will wait on an external lane, or to add `isolation: "worktree"` where a repository exists. The pilot, orchestrator and implementer definitions now say that delegates spawned in the permitted shapes self-woke in the measured majority of cases, not every time.
- GPT implementation lanes now default to `openai/gpt-6.1-sol` at `high` for both standard and hard code roles. The default lane allow-list and cost table include the new model; standard plan critics and the verifier retain GPT-6 Sol, while hard critics, review and refutation retain GPT-6 Astra.
- The actionability Stop gate and the `what-next` skill now treat board cards with no `Depends-on:` line as not checked. The gate never counts them as startable work, and `what-next` no longer recommends them: it lists them, with their card ids, in a section titled "not checked: add a Depends-on line", so a board created before this convention still shows every card and the one edit that makes it startable. The `planka-tracking` skill writes `Depends-on: none` only on a card known to be independent, and leaves the line out and flags the card when its dependencies are unknown. To keep an independent card startable, add `Depends-on: none` to its description.

## [0.189.3] - 2026-09-30

### Quality

| Judge | Total before -> after | Delta | Touched files before -> after | Resorbed files |
|---|---:|---:|---:|---|
| Cyclomatic complexity | 126 -> 124 | -2 | 126 -> 124 | plugin/bin/lib/pilot-runner-core.mjs |
| Cognitive complexity | 268 -> 243 | -25 | 268 -> 243 | plugin/bin/lib/pilot-runner-core.mjs |
| Biggest file (lines) | 2719 -> 2719 | 0 | 2092 -> 2456 | - |
| Longest function (lines) | 700 -> 700 | 0 | 477 -> 479 | - |
| Max depth | 7 -> 7 | 0 | 6 -> 6 | - |
| Max params | 7 -> 7 | 0 | 7 -> 7 | - |
| ESLint warnings | 684 -> 633 | -51 | 33 -> 32 | plugin/hooks/hooks.js, plugin/bin/lib/wave-lifecycle-server.mjs, plugin/skills/adopt/scripts/install.mjs |
| Duplication % | 2.432415513803064 -> 2.36409289555766 | -0.07 | 126 -> 126 | - |
| Knip issues | 196 -> 211 | +15 | 5 -> 7 | - |
| Dependency cycles | 2 -> 2 | 0 | - -> - | - |
| Coverage lines % | 78.61 -> 78.77 | +0.16 | - -> - | - |
| Coverage branches % | 69.76 -> 69.99 | +0.23 | - -> - | - |
| Coverage functions % | 80.86 -> 80.88 | +0.02 | - -> - | - |
| Coverage statements % | 76.5 -> 76.55 | +0.05 | - -> - | - |


### Added
- Release certification (`pnpm certify`) holds one exclusive FIFO suite lease through all gates and the on-disk receipt, recording load admission and gate results. Package scripts and non-watch Vitest runs also take exclusive leases; the lease ends after the direct child exits (or Vitest itself exits), and background descendants are outside coverage. Interactive commands keep their controlling terminal. Nested commands use one inherited domain marker and never queue behind their own holder. The lane broker proxies through the same filesystem mutex, answers status without acquiring (an older broker's status is reported as unavailable, never guessed), and signals readiness only after listen completes. A saturated broker's refusal exits 75 with the holder named, like a timeout.
- `wt-lane.mjs` runs the lane at low priority by default (`--priority low|normal`: niceness 19 on Linux and macOS, below-normal CPU priority on Windows, idle I/O class on Linux only; the log records what was applied or why it degraded). Extra text for a lane is composed into its brief file: `--attach` (either form) is refused with exit 2 and a message naming that remedy and `WT_LANE_SANDBOX_READ`. The adopted launcher loads its priority helper from the plugin root like its other runtime modules.
- `wt-rules-on-demand` (EXPERIMENTAL, measurement-only) gains an offline transcript judge CLI: extract served-rule cases across compactions and subagents, judge with an isolated tool-less headless call, and score against independent labels. Judge rows live separately from rollback verdicts.
- SDK pilot runs can verify the selected Claude account before sending a prompt and refuse mismatched or unverifiable accounts with an actionable receipt.
- The plugin now refuses `rm` and `rmdir` commands that Claude Code would stop for a critical-path permission prompt (a glob or trailing slash under a variable, a possibly unset variable followed by a system directory name, a variable derived from the working directory, or a critical path written literally) and says what to write instead, with a paste-ready command when the rewrite is unambiguous, rather than leaving the prompt waiting. In `bypassPermissions` mode it also answers that prompt with a refusal when an `rm` target is not a plain literal path. `WT_RM_CRITICAL_PATH_GUARD=warn` turns the refusal into a notice.

### Fixed
- `adopt` counts a static rule moved into `rules-on-demand` as migrated only when the rules-on-demand engine would actually serve its head. A head the engine's own parser rejects (a tool trigger with no kind, `on-demand: false`, empty triggers, a bad regex, a file over the size cap) used to read as `MIGRATED-ON-DEMAND` while the rule loaded nowhere. It now reads `ON-DEMAND-UNVERIFIED` with the parser's reason and the engine path used; the same status is given when the engine cannot be found or loaded, with the paths tried. Either way `adopt` writes nothing for that rule (`--force` included) and exits 1, because the engine the session actually runs may be a different copy that serves the rule, and a static copy would then load it twice. The status names three ways out: fix the head, point `WT_RULES_ON_DEMAND_ROOT` at the engine the session runs, or delete the on-demand copy to go back to a static rule. The SessionStart check shows it on its own line at every session. A project whose `.claude` is a symbolic link to shared storage keeps its project identity, so the active profile's `rules-on-demand` is consulted and no static copy is written beside its migrated rule.
- `adopt` no longer writes a static copy of a rule you moved into `rules-on-demand` with its own on-demand head. `--check --global` used to list that rule as ABSENT in `rules/wt`, and `--install --global` then wrote it back, so the rule loaded twice. Every mode (`--global`, `--dir`, and a plain project run) now reports it as `MIGRATED-ON-DEMAND` with the path it was moved to (whether the engine is enabled in that profile is not checked), and writes nothing, `--force` and `--file` included. For a project's static directory, the active profile's `rules-on-demand` counts too, since both are loaded. When the static directory is a symbolic link into another profile's `rules`, the status says the rule is migrated there but not loaded by this profile, and still writes nothing, since the copy would land in that other profile. The drift hook reads the new status as "not at this location", so a migrated rule raises no double-load warning; a copy genuinely present in both places is still reported by the hook. `--install --global --file <static rule>` no longer fails on the on-demand group that does not hold the file, and an unknown `--file` is refused once for the whole set. Rules are still never installed into an on-demand directory.
- `wt-rules-on-demand` now ties each served compliance window to verdicts by delivery ID and call order. Compliance and manual rollback reports discard copied, duplicate and pre-delivery window verdicts before counting; the read-only reconciliation CLI prints exact anomaly buckets and seeded controls alongside its legacy timestamp comparison.
- The lesson-harvest script now runs when it is started through a symbolic link, for example from a config directory whose `skills/` entry links to another one. It used to compare the link path with its own resolved path, decide it had been imported rather than run, print nothing and exit 0; it now uses the plugin's symlink-safe entry check. The test that keeps raw entry-point comparisons out of the plugin now covers every script under `plugin/`, not only `plugin/bin`, and recognises every raw shape: a `file://` string, `pathToFileURL` or `path.resolve` of `process.argv[1]`, or `import.meta.filename`, in either operand order.
- Session-start hooks distinguish a stale running plugin from a settings-registered duplicate: a plugin-dir replacement or a mid-session plugin update no longer triggers a false duplicate warning. A real double is named when this SessionStart hook itself runs from settings (a settings file, managed settings or a --settings argument) alongside the enabled installed copy; other settings-registered hooks are listed when a readable settings file declares them at SessionStart. The registry hook reports a stale root once, and the adoption check skips comparing adopted copies with the running version until reload or restart while still reporting missing, misplaced, double-loaded and locally edited rules; in that state the install and refresh commands it suggests still come from the running, older plugin root. Project and local scopes are read from the directory the session started in, so a later `cd` no longer changes the verdict.
- The lane sandbox never offers `$HOME`, an ancestor of it, or host lane state as a `WT_LANE_SANDBOX_READ` remedy when `$HOME` does not exist yet and one of its ancestors is a symbolic link (the macOS `/home` layout). The same filter now applies to the directory note of `wt-second-opinion`. A path is refused when either way of resolving it (as written, or through its deepest existing directory) says it is protected, so the change adds refusals and never removes one.
- What is running keeps a live SDK pilot run listed while its runner process is alive, even when a phase that runs inside the runner (discovery, plan, verify, report) writes nothing for ten minutes. The run's header now reads "SDK pilot drives the stages below · <current phase> · <model of that phase> · <elapsed>". The model shown is the lane's model for critic, TDD, review and refutation, and the pilot's served model for the phases it runs itself; no model is shown while the run waits for arbiter review. A runner that is admitted but has not entered its first phase shows as "starting" instead of a bare card title, and one whose phase history has left the log tail shows "phase unavailable". Only a runner launched for the same card keeps a row alive, and a running stage no longer shows the word "unknown" when its age cannot be computed.
- The toolkit's `pnpm lint` now reads the plugin scripts. It used to lint only `toolkit/`, because ESLint skips files outside its base path, so an undefined name or an unused binding in `plugin/` or in a marketplace plugin under `plugins/` passed the gate and reached adopters as a runtime `ReferenceError`. A second pass now runs from the repository root with the same config. It reports errors only and treats `no-undef` and `no-unused-vars` as errors in every shipped plugin script, including `wt-deep-search` and `wt-secret-guard`, whose `.js` files were not linted at all before. Workflow scripts and templates declare the globals the Workflow sandbox injects. The dead bindings this surfaced are removed: an unused parameter, imports, a constant, a helper, and test variables. Runtime behaviour does not change.
- Adopt installs only shipped spec-backed rules into on-demand rule storage, recognised by name (any case) or as the same directory as a project or config `rules-on-demand` root, including through symlinks; every rule write and `--migrate --execute` move is checked at one point, and a migrate that would move a static rule there refuses before moving anything. A directory whose real storage lies in a static rules tree stays static; the SessionStart check identifies misplaced static copies there, and never proposes a static install that resolves to that directory. A static rule migrated there with its own on-demand head counts as placed. For misplaced and double-loaded copies, the check now gives reconciliation guidance (compare, keep local edits, choose the loader) and no longer proposes deleting any copy.
- The second opinion can stop the Codex broker it started on a busy macOS or other `ps`-based host. When the host's process list printed more than 1 MiB, the host adapter's read failed and cleanup reported process discovery as "unavailable on this platform", so the broker and its app-server were left running. The host adapter now reads process lists up to 64 MiB, and a failed read names the command and its cause (for example `process discovery failed: ps ENOBUFS`) instead of blaming the platform.
- What is running shows one row per sandboxed Astra consultation or refutation. The sandbox runs a consultation as a chain of processes that all carry the request; the panel listed each of them, so one consultation appeared four times. It now keeps the innermost process, the real program, and still treats every process of the chain as part of the task when classifying idle helpers.
- SDK pilot receipts now distinguish grace-abort timeouts from SDK stream errors, flag unclosed usage as unavailable, identify long and unfinished tool calls, reconcile elapsed time against the budget, and split measured cost by coverage and missing sources.
- The SDK pilot runner no longer reports a lane that already wrote its receipt as timed out when the process is descheduled past the wait deadline before its first read: the receipt is always read at least once. The queue-not-empty Stop gate accepts `WT_QUEUE_GATE_WORKTREE_LIST_FILE`, a file of `git worktree list --porcelain` output read instead of running git; its tests use it so a slow `git` on a loaded host no longer turns their silent cases into "enumeration failed".
- The shipped secret guard leaves 1Password references literal for `echo` or `printf` with one file output redirection or an unredirected two-stage `| tee` file pipeline, rather than resolving a secret into that file. A reference embedded in a larger string (such as an `export K="op://…"` template line) qualifies only when that write is the whole command; beside any other command it keeps its refusal. The unquoted-`~` allowance covers only that write's redirection target.
- `wt-second-opinion` now checks each file path named in a request at launch against the actual Linux sandbox and refuses unreadable paths (`EXIT=2`) with an actionable remedy instead of treating an empty review as successful. The `WT_LANE_SANDBOX_READ` remedy names the exact path, never its parent directory. Only files refuse: a named directory the sandbox cannot see is reported with a `NOTE:` line and the review runs, and a directory or `/proc`/`/dev` path the sandbox provides itself is accepted. The check does not inspect directory contents.
- Cross-OS dispatch now labels failed tests by step and gating status, keeps diagnostic failures separate from blockers and card drafts, and judges results from job conclusions.

### Changed
- The delegation-routing rule keeps "leave a finished agent idle" but no longer presents a shutdown request as ending the spawning session: a controlled reproduction did not show it (0 of 8 delivered requests on Claude Code 2.1.276 and 2.1.284).

## [0.189.2] - 2026-09-29

### Quality

Patch release: measured on the release tree against the committed quality baseline (`node scripts/quality.mjs delta`, coverage from the release tree's own test run). Cyclomatic and cognitive complexity each rose by 1; duplication fell slightly; ESLint warnings, Knip issues and dependency cycles are unchanged; line and branch coverage rose by 0.15 and 0.25 points.

| Judge | Total before -> after | Delta |
|---|---:|---:|
| Cyclomatic complexity | 126 -> 127 | +1 |
| Cognitive complexity | 268 -> 269 | +1 |
| Longest function (lines) | 700 -> 700 | 0 |
| ESLint warnings | 684 -> 684 | 0 |
| Duplication % | 2.4324 -> 2.4057 | -0.03 |
| Knip issues | 196 -> 196 | 0 |
| Coverage lines % | 78.61 -> 78.76 | +0.15 |
| Coverage branches % | 69.76 -> 70.01 | +0.25 |

### Added
- wt-rules-on-demand tool triggers can use the registered `lsp-symbol-grep` detector to serve rules only for symbol searches in code covered by an enabled, resolvable language server, respecting profile extension mutes. `next-call` compliance records whether the first later matching tool call used the required tool at call start, including calls subsequently refused or denied; transcript tooling marks environment-dependent trigger proof unknown and uses live store verdicts for this kind.

### Fixed
- `wt-rules-on-demand` daily rollback now reverts a migrated rule only when its on-demand follow rate is significantly lower than static (one-sided Fisher exact test, p < 0.05); a gap within noise is reported, not reverted.
- `wt-rules-on-demand` daily rollback no longer counts the user config rules a second time as a home-root project when both paths resolve to the same rules directory; unreadable project rule directories still fail closed.
- Commands printed for you to paste (adopt's check hook and installer remedies, the lane supervisor, `wt-second-opinion`'s consent remedy) now use POSIX-style single-quote escaping on every platform, including Windows paths with backslashes, for Git Bash and PowerShell. Pasting these remedies into cmd.exe is not supported.
- `wt-second-opinion --route auto` no longer falls back to a Claude Opus consult when GPT-lane consent is off or unreadable. A second opinion is meant to come from another model family, so `auto` now refuses with `EXIT=1`, says the second opinion should be asked of the user, and names the remedy for the level that refused: `wt-lane-consent --on` when the account setting is off, `wt-lane-consent --project <repo> --on` when the project narrows consent. `--route opus` still runs the Claude consult when requested explicitly. The `second-opinion` skill now states this purpose and the fallback to the user.
- Adopt now refreshes unedited on-demand trigger frontmatter from the shipped spec, reports edited or unverifiable heads with per-file take/keep commands, and includes the shipped head under `--force`.
- Gate evidence now recognizes the same repository through linked or alternate paths, and staged-file checks stay exact on case-insensitive filesystems.
- The suite-lock broker no longer answers a lane's suite "busy" while capacity is free: a slot is freed as soon as a request is refused, not when the refused client disconnects. Open sockets, rejected ones included, are now capped at twice the served limit, and connections past that cap are dropped.
- After a clock change, the commit guard no longer accepts staged content the gate never saw or refuses an untouched file, and lifecycle reports no longer refuse a delivered file written during the run.
- Push-scope checks now count the union of commits across destination refs while retaining per-destination ancestry rules; the pinned, installable pre-push hook verifies its installation and repository identity, consumes one authorization per approved hook attempt, and refuses unmeasured or unauthorized pushes. Manual checks require `--new-branch` for an absent destination.

### Changed
- SDK roles receive the step-back, e2e, mutation-proof, guard-bound and verify-claims rule sections; a plan revision round receives only its own rule.
- wt-rules-on-demand shipped delegation rules (ladder, addressing, routing at act) are no longer served when a delegate reports upward with SendMessage to `main` or `team-lead` (with or without a ` [ref]` suffix); they are still served on every spawn, and on every SendMessage addressed to anything else, so a pilot or orchestrator that addresses its own delegates keeps receiving them. The ladder and memory-maintenance texts now agree that a newly written agent type can become spawnable in the same session, after a few minutes at most, and say to re-probe rather than declare it unavailable.
- wt-rules-on-demand: every rule-authored trigger and compliance regex now runs on a bundled linear-time matcher (lookarounds included), so no adopter pattern can stall a hook through catastrophic backtracking (for example ^a+a+a+a+a+$ took 638 ms on 101 characters before). The nested-repetition refusal is gone: patterns it used to refuse are accepted. New refusals, with a message saying what to write instead: in the capture-reading fields (id-regex, value-regex, match-block-regex), group 1 inside a quantifier or lookaround, and a quantified body that can match the empty string; legacy octal escapes; programs over the compile budget. Matching work is bounded too: each pattern has a step budget, and one hook call shares a two-second budget across all its triggers. A trigger that runs out is treated as matched, so its rule is served rather than silently skipped, and each such case is written to the journal with the rule, the pattern and the input length. When the shared budget runs out, the hook prints one line giving how many rules were served without being evaluated. The `g` and `y` flags are refused in rule regexes, which never use them.

## [0.189.1] - 2026-09-28

### Quality

Patch release: measured on the release tree against the 0.189.0 baseline (`node scripts/quality.mjs delta`, coverage from the release tree's own test run). Cyclomatic and cognitive complexity each rose by 1 and the longest function shrank by 1 line; duplication fell slightly; ESLint warnings, Knip issues and dependency cycles are unchanged. Coverage moved by less than 0.05 points on every measure.

| Judge | Total before -> after | Delta |
|---|---:|---:|
| Cyclomatic complexity | 126 -> 127 | +1 |
| Cognitive complexity | 268 -> 269 | +1 |
| Longest function (lines) | 700 -> 699 | -1 |
| ESLint warnings | 684 -> 684 | 0 |
| Duplication % | 2.4324 -> 2.4256 | -0.01 |
| Knip issues | 196 -> 196 | 0 |
| Coverage lines % | 78.61 -> 78.65 | +0.04 |
| Coverage branches % | 69.76 -> 69.78 | +0.02 |
| Coverage functions % | 80.86 -> 80.83 | -0.03 |
| Coverage statements % | 76.50 -> 76.49 | -0.01 |

### Added
- The shipped TypeScript language server now selects a workspace TypeScript server or a host TypeScript 7 native server and provides navigation and diagnostics for `.js`, `.mjs`, `.cjs`, `.jsx`, `.ts`, `.mts`, `.cts`, and `.tsx` files.

### Changed
- `wt-rules-on-demand` verdicts: a served `bash-command` or `tool-input` rule now records a verdict on every act it governs until compaction, as a named check does, instead of only on the call it rode or within its window; a `model` rule's classifier now sees the tool call that served it; turn-correlation verdicts are recorded only for rules served in that context.
- Executor roles now choose their launcher from each phase's model, so a consented GPT implementation can use a Claude refuter (and Claude code can use GPT review); GPT models still require lane consent.

### Fixed
- SDK pilot lifecycle: a lane receipt and the gates that follow it are no longer refused when the system clock steps backwards. The receipt's freshness now rests on its launch nonce alone, and gates are ordered after the lane by a server-side receipt count instead of file modification times (card 1873939897).
- `wt-rules-on-demand` transcript scan: a rule delivered past the first 16 KiB of a refusal that serves several rules at once is now counted as delivered, and the refused call is no longer judged as an executed act. Before, every act that rule governed read as a trigger miss, the evidence the daily rollback acts on.
- `wt-rules-on-demand` serving: a rule triggered by a tool call, or by a prompt, no longer aborts the hook after it is claimed. The host's `ui.log` returns nothing, so the progress line threw and the host skipped the hook: a tool-triggered rule was marked served but its text never reached the model.
- SDK runner, Claude executor and orchestrator judge: an account with a claude.ai connector (for example Claude Docs) no longer kills every SDK role at its initialization receipt. Connectors load by default for claude.ai-authenticated users and fall outside every role's tool surface; each role's query now runs with `ENABLE_CLAUDEAI_MCP_SERVERS=false`. Plugin-provided MCP servers are unaffected.
- SDK runner: a Claude critic launched in the first, two-lane plan round is no longer refused for its report name (`critic-report.A.<nonce>.md` / `.B.`). Only critics accept a lane id, and the Claude executor takes the runner's report line rather than one quoted in the pilot's context. The run summary's `executor_variants` now names each role's executor family.

## [0.189.0] - 2026-09-28

### Release notes
- **Maturity.** `wt-rules-on-demand` is EXPERIMENTAL: opt-in, off unless enabled, and its delivery and migration evidence has been exercised on one machine only. Everything else in this release is approved for general use.
- **Windows.** The suite-lock broker and endpoint-relay tests do not run on Windows: both mechanisms exist only inside the Linux lane sandbox, and the tests need unix-domain socket paths that Windows runners do not serve. No Windows code path changes because of this.
- **Not verified in this release.** The Function Hooks host's own time limit on a rule's trigger pattern has not been measured; the shipped trigger patterns are written to run in linear time. The documentation and coverage audits and the marketplace install test were not run for this release.

### Quality

Minor release: measured on the release tree against the 0.188.2 baseline (`node scripts/quality.mjs delta` after a fresh `pnpm quality:coverage`). Duplication, Knip issues, ESLint warnings, longest function and cyclomatic complexity improved; cognitive complexity rose by 2. Coverage fell by about 3 points on every measure; the cause has not been analysed yet and is tracked for the next release.

| Judge | Total before -> after | Delta |
|---|---:|---:|
| Cyclomatic complexity | 127 -> 126 | -1 |
| Cognitive complexity | 266 -> 268 | +2 |
| Longest function (lines) | 709 -> 700 | -9 |
| ESLint warnings | 686 -> 684 | -2 |
| Duplication % | 2.6416 -> 2.4324 | -0.21 |
| Knip issues | 220 -> 196 | -24 |
| Coverage lines % | 81.70 -> 78.61 | -3.09 |
| Coverage branches % | 72.07 -> 69.76 | -2.31 |
| Coverage functions % | 83.24 -> 80.86 | -2.38 |
| Coverage statements % | 78.74 -> 76.50 | -2.24 |

### Added
- The Agent spawn guard now warns when a spawn would inherit the session model without a model pin; built-in agents' own defaults and the environment's subagent default model count as pins. It never refuses a spawn for this reason. Forks are exempt, and agent definitions that cannot be resolved produce no warning.
- Model-fallback observability: `wt-model-fallback-check.mjs` inspects Claude session and agent transcripts for served-model changes, classifier notices, refusals and fallback targets; PostToolUse and SubagentStop hooks warn the parent and user without blocking. SDK callers log the same warnings, and second-opinion outputs label classifier outcomes.
- SDK runner: a Definition-of-done criterion that the critic blocks on in two consecutive plan rounds is escalated to the run's parent, never to a person. The parent answers only through `wt-pilot-runner.mjs decide --run <id> --dod <n> --reading <text>`, which writes atomically to the runner's per-run host state outside every lane-writable sandbox bind; the lifecycle supplies its bound reading to the pilot, and `DECISION` prose in mailboxes or lane files has no special meaning. Without an answer within 15 minutes, the card criterion's literal words bind verbatim and the critic may not block again on that criterion for the rest of the run; the next critic brief, pilot report, and run summary quote both. Card-term lookup accepts shorter labels and normalizes curly quotes, transition state remains unchanged if decision-request publication fails, dispute identity is consistently the DoD number, and the mandatory `## Card terms: reading chosen` plan section is now enforced.
- Host-layer changes on develop can now be selected from a versioned path list and dispatched to the public cross-OS matrix with scoped push authorization, run evidence, failure diagnostics, and a release-check blocker for recorded red or pending runs.
- `wt-rules-on-demand` (EXPERIMENTAL) marketplace plugin: opt-in Function Hooks delivery of rule files at matching acts, evidence-bound migration and daily dry-run quality reports.
- Toolkit suite: a fixed-wait census (`pnpm test:fixed-waits`, also enforced inside `pnpm test`) refuses a new test that pauses for a fixed number of milliseconds or bounds another process's output with a cap of 10 s or less, unless the site is converted to an event wait or carries a named exemption (`duration-bound`, `not-a-wait`, or `convertible` with its owning card) in `toolkit/scripts/fixed-wait-allow-list.mjs`.

### Changed
- SDLC rule's E2E section: an agent or skill shipped to act on another project is now end-to-end checked by deploying it to the copy that project runs and having that project's own session invoke it, since a run driven from the builder's session proves only the tool, not the agent.
- Documented the trust limits of the lane-writable-state relocation: the sandbox-backed protection against a lane forging its supervision record, extending its own timeout, or planting a followed path is Linux-only (macOS/Windows lanes run unsandboxed with the owner's rights); a long-lived orphan-watch process needs its own restart after a plugin upgrade, not only a re-adopted launcher; `.lane/pilot-mailbox.txt` is confirmed as a lane-writable, unauthenticated observability channel, never a control input; and a lane's display fields in the companion Workflow Observatory app (model, session id, activity, PID fallbacks) are read from the worktree and are advisory, never a trust signal.
- Restored unconditional anomaly, fan-out, distributed-twin, escalation, reporting, board-sweep, memory-integrity and cross-platform shipping duties to always-loaded rules; fan-out now loads its companion before Agent as well as Workflow calls.
- Main guard and release-push gate: a refusal now says why a present allow-once file did not apply. The cases are: a different command (described by shape, such as an extra `cd … &&` prefix or the first differing character, never echoed, since the file is shared and a command can carry a credential), an empty reason, the unfilled `<why>` placeholder (now refused, so copying the printed JSON verbatim no longer authorizes), an entry already spent by another tool call, an unparseable file, or a call with no `tool_use_id`. The main guard's refusal also prints the exact allow-once JSON for the refused command, as the release gate already did.
- Slimmed the always-loaded plugin rules by moving memory maintenance, delegation routing and addressing, board sweeps, distributed-twin checks, monitoring, Workflow fan-out, review/refutation, and gate-log guidance into pre-act companions. Split the oversized delegation and memory companions to fit the fallback delivery limit. The rules' operative-order inventory and static private-rule anchors remain checked; adoption registry now includes the new companions.

### Fixed
- A sandboxed opencode/codex lane no longer has write access to the machine-wide suite-lock directory: a host-side broker takes the lock for the lane (the holder is the broker's host pid, so every copy of the lock code judges it correctly), the lock root is masked read-only inside the sandbox, a writable bind overlapping it is refused, and holder text printed in waiting lines is stripped of control and bidi characters. A lane command whose broker disappears is stopped with exit 75.
- Suite-lock broker hardening: a lane acquisition cancelled before it starts no longer opens a broker connection that could leave the host lock held; a waiter whose half-created lock was reclaimed no longer deletes the replacement holder's lock when it resumes; the broker closes refused and busy connections within one second even when the client keeps its end open, so refused clients cannot use up its connection slots; and the bridge exit message names the suite-lock broker correctly.
- Host-side relays of a sandboxed lane now die with the process that started them, SIGKILL included (Node relay under the same parent watchdog as the egress proxy; a zombie parent counts as dead). The previous host `socat ... fork` relays could outlive their lane by hours.
- `wt-claude-executor` no longer hands the owner's full environment to the SDK worker and query: it passes a minimal, value-checked environment, and the SDK's own credentials are unset for sandboxed Bash commands (`sandbox.credentials.envVars`). A model reached through a remapped harness alias can no longer read unrelated owner tokens from its shell.
- opencode and codex children launched through the plugin's shared launcher now have their environment checked by VALUE as well as by name. An admitted variable carrying URL userinfo (`https://user:secret@host`, or `user:secret@proxy:3128` in a proxy, URL, URI, endpoint or host variable), a credential-named query parameter (`?api_key=`, `?subscription-key=`, `?code=`, `?sig=`, percent-encoded names included), a credential-named header item (`Authorization=…`, `x-api-key=…`, `x-functions-key=…`, cookies) or a `Bearer`/`Basic` token is not passed. A variable whose name ends in `HEADER` or `HEADERS` (for example `OTEL_EXPORTER_OTLP_HEADERS`) is passed only when every item names a non-secret header (`content-type`, `accept`, `user-agent`, `traceparent` and similar); anything else is refused as a header carrier. Path-like variables (`PATH`, `HOME`, temp and XDG directories, Windows system paths) are never value-inspected. A refusal warning names the variable and the reason, never the value, and is printed once per process. A variable listed in `WT_EXTERNAL_MODEL_ENV_ALLOW` that is refused (a session Anthropic credential, credential-shaped name, execution hook, configuration carrier, invalid name) is now reported instead of being dropped silently. The selected provider's own key is still passed unchanged, and a fallback provider name the known map assigns to another provider is no longer resolved. The deep-search worker's child still admits only fixed OS names and the selected provider's names; its provider-name resolver now reads the first parseable OpenCode registry, like the shared one, and a parity test holds the two together.
- Windows lane launches now protect host logs and brief-cleanup directories beneath OpenCode's `XDG_DATA_HOME` (or its default share directory) and no longer treat `XDG_SHARE_HOME` as an OpenCode writable root.
- Lanes: an exited or abandoned lane whose child is gone no longer blocks the next launch while its worker identity is uncertain; refusals for lanes that may still be live now include the classification reason.
- Windows lane launches now accept absolute host-owned logs and brief-cleanup directories while still refusing paths inside the worktree or other lane-writable roots, including case variants and aliases.
- Lanes: when the lane CLI exits, the worker now sends SIGTERM to its whole process group (and waits its grace period) before it publishes the exited state or the EXIT receipt, so the next phase no longer starts while the finished lane's descendants are still unsignalled.
- SDK pilot lifecycle: when a lane launch prints no worker pid, the refusal now carries the launcher's exit code and its stderr (collapsed, capped at 500 characters) instead of only `missing launcher pid`, so a refused or crashed launch says why.
- Agent-definition lookup now scans bounded project, user and registered plugin trees, honors marketplace agent paths, and reports uncertain or conflicting definitions to spawn guards instead of treating them as missing. Shared frontmatter reading uses a bundled YAML parser for nested values, quotes, comments, BOM and multiline content in skills and memory notes.
- Lanes: a detached lane worker that refuses or crashes before its first stage now leaves its error in the lane log instead of vanishing after the launcher reported success.
- Lanes on macOS and Windows: protected reads of briefs and archives work without a sandbox and still refuse links and paths outside the worktree; the egress log opens under an aliased temp directory and refuses a parent swapped before open; a removed worktree under an aliased or short-name parent keeps its host-state directory; `wt-lane-wait` waits briefly for the host exit record instead of reporting an unknown exit; the What is running pane reads its files on Windows; the fixed-wait census sees a platform-conditional wait.
- Cross-OS host-layer dispatch: a complete matrix (ubuntu, windows and macos jobs all ran to a real conclusion) where one job failed used to print `MATRIX INCOMPLETE: conclusion <x>` — the same wording as a genuinely missing or not-run job — because the verdict read the run's overall `conclusion` field before checking the jobs themselves. It now says `MATRIX COMPLETE: N of 3 jobs failed (<names>)` whenever every job is present and concluded, and reserves `MATRIX INCOMPLETE` for an actually short matrix (no jobs, a missing OS, or a job that never ran); the red result and its exit code are unchanged.
- Toolkit tests: the wake-channel tests deposit wakes the way the shipped observer does (stage, then rename), which removes the lost-wake race behind their CI timeouts; the artifact-server claim tests wait for the published claim owner rather than any directory entry; the two host-timing quarantines are lifted and an empty quarantine list now keeps every test blocking.
- SDK runner: a pilot run with the Planka MCP configured (`planka_mcp_url` / `WT_PLANKA_MCP_URL`) no longer dies at its initialization receipt. The receipt lists the board server's whole tool surface while the pilot may call only six board operations; the receipt check now accepts the listed board tools for the pilot role, and the call-time fence stays the authority (every other board call is still denied, and an unknown non-board tool still fails the receipt).
- On Windows a suite-lock waiter no longer fails while a holder releases: an EPERM, EACCES or EBUSY from an entry being deleted by another process is retried (up to five seconds) instead of ending the wait, and lock and ticket removals retry the same codes.
- The suite lock no longer reclaims a live holder: a waiter's own --wait-s never shortens the stale bound (a sandboxed lane with a short wait used to reclaim a running host suite and run a second suite at once); only the head of the queue reclaims, and it deletes the lock only if it is the same instance it judged stale; a lock directory left without a holder record is reclaimed after one minute.
- SDK runner and orchestrator: a run's own gates (`pnpm typecheck`, `pnpm lint`, `pnpm test` over the delivery) no longer receive the runner's `WT_*` configuration. A variable set only to launch the runner (for example `WT_AGENT_SDK_PATH`) used to reach the delivery's suite, where a test reading it turned a correct delivery into a PARTIAL. Every `WT_*` key is now dropped except the suite-lock and vitest-tuning keys the gate machinery reads (`WT_SUITE_LOCK*`, `WT_TEST_MODE`, `WT_VITEST_MAX_WORKERS`); every other variable (PATH, HOME, locale, temp) passes unchanged.
- `wt-second-opinion` no longer leaves the Codex broker and its app-server running when the companion exits before a process snapshot has seen the broker (a fast companion, or a slow `ps` on a loaded host). At cleanup the broker is identified from the `broker.json` the companion wrote into this call's private data directory, which outlives the companion, and a broker older than the call is still refused. The start-order check now compares wall-clock times on every adapter, so on Linux a broker is no longer rejected when the companion has already left the snapshot.
- The suite lock serves waiters first come, first served: each waiter takes a numbered ticket and only the oldest live one may take the lock, so a waiter no longer starves behind arrivals; the waiting line shows the queue position, a dead waiter's ticket is skipped by the holder's own liveness rules, and the recorded command is printed with control characters replaced.
- The autonomy watch no longer repeats "AUTONOMY MANDATE CLOSING" (or an identical wake) at every poll when other sessions, in other projects or config dirs, run the same watcher. Those watchers share the machine-wide state dir and used to judge this session's per-session records against their own project directory, find no transcript, and delete them each minute. Records now carry their owner's transcript path, and only its absence expires them; records written by older versions keep the previous rule until their owner rewrites them.
- DoD dispute decisions are write-once and deadline-bound under a stale-reclaimable exclusive store lock. Timeout findings are mechanically downgraded, the pilot sees the lifecycle's bound reading before revising the plan, and request/status publication retries without half-committing. Raw fenced card criteria survive fallback; extra sandbox writable binds overlapping the store are refused, non-regular lane request files are replaced safely, and unsandboxed runs warn about their same-user authority limit.

## [0.188.2] - 2026-09-26

### Changed
- External lane defaults now use `openai/gpt-6-sol`, while `openai/gpt-6-luna` is allowed for explicit lane selection. The older GPT-5.6 Luna, Terra, and Sol tiers remain allowed; `-fast` variants remain refused.
- GPT lane executor role table (owner-approved 2026-09-26): code and standard critic move to `openai/gpt-6-sol` (code at `high`, critic at `max`); hard critic, review and refutation use `openai/gpt-6-astra` (critic `max`, review/refutation `medium`) so Sol never reviews its own code. Refutation moves from `xhigh` to `medium`. The forced `xhigh` code variant is scoped to `openai/gpt-5.6-sol` only.
- Hard GPT-lane implementation uses Sol and review uses Astra; executor effort bases now follow model family (GPT critic/code `max`/`high`, Claude critic/code `xhigh`/`medium`) with empty variant options deferring to that family base.
- An effort explicitly saved in plugin options still wins over the new family bases.

### Fixed
- Lane gates run from the repo root now resolve the pinned pnpm. Corepack resolves the pnpm version by walking up from the working directory, then pnpm checks it against the `--dir` target's own pin; only `toolkit/package.json` carried a `packageManager` field, so `pnpm --dir toolkit <gate>` invoked from the repo root failed for any Corepack user whose default pnpm was not already the toolkit's pin and who had no ancestor directory pinning it either (`configured to use 11.10.0 of pnpm. Your current pnpm is vX.Y.Z`). The root `package.json` now pins the same `pnpm@11.10.0`, checked equal to the toolkit's pin by a new test.
- `WT_SUITE_LOCK_CMD` now names the dedicated `wt-suite-lock-run` executable, so every following word is run literally under the suite lock, including commands named `run`, `status`, or `release`. The administrative `wt-suite-lock` CLI again rejects unknown subcommands with usage. The runner forwards its arguments verbatim on POSIX (`"$WT_SUITE_LOCK_CMD" pnpm test`, no shell re-parsing); on Windows, `cmd.exe` still re-parses `%`, `^` and `&` in an unquoted argument, so a command carrying those characters should be run as `node wt-suite-lock.mjs run -- …` instead. It also tolerates a `run --` (or bare `--`) prefix an older adopted `wt-lane.mjs` still supplies itself, so `adopt --set scripts` need not land before both sides work together — re-adopt `wt-lane.mjs` (`adopt --set scripts`) anyway to pick up the current launcher.
- `wt-suite-lock.mjs` and `lane-egress-proxy.mjs` compared `process.argv[1]` to `import.meta.url` directly to decide whether they were invoked directly; reached through a symlink, that comparison never matched, so the file printed nothing and exited 0 instead of running. Both now use the existing symlink-safe `isInvokedDirectly` guard (`lib/host/entry-guard.mjs`), which every other entrypoint in `plugin/bin` already used.
- `suiteLockCli` (`lib/host/lane-sandbox.mjs`) now also refuses a suite-lock runner file that exists but lost its POSIX execute bit, with "update or reinstall workflow-toolbox" rather than a spawn failure deep inside a lane.
- Lane sandbox (Linux): Codex second opinions and codex lanes had no working shell inside the sandbox since 0.188.0 when the `codex` executable was reached through a symlink. Executable symlinks are now recreated inside the sandbox, pointing at the bound real executable location, so sibling helpers such as `codex-code-mode-host` remain discoverable without exposing the symlink's containing directory. The behavior is generic for symlinked executables, including OpenCode.
- Late read-only executable overlays now preserve binaries beneath private-home remaps without covering a writable bind, private remap target, or protected path. Colliding binary directories narrow to the executable file; colliding Node toolchain prefixes narrow to `bin` and `lib`, with a named refusal if narrowing cannot preserve the boundary or a kept executable link would dangle.

### Quality

Patch release: measured on the release tree against the 0.188.1 baseline (`pnpm quality:delta`). Coverage rose on all four measures; ESLint warnings rose by one (685 -> 686, still under the 687 ceiling), carded for removal; every other judge is unchanged.

| Judge | Total before -> after | Delta |
|---|---:|---:|
| Cyclomatic complexity | 127 -> 127 | 0 |
| Cognitive complexity | 266 -> 266 | 0 |
| ESLint warnings | 685 -> 686 | +1 |
| Duplication % | 2.6449 -> 2.6416 | 0 |
| Knip issues | 220 -> 220 | 0 |
| Coverage lines % | 81.65 -> 81.70 | +0.05 |
| Coverage branches % | 71.98 -> 72.07 | +0.09 |

## [0.188.1] - 2026-09-26

### Fixed
- Lane sandbox (Linux): `wt-second-opinion.mjs --route astra` failed on every run since 0.188.0 with `CODEX_HOME points to "/run/user/<uid>/wt-lane-sandbox-…/codex-home", but that path does not exist`. The Codex child was handed its per-run private home by its HOST path, under the runtime directory the sandbox hides by design; it now receives the path that home is bound at inside the sandbox (`~/.codex`). `~/.codex` on the host stays read-only, the refreshed `auth.json` is still written back, and a user-set `CODEX_HOME` is unchanged. A new test asserts, for the Codex and OpenCode profiles, that every path passed with `--setenv` lies under a bind, remap, tmpfs or created directory inside the sandbox.

### Quality

Patch release: measured on the release tree against the 0.188.0 baseline (`pnpm quality:delta`). No ratchet moved beyond noise: duplication fell marginally (2.6450 % -> 2.6449 %), every other judge is unchanged, and line coverage moved -0.01 point with the one-line fix and its new test (thresholds still met).

| Judge | Total before -> after | Delta |
|---|---:|---:|
| Cyclomatic complexity | 127 -> 127 | 0 |
| Cognitive complexity | 266 -> 266 | 0 |
| ESLint warnings | 685 -> 685 | 0 |
| Duplication % | 2.6449833645758702 -> 2.6449314476951313 | 0 |
| Knip issues | 220 -> 220 | 0 |
| Coverage lines % | 81.66 -> 81.65 | -0.01 |

## [0.188.0] - 2026-09-26

### Added
- Run every external lane child (OpenCode launcher, envelope, verifier, observer, intercept hook and skill-fence probes; the Codex companion behind second-opinion) in a bubblewrap sandbox on Linux, built from an allow-list of binds: the worktree, the toolchain and the CLI's own config and credentials are visible, while `~/.ssh`, `~/.claude`, `/run/user/<uid>` secrets and other processes are not. `WT_LANE_SANDBOX_READ`/`WT_LANE_SANDBOX_WRITE` add a path, each launch records its sandbox status, and hosts without a working `bwrap` say so in one line and keep the environment allow-list only. The suite lock now records PID namespaces so a sandboxed lane and the host never reclaim each other's live lock.
- Harden the external-lane sandbox to a full security boundary: isolate the network (`--unshare-all` + `--new-session`) so no host loopback service is reachable, with a `socat` unix-socket relay restoring only the configured local model endpoint; overlay the git pointer/config files read-only and refuse a gitdir outside `<common>/worktrees/` (and harden every host-side git call with `-c core.fsmonitor=false -c core.hooksPath=/dev/null`); give OpenCode private per-run data/cache/state with the shared cache read-only; run Codex on a private per-run `CODEX_HOME` with `~/.codex` read-only; bind the observer and second-opinion working directory read-only and refuse a working directory of `/`, `$HOME` or an ancestor; refuse the launch when a present `bwrap` probe fails (never falling open); detect the sandbox from the user-namespace map and match a lock holder by PID-namespace and start time; and install lane worktrees with `--config.package-import-method=copy`.
- Groovy pack: ship the `groovy-language-server` declaration for `.groovy` as a navigation server (`diagnostics: false`: with no classpath it reports every dependency import as `unable to resolve class`); measured starting as `plugin:workflow-toolbox:groovy` and answering documentSymbol. `.gradle` stays unmapped. Pack declarations may now set `diagnostics: false`.
- Turn deep grounding into an automatic, configurable behavior: a three-layer source registry and `wt-grounding-sources.mjs` discovery CLI, concise prediction-first skill orders with dated fiche refresh rules, a cooldown-aware prompt injection, and an observe-by-default pre-send check with an opt-in once-satisfiable refusal. The check journals would-refuse/refused decisions for later tuning; no always-loaded rule is added.

### Fixed
- Artifact server: the shared, detached server now runs from its own state directory instead of inheriting the working directory of whichever session (or `restart` caller) started it. On Windows a live process's working directory cannot be deleted, so the server, and every PowerShell identity probe it spawns, pinned the first session's project or worktree for the server's whole lifetime.
- `quota-drop.mjs`: the `(now …)` label printed by the quota watcher was built from `currentResetsAt` (the new window's own reported reset time) instead of the actual `nowMs`, so a reset printed as "now" a time hours or days away from the real clock. The label now always reflects `nowMs`; the new window's own reset time, when present, is printed separately under its own `next reported reset …` label. The reset decision itself (which was already keyed off `nowMs`) is unchanged.
- `wt-lane.mjs`: a lane now actually receives `WT_SUITE_LOCK_CMD`. The launcher set it, but the external-model environment allow-list stripped it before the OpenCode child started, so a lane gate could never take the machine-wide suite lock through the documented variable. The adopted launcher (`adopt --set scripts`) pointed the variable at `<config dir>/scripts/wt-suite-lock.mjs`, which is never installed; both launchers now take the CLI from the plugin runtime they load (`suiteLockCli` in `lib/host/lane-sandbox.mjs`), so an adopted copy gets the installed plugin's own file, and a launcher refuses to start a lane when that file is missing. Inside the Linux lane sandbox the plugin root is bound read-only so the CLI and the files it reads at import are reachable; the lock directory stays shared read-write as before. Re-adopt `wt-lane.mjs` to pick up the adopted-launcher half. Known limitation: the value is a quoted command string, so a lane shell must re-parse it (`eval "$WT_SUITE_LOCK_CMD …"` or `sh -c`); `$WT_SUITE_LOCK_CMD cmd` fails under zsh and keeps literal quotes under bash.

### Changed
- SDK runner effort defaults: standard pilots (`pilot_variant`, `sdk_pilot_variant`) and the implementer (`executor_code_variant` left empty) now run at `medium` instead of `high`; GPT Sol implementation keeps `xhigh`. Hard pilots, orchestrators, critics, reviewers and refuters keep `high`. An explicit plugin option, `WT_*_VARIANT` environment value or profile setting still wins. The run summary now records `executor_variants`, the effective effort and its origin for every executor role, resolved the way each lane is launched.
- SDK runner effort defaults: critic, review and refutation executors (`executor_critic_variant`, `executor_review_variant`, `executor_refutation_variant`) now default to `xhigh` instead of `high`. An explicit plugin option, `WT_EXECUTOR_*_VARIANT` environment value or profile setting still wins.
- Java pack: `java` now starts through the plugin's `wt-jdtls` launcher (`node ${CLAUDE_PLUGIN_ROOT}/bin/wt-jdtls.mjs`). When the `jdtls` on PATH is the upstream launcher, it runs it with an absolute `python3`/`python.exe` on a Java 21+ JVM passed through jdtls's own `--java-executable` (JAVA_HOME when it is 21+, else `java` on PATH, else an installed JDK: `WT_JDTLS_JDK_DIRS`, SDKMAN, `/usr/lib/jvm`, `/usr/libexec/java_home`, Program Files, `~/.jdks`), leaving `JAVA_HOME` alone; any other `jdtls` wrapper runs unchanged. A session whose `JAVA_HOME` is Java 17 no longer crash-loops the server; every refusal (no JDK 21+, no jdtls, no Python, a command that cannot start) answers the client's `initialize` with one line naming the cause.
- Split the six large shipped rules into reasoning-focused core files and reviewed `-at-act` halves with adjacent trigger specs; adopt still installs both halves statically when no on-demand engine is present.
- Keep decision-time and report-time obligations in the always-loaded halves, preserve whole paragraphs across the split, and scope on-demand triggers to real command and brief-writing acts.
- Refuse each governed act once before execution, and use one shell-aware command-head pattern across Bash triggers so wrappers, assignments, separators, and quoted command-like text are handled consistently.
- `wt-memory-hygiene`: rationale and field cases are no longer kept beside a rule behind a pointer; the repository history is the record.

### Removed
- The shipped rules' rationale pointer lines (six, in `wt-answer-first-reporting`, `wt-delegation-ladder-at-act`, `wt-durable-fix-at-the-right-level`, `wt-sdlc` and `wt-verify-by-ground-truth-at-act`) and the `plugin/docs/rules-rationale/` bundle they pointed into. Every always-loaded rule gets shorter; the removed text stays in the repository history.
- The adopt `docs` set: `--set all` no longer installs anything under `docs/wt/`, and `--set docs` exits with an explanation. A `<config-dir>/docs/wt/` copy adopted earlier is left untouched and may be deleted.
- The one-off `toolkit/scripts/verify-rules-rationale-split.mjs` verifier and the referential test over the bundle, replaced by an inverse lock: no shipped rule points into a rationale file.

### Quality

Measured on the release tree against the 0.181.0 baseline (`pnpm quality:delta`). No ratchet was loosened: ESLint warnings fell to 685, duplication to 2.64 %, knip issues to 220 and the biggest file by 10 lines; cyclomatic complexity is unchanged, cognitive complexity (+5) and the longest function (+1 line) carry over from 0.187.2. The external-lane sandbox is Linux-only (bubblewrap); macOS and Windows keep the environment allow-list and say so in one line.

| Judge | Total before -> after | Delta | Touched files before -> after | Resorbed files |
|---|---:|---:|---:|---|
| Cyclomatic complexity | 127 -> 127 | 0 | 127 -> 127 | plugin/bin/lib/lifecycle-launch.mjs |
| Cognitive complexity | 261 -> 266 | +5 | 261 -> 266 | plugin/bin/lib/lifecycle-launch.mjs |
| Biggest file (lines) | 2729 -> 2719 | -10 | 1747 -> 2084 | - |
| Longest function (lines) | 708 -> 709 | +1 | 426 -> 495 | - |
| Max depth | 7 -> 7 | 0 | 6 -> 6 | - |
| Max params | 7 -> 7 | 0 | 6 -> 7 | - |
| ESLint warnings | 687 -> 685 | -2 | 20 -> 19 | plugin/bin/wt-lane.mjs, plugin/skills/adopt/scripts/install.mjs, plugin/bin/lib/lifecycle-launch.mjs |
| Duplication % | 2.885613003631333 -> 2.6449833645758702 | -0.24 | 150 -> 126 | plugin/skills/adopt/scripts/install.mjs |
| Knip issues | 221 -> 220 | -1 | 5 -> 5 | - |
| Dependency cycles | 2 -> 2 | 0 | - -> - | - |
| Coverage lines % | 42 -> 81.66 | +39.66 | - -> - | - |
| Coverage branches % | 40.12 -> 71.99 | +31.87 | 0 -> - | - |
| Coverage functions % | 44.48 -> 83.14 | +38.66 | 0 -> - | - |
| Coverage statements % | 40.62 -> 78.69 | +38.07 | - -> - | - |

## [0.187.2] - 2026-09-25

### Added
- Ship right-sized Agent tool defaults: `wt-implementer-sonnet` for settled test-first increments, `wt-implementer-opus` for judgment-heavy implementation, read-only `wt-reviewer` for adversarial plan or diff review, and low-effort `wt-chores` for board/card work, CI triage, and mechanical summaries. A journaled fail-open Agent pre-tool guard refuses a new absent or `general-purpose` type unless the prompt records an unfenced `general-purpose because: <reason>` sentence, while preserving resumes and decoding host string/structured inputs; its bounded registration names the host-resolvable `workflow-toolbox:wt-*` alternatives.

### Fixed
- Use the shared fail-closed realpath entry guard for every `plugin/bin` CLI and hook, so symlinked, Windows short-path, and versioned plugin-cache invocations execute normally while query- or hash-qualified imports remain inert.
- Recognize adopted rules moved into project or config `rules-on-demand/` directories: checks compare only the adopted body, refreshes preserve the engine-owned frontmatter byte for byte and stay in place, and the SessionStart hook no longer requests a duplicate static install. Static plus on-demand copies are reported as a double load, while directory-symlink aliases resolve as one location.

### Quality

Measured on the release tree against the 0.181.0 baseline (`pnpm quality:delta`). Cognitive complexity rose by 5 and the longest function by 1 line; no ratchet was loosened. ESLint warnings fell to 684 (ceiling 687), duplication, knip issues and the biggest file fell; coverage figures count spawned processes. One test fails on this machine only under host load (`wake-floor-in-flight`, a known procfs scan cap); it is not a regression of this release. The SDK pilot runner remains experimental.

| Judge | Total before -> after | Delta | Touched files before -> after | Resorbed files |
|---|---:|---:|---:|---|
| Cyclomatic complexity | 127 -> 125 | -2 | 94 -> 123 | plugin/bin/wt-actionable-snapshot-producer-hook.mjs |
| Cognitive complexity | 261 -> 266 | +5 | 145 -> 124 | - |
| Biggest file (lines) | 2729 -> 2719 | -10 | 2729 -> 2719 | plugin/bin/wt-observe.mjs, toolkit/packages/debugger/src/observe-cli.ts, plugin/bin/wt-verifier-cli-guard-hook.mjs |
| Longest function (lines) | 708 -> 709 | +1 | 426 -> 493 | - |
| Max depth | 7 -> 7 | 0 | 7 -> 7 | - |
| Max params | 7 -> 7 | 0 | 7 -> 7 | - |
| ESLint warnings | 687 -> 684 | -3 | 37 -> 36 | plugin/bin/wt-observe.mjs, plugin/bin/wt-lane.mjs, plugin/skills/adopt/scripts/install.mjs |
| Duplication % | 2.885613003631333 -> 2.7010485125169317 | -0.18 | 150 -> 150 | - |
| Knip issues | 221 -> 218 | -3 | - -> - | - |
| Dependency cycles | 2 -> 2 | 0 | - -> - | - |
| Coverage lines % | 42 -> 81.13 | +39.13 | - -> 5.64 | - |
| Coverage branches % | 40.12 -> 71.65 | +31.53 | - -> 1.44 | - |
| Coverage functions % | 44.48 -> 82.62 | +38.14 | - -> 3.03 | - |
| Coverage statements % | 40.62 -> 78.24 | +37.62 | - -> 4.83 | - |

## [0.187.1] - 2026-09-25

### Fixed
- The 0.187.0 release CI was red on macOS and Windows; every job is green again on Linux, macOS and Windows. The Windows test step no longer hangs until its timeout: a hook module imported by a test ran its entry and blocked on stdin, and hook modules now run their entry only when invoked directly, compared by real path so a symlinked or short-name invocation still runs. The main-session guard inspects merges with an empty hooks directory and global config on every platform, so a repository's hooks cannot execute. Temporary-path comparisons tolerate macOS `/private/var` aliases and Windows short names, and the lane wait, process-enumeration and orphan-watch fixtures own their process trees.

### Changed
- Start OpenCode and Codex external-model processes with a shared environment allow-list, excluding session Anthropic credentials and unrelated exported secrets; users can explicitly add required non-credential names with `WT_EXTERNAL_MODEL_ENV_ALLOW`. Proxy variables remain available, so credentials embedded in a proxy URL such as `user:password` reach the child. The remaining same-OS-user boundary, including readable credential files and sockets, requires the tracked OS-sandbox follow-up. The quota probe now prefers the active session's `CLAUDE_CODE_OAUTH_TOKEN` and never falls back to saved credentials when that token is refused. A launch that names a model receives that provider's credential and required extras (Azure: key plus resource name), resolved from OpenCode's offline provider registry with a logged `<PROVIDER>_API_KEY` fallback; a registry entry can never authorize another known provider's key or a session Anthropic credential in any letter case. `wt-deep-search` forwards a provider credential only for an explicit model or `OPENCODE_MODEL`; with neither, it passes none, as before.

### Quality

Measured on the release tree against the stored baseline. No ratchet was loosened.

| Judge | Total before -> after | Delta |
|---|---:|---:|
| Cyclomatic complexity | 127 -> 125 | -2 |
| Cognitive complexity | 261 -> 266 | +5 |
| Biggest file (lines) | 2729 -> 2729 | 0 |
| Longest function (lines) | 708 -> 709 | +1 |
| Max depth | 7 -> 7 | 0 |
| Max params | 7 -> 7 | 0 |
| ESLint warnings | 687 -> 687 | 0 |
| Duplication % | 2.89 -> 2.71 | -0.18 |
| Knip issues | 221 -> 218 | -3 |
| Dependency cycles | 2 -> 2 | 0 |
| Coverage lines % | 42 -> 81.06 | +39.06 |

Two judges went the wrong way, both unchanged since 0.187.0: cognitive complexity (+5) and the longest function (+1 line). The release tree's full suite ran beside a concurrent external lane at load average 10: two, then three different process-spawning tests hit their 10-second bounds, and the failing set moved between runs, while the same code passed the clean develop certification (7,597 passed). The SDK pilot runner remains experimental.

## [0.187.0] - 2026-09-24

### Changed
- Run second-opinion's Claude Opus route at `xhigh` effort whatever `--effort` the caller passes; `--effort` now drives only the GPT-6 Astra route.
- Pin the shipped `pilot` and `pilot-orchestrator` agent templates to `effort: medium` (was `high`): pilots arbitrate and implement, while critics keep a higher pinned effort. Re-adopt the agents set to pick it up; a project copy already edited to `medium` is now merely behind, not diverged.
- Extend the shipped ground-truth and durable-fix rules with directives for alternating comparison arms, run-specific gate logs with terminal completion markers, and resolving distributed-rule status from source at a named revision
- Return blocking SDK review/refutation findings and red VERIFY test names to the original TDD implementer through a runner-owned findings file; every fix re-entry requires fresh TDD, review, and refutation evidence, while byte-identical briefs preserve valid receipts. Fix lanes run focused tests, typecheck, and lint before one full VERIFY suite. Review has no fixed cap and escalates on recurrence or two blocking passes without a strict new minimum; clear passes remain recorded. Timeout/error finalization preserves unresolved findings and timed-out worktrees. What is running attributes legacy Harden time and cost to TDD.
- Disable `secret:env:NAME` in `wt-secret-guard`: Claude Code refuses a whole hooks module whose `$.env.get` takes a non-literal name, so the guard loaded nothing in any real session while it read arbitrary variables. A command carrying the form is now refused with that reason and a pointer to `secret:file` or a 1Password reference; the form returns only with a design that names its variables literally. The toolkit suite now runs `claude plugin validate --strict` on every shipped plugin where the binary is available
- Refactor the adopt installer into bounded parsing, settings, audit, managed-item, migration, and command seams while preserving its standalone CLI transcripts and file effects; settings verification now also proves the exact prerequisite values before publication
- SDK pilot review loops now require criterion/task anchors, block only anchored MEDIUM-or-higher findings, route LOW and unanchored findings, review only each later harden diff with prior findings, and stop after three rounds with an explicit question for the parent; critic extensions count as recurrence and empty critics must account for their attacks or retry once
- Require Claude Agent SDK 0.3.280 or newer so the `opus` alias resolves to Opus 5.5; SDK and OpenCode launches now declare role effort explicitly, with high for Opus roles and xhigh for GPT Sol implementation.
- Route hard pilots plus Claude SDK hard critics/refutations to Opus, and replace second-opinion's Fable fallback with a fresh-context Opus consult while retaining Astra as the decorrelated route.
- Split Secret Guard hooks by responsibility and add warn-only secret-file read measurement for original Bash input, Read, and NotebookRead with value-free per-session journals
- Refuse raw secret-bearing MCP, Bash, Write, Edit, and NotebookEdit inputs; repair denied transcript inputs in place by tool-use identifier; mask visible assistant streams; warn on SessionStart replay; and preserve journal records across module reloads

### Fixed
- Preserve an opted-in adopt symlink and its linked-to file when rendering or atomic publication of its managed replacement fails
- Parse red VERIFY failing-test names through the active language pack's Vitest, pytest, or Gradle/JUnit adapter; preserve parameterized pytest node IDs, reject unittest summaries, skip unreadable project directories, and refuse absent, ambiguous, or unknown adapter evidence with an escalation instruction
- Prevent SDK roles from replacing code the runner may execute: active plugin roots, generated role plugins, and selected guard scripts are derived from the prepared role and denied through both tool authorization and sandbox filesystem policy. SDK-role guard crashes now exit non-zero for adapter denial while ordinary host hooks retain their documented fail-open posture. LSP is no longer offered to SDK roles because `typescript-language-server` can select executable TypeScript from the workspace.
- Fail SDK role confinement closed: writer Bash now requires an available sandbox and cannot request per-command escape; guard adapter failures explicitly deny; role deny lists merge with caller policy; initialization rejects undeclared tools; and diagnostics/deletion context tools are removed while plugin-controlled fetch, index, and search services remain documented exceptions.
- Remove `ctx_execute`, `ctx_execute_file`, and `ctx_batch_execute` from every SDK role and explicitly disallow them at query composition, because code in any supported context-mode language can start a shell outside the role's declared path. Pilot and reader roles have no process-execution tool; writer/executor work uses guarded, sandboxed `Bash`. Initialization receipts now refuse any role that exposes one of the removed tools; the Bash-only pilot guard is no longer described as protecting a pilot role that cannot invoke it.
- Preserve generated content, adopted script snippets, home paths, and Windows separators literally when they contain JavaScript replacement tokens such as `$&`; lint now rejects dynamic `replace` and `replaceAll` replacement strings across plugin and published toolkit sources
- `wt-second-opinion` gives each Astra call private Codex broker state, captures its detached broker while the companion is alive, revalidates process identity before cleanup, and confirms or force-escalates termination on completion, error, supported signals, or process exit; unavailable host cleanup is reported.
- `wt-deep-search` (EXPERIMENTAL): a deep search started with no Exa key and no opencode on PATH is refused at once, naming both remedies and saying ordinary web search still works, instead of returning a handle that fails nine seconds later with a bare exit status; a missing Exa key is recorded as missing, a refused key as refused, and an opencode not-found failure names the program to install
- External lanes refuse to launch below a configurable available-memory floor, and signal-killed children now retain a numeric exit while naming earlyoom, kernel OOM, or an unknown signal cause instead of masquerading as timeout exit 124

### Added
- Add a journaled, warn-only PreToolUse Bash guard for unquoted scalar lists that zsh would pass as one word; same-command `shwordsplit`, non-zsh shells, arrays, explicit splits, and two measured singleton command-substitution shapes stay silent.
- Point every SDK agent prompt at the repository's root `CLAUDE.md` and `AGENTS.md` contributor guides when present, without enabling ambient setting sources or duplicating a shared symlink target

### Fixed
- Close Secret Guard bypasses around reference-wrapped vault values and alternate `op read` arguments; preserve reference value bytes across shell quoting contexts and UTF-8 transcript offsets; authenticate the target JSONL `tool_use` record before repair writes; retain every built-in and known secret across stream boundaries; and reuse the active journal rotation segment

### Known limits
- The SDK pilot runner, its lifecycle server and What is running remain EXPERIMENTAL.
- The environment passed to external-model children (opencode, codex) is not yet restricted by an allow-list in this release; that allow-list ships in a later release.
- Two structural classes found by cross-family review stay open and are tracked: host guards can import helpers a writer role can modify when the worktree is the plugin's own checkout, and the gate-evidence hook runs one git read that can execute a repository-configured fsmonitor. Both already existed in 0.186.0.
- Adopters: `secret:env:NAME` is now refused by `wt-secret-guard`; move to `secret:file:` or `op://`. Re-adopt the agent templates after updating (`install.mjs --set agents --install --dir <project>/.claude/agents`).

### Quality

Measured on the release tree against the 0.181.0 baseline (kept on purpose, not refreshed). Cognitive complexity rose by 5 and the longest function by 1 line (lifecycle-launch.mjs, lifecycle-state-machine.mjs), both under their ratchets; ESLint warnings held at 687, knip fell by 3, duplication fell; coverage rose to about 81 % of lines, measured on the full suite of the release tree (7,462 passed, 20 skipped).

| Judge | Total before -> after | Delta | Touched files before -> after | Resorbed files |
|---|---:|---:|---:|---|
| Cyclomatic complexity | 127 -> 125 | -2 | 127 -> 125 | plugin/bin/lib/lifecycle-launch.mjs, plugin/workflows/independent-analysis.js |
| Cognitive complexity | 261 -> 266 | +5 | 261 -> 266 | plugin/bin/lib/lifecycle-launch.mjs, plugin/bin/lib/lifecycle-state-machine.mjs, plugin/workflows/independent-analysis.js |
| Biggest file (lines) | 2729 -> 2729 | 0 | 2176 -> 2234 | - |
| Longest function (lines) | 708 -> 709 | +1 | 708 -> 709 | - |
| Max depth | 7 -> 7 | 0 | 6 -> 6 | - |
| Max params | 7 -> 7 | 0 | 7 -> 7 | - |
| ESLint warnings | 687 -> 687 | 0 | 41 -> 39 | plugin/bin/lib/lifecycle-state-machine.mjs, plugin/workflows/independent-analysis.js, plugin/skills/adopt/scripts/install.mjs, plugin/bin/lib/lifecycle-launch.mjs |
| Duplication % | 2.885613003631333 -> 2.7234369006520907 | -0.16 | 432 -> 466 | - |
| Knip issues | 221 -> 218 | -3 | 5 -> 5 | - |
| Dependency cycles | 2 -> 2 | 0 | - -> - | - |
| Coverage lines % | 42 -> 80.94 | +38.94 | 0 -> - | - |
| Coverage branches % | 40.12 -> 71.44 | +31.32 | 0 -> - | - |
| Coverage functions % | 44.48 -> 82.41 | +37.93 | 0 -> - | - |
| Coverage statements % | 40.62 -> 78.03 | +37.41 | 0 -> - | - |

## [0.186.0] - 2026-09-22

⚠ **The SDK pilot runner, its lifecycle server and What is running remain EXPERIMENTAL.** This release changes how the runner's plan loop behaves; a full FULL run was measured on it (370 min, no delivery: stopped by the runner's own 6 h limit in the fourth harden round) and the causes are carded, not fixed here.

### Changed
- SDK pilot plan loop: adaptive critic rounds (three fixed, then up to six while blocking findings keep narrowing), two independent round-1 critics run in parallel with the union of their findings, recurrence judged on blocking findings only, and the pilot revises only what a blocking finding asked (new section "Revise only blocking critic findings" in the shipped `wt-sdlc.md` rule).
- What is running: each critic stage shows "round N (max M)", the two round-1 critics appear as Critic A / Critic B under their stage, pilot details sit at the top, and the missing-work footer names its cause.
- The orphan watch reports an idle helper process, and `second-opinion` stops the Codex app-server it started.

### Quality

Measured on the release tree against the 0.181.0 baseline (kept on purpose, not refreshed). Cognitive complexity rose by 5 (lifecycle-launch.mjs, the two parallel critics), still under its ratchet; coverage rose by about 35 points of lines with the characterization tests added before tonight's refactors.

| Judge | Total before -> after | Delta | Touched files before -> after | Resorbed files |
|---|---:|---:|---:|---|
| Cyclomatic complexity | 127 -> 127 | 0 | 127 -> 127 | - |
| Cognitive complexity | 261 -> 266 | +5 | 261 -> 266 | plugin/bin/lib/lifecycle-launch.mjs |
| Biggest file (lines) | 2729 -> 2729 | 0 | 1747 -> 1894 | - |
| Longest function (lines) | 708 -> 708 | 0 | 708 -> 708 | - |
| Max depth | 7 -> 7 | 0 | 6 -> 6 | - |
| Max params | 7 -> 7 | 0 | 7 -> 7 | - |
| ESLint warnings | 687 -> 687 | 0 | 41 -> 39 | plugin/bin/lib/lifecycle-state-machine.mjs |
| Duplication % | 2.885613003631333 -> 2.7541460814661445 | -0.13 | 150 -> 150 | - |
| Knip issues | 221 -> 221 | 0 | 4 -> 5 | - |
| Dependency cycles | 2 -> 2 | 0 | - -> - | - |
| Coverage lines % | 42 -> 77.39 | +35.39 | - -> - | - |
| Coverage branches % | 40.12 -> 68.69 | +28.57 | 0 -> - | - |
| Coverage functions % | 44.48 -> 78.56 | +34.08 | 0 -> - | - |
| Coverage statements % | 40.62 -> 74.69 | +34.07 | - -> - | - |

### Added
- Add a host adapter derived from real three-OS captures (`plugin/bin/lib/host/`): question-named operations, per-OS implementations, and a fake that replays the captured bytes BELOW the parsers so the real parsers run. The pid-to-parent-pid family moves behind it with a grep-zero perimeter lock over 212 non-generated source files; a platform that cannot answer returns a named unknown instead of a plausible zero. The Windows process-table capture is preserved as an explicit unavailable rather than invented
- Add `wt-deep-search` (EXPERIMENTAL): a WebSearch substitution answering from the local Claude Code documentation mirror, context7, Brave or Exa, plus a detached deep-research rung that returns a handle and is collected later; zero dependencies, no key required, cross-platform verdict included
- Add dispatch-only Linux, Windows, and macOS host probes for process tables, process-group termination, and real path behavior, with provenance-rich byte-stable evidence artifacts
- Add launch-time reasoning variants for all pilot, orchestrator, and executor roles, with model caps, explicit overrides, unknown-variant refusal and auditable forced overrides

### Fixed
- Terminate timed-out deep-search process families before recording their terminal marker, and restore the combined 64 MiB output ceiling for second-opinion companions with a named overflow failure
- `wt-secret-guard` no longer rewrites source it reads: a declaration line, a diff-prefixed declaration and an assignment bounded by parameter or destructuring punctuation pass through unchanged, while a loose credential assignment in command output is still scrubbed. Reviewed false-positive candidates over 560 repository source files fell from 32 to 5 with the true-positive corpus unchanged; the cost is that output shaped like source can now pass through, and that is stated rather than hidden
- Price Claude Haiku 4.5 and all default routable models from source-backed fallback rows, and make unknown-price run totals name the unpriced models in archives and What is running
- Run host-timing quarantines visibly but non-blockingly under `pnpm test:blocking`, the release-certification and CI entry point, while `pnpm test` remains the full developer suite
- Treat empty and whitespace-only model plugin options as unset in runtime resolution, `wt-config`, and SessionStart configuration context
- Warn at SDK pilot launch when a routing-capable run has no board contract, and end a run partial immediately if `route_finding` is nevertheless attempted

## [0.185.0] - 2026-09-20

### Added
- Add default-off IP-address and email masking options to `wt-secret-guard` for prompts and tool results, and document that Claude Code bypasses user-tier plugins for first-message `prompt.context` blocks
- Queue SDK pilot launches in machine-wide FIFO order until both the configurable active-run cap and host load gate allow admission, with durable queue receipts in What is running and explicit cap-only fallbacks when load is unavailable
- Redesign the EXPERIMENTAL What is running pane around a compact card spine, owner-attributed errors, expandable billed token classes per model, and width-aware summaries
- Add a configurable 30-second running-work collector ceiling with adaptive single-flight polling and a bounded per-user failure journal
- Add source-backed per-model USD run costs to receipts, the cost index, and the live pane
- Resolve run prices by exact provider and model from OpenCode's fresh models.dev cache, with context tiers, read-only plugin-data overrides, dated fallback reasons, subscription and API-equivalent labels, and stale-source warnings
- Show effective plugin configuration, configurable phase models, and orphaned settings

### Fixed
- Capture lifecycle launcher output through private regular files so an immediately exiting launcher cannot lose its `pid=` receipt to platform-specific pipe flushing
- macOS: refresh process-table evidence when lane supervision switches PIDs, preventing a just-finished phase cached during launcher inspection from blocking the next phase
- Require SDK pilots to ground external claims before planning, persist fetched content or its digest with per-claim verdicts, and refuse discovery records that cite unfetched sources
- Name external lanes from their card file, or the first useful brief heading, instead of the shared standing preamble
- Keep the last good What is running snapshot visible through collector failures, show its age and a plain-language retry notice, and clear the notice after recovery
- Ignore coverage temporary directories during running-work scans and keep walk-budget uncertainty on the affected row instead of marking all discovery partial
- The wake floor now stays silent for a Linux background task only while a stable same-user process from the current session holds its task output open for writing. Completed outputs, readers, plugin monitors, foreign sessions, PID reuse, and inaccessible unrelated descriptors cannot suppress the floor.
- On macOS and Windows, unsupported Linux background-task inspection no longer degrades a conclusive wake-floor lane verdict to unknown; it is reported only when lane evidence is itself inconclusive.
- Windows: the What is running collector resolves its shipped model-price table as a native file path, preserving fallback USD prices when no machine-local price catalogue is available.

### Quality

Measured on the release tree against the 0.181.0 baseline (kept on purpose, not refreshed).

| Judge | Total before -> after | Delta | Touched files before -> after | Resorbed files |
|---|---:|---:|---:|---|
| Cyclomatic complexity | 127 -> 127 | 0 | 127 -> 127 | - |
| Cognitive complexity | 261 -> 273 | +12 | 261 -> 273 | - |
| Biggest file (lines) | 2729 -> 2729 | 0 | 974 -> 1024 | - |
| Longest function (lines) | 708 -> 704 | -4 | 708 -> 704 | plugin/bin/lib/lifecycle-state-machine.mjs |
| Max depth | 7 -> 7 | 0 | 6 -> 6 | - |
| Max params | 7 -> 7 | 0 | 7 -> 7 | - |
| ESLint warnings | 687 -> 686 | -1 | 41 -> 38 | plugin/bin/lib/lifecycle-state-machine.mjs |
| Duplication % | 2.885613003631333 -> 2.76828046399686 | -0.12 | - -> - | - |
| Knip issues | 221 -> 221 | 0 | 4 -> 5 | - |
| Dependency cycles | 2 -> 2 | 0 | - -> - | - |
| Coverage lines % | 42 -> 77.16 | +35.16 | - -> - | - |
| Coverage branches % | 40.12 -> 68.47 | +28.35 | - -> - | - |
| Coverage functions % | 44.48 -> 78.35 | +33.87 | - -> - | - |
| Coverage statements % | 40.62 -> 74.52 | +33.9 | - -> - | - |

## [0.184.0] - 2026-09-19

### Fixed
- The elapsed-time wake floor now stays silent while an identity-verified lane owned by the current session is running, launching, or awaiting a decision. Complete evidence with no owned live lane keeps the existing FLOOR line unchanged; unreadable, malformed, capped, or otherwise inconclusive lane evidence fires with an explicit fail-safe annotation. Session-armed background tasks remain outside this signal because the host exposes no attested running/completed distinction; an attested host signal is tracked as follow-up work.
- The pilot contract now requires E2E whenever real processes, files, or a host can exercise a change; absence of a UI alone is rejected unless the report names what was tried
- The EXPERIMENTAL SDK runner now atomically publishes assistant usage while a run is live, and What is running shows per-phase usage, a live run total, and elapsed time while delegated-lane usage is pending. Normal and abnormal runs append one durable cost-index record beside the external archives; final receipts reuse the live messages without double counting.
- Restart the artifact server when it stops while sessions remain registered
- Orphan scans now report only real OpenCode run invocations and ignore executables hosted in the OS temp directory
- Handle plain-text board mutations without orphaning routed cards
- Recognise staging lane directories and test fixtures during orphan scans while preserving warnings for genuinely unattributed OpenCode processes
- The actionability gate can now be refreshed with `wt-actionable-snapshot-refresh.mjs` (the stale message prints its absolute path, runnable as-is) without placing a six-figure Planka result in session context. The command reads strict 10-card pages directly from the local MCP endpoint, refuses changing/incomplete/duplicate pagination, and passes only a proved-complete set to the existing dependency parser and snapshot writer; stale messages now distinguish "not measured recently" from zero actionable cards and print that exact command with an absolute path.
- Windows: the lifecycle archive-containment check compares both paths in their canonical long form, so an archive destination inside the lane can no longer pass because one side was spelled with 8.3 short names; and an artifact-server monitor no longer drops its registration when a busy server answers its health probe late.
- The main guard's refusal now names the override file it actually reads. A marketplace install reads it from the plugin's data directory, while the message used to point at `~/.local/state/wt-main-guard/allow-once.json`, so writing the override where the refusal said had no effect.
- The What is running pane now redraws after its hooks module reloads. Each opened pane carries a registration tag in its host request id, so the replacement module can resume that already-open pane without shared plugin storage or a cross-session `ui.open` call.
- Windows: lane integration now recognises a worktree whose path is spelled with 8.3 short names (`C:\Users\RUNNER~1\…`), and the artifact server no longer narrows the Windows process start-time tolerance below the shared precision, which could declare a live monitor dead and drop its mount.
- The EXPERIMENTAL What is running pane now shows the live serialized test-suite holder from its lock record, including its shortened command, start time, and worktree; dead holders are marked stale and unreadable lock data is marked unknown.
- The delegated-arc watcher now recognizes a transcript's terminal assistant `end_turn` record as a clean finish, keeping completed agents silent while malformed, interrupted, frozen, and vanished agents still fail toward an alert.
- The lesson-harvest Stop hook no longer re-surfaces unchanged lessons when a reader appends a delimited `## Lesson harvest record` section to the report. The hook excludes only that section from its persisted content fingerprint, so lessons added after a harvest still fire.
- Adoption notices now assign stale-copy refresh and edited-copy arbitration to the session instead of asking the owner to decide. The hook remains read-only, supports a `notice-only` single-writer opt-out, and supplies exact directory-scoped install/check or three-way-diff commands; installer writes journal their adopted snapshot and version transition for later read-only comparison.
- Windows now runs the what-is-running collector without placing its large program on the command line, and lane integration compares canonical Git worktree paths with Windows case semantics.
- Adoption staleness notices now quote the exact directory they inspected in their `install.mjs --dir` remedy. A bare `--install` also reuses a sole discovered project or config-profile adoption and refuses to guess when several copies exist, preventing a stale user-level copy from being left behind while a duplicate project copy is created.
- The orchestrator CLI now refuses value-taking flags that are empty, truncated, or followed by another flag instead of silently accepting a missing value.

### Quality

Measured on the release tree against the 0.181.0 baseline (kept on purpose, not refreshed).

| Judge | Total before -> after | Delta | Touched files before -> after | Resorbed files |
|---|---:|---:|---:|---|
| Cyclomatic complexity | 127 -> 127 | 0 | 112 -> 127 | plugin/bin/wt-actionable-snapshot-producer-hook.mjs |
| Cognitive complexity | 261 -> 273 | +12 | 261 -> 273 | - |
| Biggest file (lines) | 2729 -> 2729 | 0 | 1747 -> 1894 | - |
| Longest function (lines) | 708 -> 702 | -6 | 708 -> 702 | plugin/bin/lib/lifecycle-state-machine.mjs |
| Max depth | 7 -> 7 | 0 | 6 -> 6 | - |
| Max params | 7 -> 7 | 0 | 7 -> 7 | - |
| ESLint warnings | 687 -> 687 | 0 | 41 -> 38 | plugin/bin/lib/lifecycle-state-machine.mjs |
| Duplication % | 2.885613003631333 -> 2.7986340994768226 | -0.09 | 150 -> 150 | - |
| Knip issues | 221 -> 221 | 0 | 8 -> 7 | plugin/bin/lib/artifact-server.mjs |
| Dependency cycles | 2 -> 2 | 0 | - -> - | - |
| Coverage lines % | 42 -> 77.16 | +35.16 | - -> 11.52 | - |
| Coverage branches % | 40.12 -> 68.47 | +28.35 | - -> 5.57 | - |
| Coverage functions % | 44.48 -> 78.35 | +33.87 | - -> 9.09 | - |
| Coverage statements % | 40.62 -> 74.52 | +33.9 | - -> 10.02 | - |

Read plainly: one judge went the wrong way — cognitive complexity +12 (261 -> 273), from the new wake-floor collector, the secret-guard in-place scrub and the live-cost attribution; no ratchet was loosened. The coverage jump reflects the spawned-process coverage counted since 0.183.0 against the older baseline, not a sudden test surge. The SDK pilot runner and What is running remain EXPERIMENTAL.

## [0.183.1] - 2026-09-18

### Fixed
- The 0.183.0 quality gate failed on every CI system: seven ESLint warnings above the 687 ratchet and one knip issue above 221, introduced by that release and named in its own notes. They are resorbed by behaviour-neutral rewrites (two nested template literals, four nested conditionals, one useless assignment, and one internal helper that no longer needs to be exported); no ratchet was raised and no rule was disabled.
- The test suite no longer reads the machine it runs on: the plugin command-line tools and hooks it launches get a sealed home, config, state, npm and plugin-data directory, and a census test fails when a new test lets a child process inherit them without a stated reason.
- The SDK lifecycle tests no longer fail intermittently under load. Their shared helpers now check every step and stop at the first refusal; their fake gates wait until the file timestamp is really newer than the lane receipt, which a clock that steps back had broken; and fake lanes that are expected to succeed get a realistic wait instead of one second.

### Quality
- Delta measured on the release tree (`pnpm quality:delta`). "Before" is the stored quality baseline, which is still the one recorded at 0.181.0 (it was not refreshed at 0.182.0 or 0.183.0, and is not refreshed now, so no regression gets recorded as the new normal):

| Judge | Total before -> after | Delta | Touched files before -> after | Resorbed files |
|---|---:|---:|---:|---|
| Cyclomatic complexity | 127 -> 127 | 0 | 72 -> 77 | - |
| Cognitive complexity | 261 -> 277 | +16 | - -> - | - |
| Biggest file (lines) | 2729 -> 2729 | 0 | - -> - | - |
| Longest function (lines) | 708 -> 694 | -14 | - -> - | - |
| Max depth | 7 -> 7 | 0 | - -> - | - |
| Max params | 7 -> 7 | 0 | 7 -> 7 | - |
| ESLint warnings | 687 -> 687 | 0 | 11 -> 11 | - |
| Duplication % | 2.89 -> 2.81 | -0.07 | - -> - | - |
| Knip issues | 221 -> 221 | 0 | - -> - | - |
| Dependency cycles | 2 -> 2 | 0 | - -> - | - |
| Coverage lines % | 42 -> 76.96 | +34.96 | - -> - | - |
| Coverage branches % | 40.12 -> 68.12 | +28 | - -> - | - |
| Coverage functions % | 44.48 -> 77.98 | +33.5 | - -> - | - |
| Coverage statements % | 40.62 -> 74.25 | +33.63 | - -> - | - |

- Read plainly: the two ratchets that failed 0.183.0 in CI are back at their ceilings (ESLint 687, knip 221) and `pnpm quality` exits 0 on this tree. Cognitive complexity +16 against the baseline is the debt carried since 0.183.0, unchanged by this patch. Coverage is the instrument repair of 0.183.0.
- Windows: 30 tests in 6 files were red on the 0.183.0 tag run; this patch does not address them.
- SDK Runner status unchanged: EXPERIMENTAL.


### Added
- The second-opinion CLI now accepts `--route auto|astra|fable`, allowing callers to force the existing quota-guarded Fable route or require consented Astra without silent fallback. A route outside those three is refused by the library as well as by the CLI, and a forced-Astra refusal says so when the consent setting could not be read.
- Lifecycle archive publication now verifies that a report's measured-cost block exactly matches its adjacent `cost.json`, refusing stale, unpaired, or unreadable receipts before the destination is published.
- The What is running pane now shows each running SDK lifecycle phase's measured input, output, cache-read, and cache-write tokens, names whether archived cost or live usage supplied them, and drops compact totals before stage words at narrow widths.
- Added `wt-lane.mjs integrate`, which commits a delivered lane from an explicit message file, merges it in a named same-repository worktree, verifies its `.lane/` archive before optional removal, and can authorize, push, dispatch, and inspect an explicitly requested CI branch.

### Fixed
- The second-opinion Fable route now refuses when the quota probe reports no Claude Fable weekly scope; an empty measurement used to read as headroom and the query ran unguarded.
- The What is running pane now sanitizes every string in its returned tree, falls back to an explanatory pane when rendering throws, records bounded persistent render diagnostics, and redraws through its existing refresh timer after a failed or repaired render.
- The What is running pane no longer turns into an empty grey frame after a while: one refresh tick without a render used to be read as "the pane was closed" and stopped it for good, although a tick can land between the end of a collection and the redraw it asked for. Three consecutive misses are now required, a pane the host still renders re-arms itself (never after its own Close control, never in a session that did not open it), and the collector timeout is now actually passed to the host call.
- The delegation-ladder rule no longer tells a session to release a finished sub-agent with a shutdown request: it now says to leave it idle, after two session terminations observed within seconds of that message.
- Destructive one-shot claims, lane integration evidence/removal and CI correlation, Windows suite-lock shims, contradictory run-cost families, and the pilot runner's spawned SDK fixture now fail closed under races and ambiguous inputs.
- The SDK pilot runner no longer aborts at startup when the SDK emits an account-level `rate_limit_event` before its initialization message (seen on a fresh account window); the ordering check still refuses any model message that precedes the receipt.
- The SDK lifecycle now allows three passes in all on both bounded loops (plan ↔ critic, and review/refutation ↔ harden) instead of four: the third refusal ends the run as an archived partial report for its reader to escalate.
- Pilot timeouts now force an SDK abort after a ten-minute phase-boundary grace; Stop-gate proposals reject invalid bounds and future snapshots; lifecycle costs preserve unknowns, rounds, and malformed archives; cost publication checks every generated block; and the merge-target warning handles Git options, quoted refs, option values, and heredocs.
- The What is running pane now labels a card id on rows rendered outside a session (`Card <id>` instead of a bare number), and a test locks that a skipped or not-started stage offers no button even when evidence is recorded for it.
- `wt-lane integrate --dry-run` now prints the resolved lane, target, subjects, archive/removal, and CI authorization plan; real merges use a distinct `merge: <lane subject>` by default (with an override), and refuse to change an integration tree used by the active machine-wide suite unless `--force` is passed.
- SDK pilot timeouts now default by route (90 minutes for LITE, 6 hours for FULL), warn without refusing shorter explicit bounds, and stop at the next lifecycle phase boundary with an archived timeout report and worktree-retention marker instead of injecting an ignorable prompt mid-phase.
- Main-guard one-shot allowances now key consumption to `tool_use_id`, so duplicate hook registrations agree on one Bash call while a later call is refused; SessionStart warns when an enabled marketplace copy overlaps the current plugin root, and the guard now states that API/`gh` deletions are outside its Bash-text coverage.
- Run-cost reconciliation now attributes each lane through its recorded executor/model family, reading Claude usage receipts or matching OpenCode session rows per lane, and reports family-specific unknowns instead of applying the run executor to every lane.
- The suite lock decides the Windows command shell per EXECUTABLE instead of per platform: a `.cmd`/`.bat` shim (including a bare name that PATHEXT resolves to one) still runs through the shell, every other command is spawned directly, so quoted arguments are no longer re-parsed by `cmd.exe`.

### Quality
- Delta since 0.182.0, measured on the release tree (`pnpm quality:delta`):

| Judge | Total before -> after | Delta | Touched files before -> after | Resorbed files |
|---|---:|---:|---:|---|
| Cyclomatic complexity | 127 -> 127 | 0 | 112 -> 127 | - |
| Cognitive complexity | 261 -> 277 | +16 | 261 -> 277 | - |
| Biggest file (lines) | 2729 -> 2729 | 0 | 1747 -> 1752 | - |
| Longest function (lines) | 708 -> 694 | -14 | 708 -> 694 | plugin/bin/lib/lifecycle-state-machine.mjs |
| Max depth | 7 -> 7 | 0 | 6 -> 6 | - |
| Max params | 7 -> 7 | 0 | 7 -> 7 | - |
| ESLint warnings | 687 -> 694 | +7 | 41 -> 41 | plugin/hooks/hooks.js |
| Duplication % | 2.89 -> 2.81 | -0.07 | 150 -> 150 | - |
| Knip issues | 221 -> 222 | +1 | 4 -> 5 | - |
| Dependency cycles | 2 -> 2 | 0 | - -> - | - |
| Coverage lines % | 42 -> 77 | +35 | - -> - | - |
| Coverage branches % | 40.12 -> 68.19 | +28.07 | - -> - | - |
| Coverage functions % | 44.48 -> 78.08 | +33.6 | - -> - | - |
| Coverage statements % | 40.62 -> 74.29 | +33.67 | - -> - | - |

- Read plainly: the coverage jump is an INSTRUMENT repair, not new tests alone — coverage now counts code exercised through
  spawned processes (lines 42 % -> 77 %), and the vitest thresholds were raised to the measured floor (76.3 / 67.5 / 77.5 /
  73.6). The longest function and duplication went down. THREE judges went the wrong way and no ratchet was loosened for
  them: cognitive complexity +16 (worst 277), ESLint warnings +7 (694, above the 687 ratchet that `pnpm quality:lint`
  enforces — it fails until those seven are resorbed), knip issues +1 (222 against 221). They are debt of this release,
  tracked, not accepted as the new normal.
- SDK Runner status unchanged: EXPERIMENTAL. No real LITE run has ever been made and every real FULL run so far ended
  partial at the plan gate; both lifecycle loops now allow three passes in all.

## [0.182.0] - 2026-09-17

### Added
- Added a recoverable machine-wide suite lock with bounded visible waits, status/release controls, and a lane-exported invocation for serializing outer Vitest runs.
- Bounded SDK pilot runs now atomically leave a worktree-bound `.lane/worktree-retention.json`, and the shipped worktree remover refuses invalid, foreign, open-card, or board-unavailable cleanup until the card reaches `Done` or `NotDoing` (or no longer exists).

### Tooling
- Added coverage as the fifth ratcheted quality judge, generated baseline and release-delta reports, release quality enforcement, and tracker-neutral debt-card output.

### Fixed
- The What is running pane now shows SDK lifecycle phases without legacy arbiter-cycle stages, names independent review/refutation from frozen lane models, uses neutral word-and-glyph stage states, and no longer reports an empty card branch as merged.
- Artifact-server Windows lifetime fixtures now distinguish clean monitor departure from forced process death instead of killing the detached server with `taskkill /T`; registration sweeps record test-only classifier diagnostics and reject PID reuse by spawn-recorded identity.
- Artifact-server registration sweeps now use conclusive Windows `ESRCH` evidence before the bounded process-table fallback, process-spawning fixtures await monitor pipe closure before removing temporary directories, and the retention HTTP fixture answers torn JSON bodies with 400 instead of throwing.
- dev-implement's cleanup agent now resolves the workflow-toolbox plugin root itself from its own shell (the same CLAUDE_PLUGIN_ROOT/WT_PLUGIN_ROOT/installed_plugins.json fallback the shipped agents use) before running the guarded worktree remover, instead of requiring a launcher-supplied pluginRoot on every path; merged worktrees are retained and reported by path and branch whenever the cleanup agent does not confirm the removal — a refused removal while the card is open (the ordinary case), a failed resolution, or an unanswered cleanup
- Artifact-server Windows fixtures now pin executable-backed Git and Tailscale seams, startup shutdown has a platform-honest test route, dead registrations use process-table evidence instead of retained-handle signalability, and the pilot continuation lock has a process-spawn-aware local timeout.
- Windows process-spawning fixtures now wait for spawn-recorded child identities before removing temporary directories, artifact-server state timeouts name their predicate and captured output, configured Tailscale failures report timing and process status, and the board-client protocol lock treats partial request JSON as incomplete input instead of an uncaught exception.
- The What is running pane now removes ANSI sequences and control characters at its `Text` boundary, cleans log-derived activity in the collector, and shows a reading state before the first collector result instead of reporting a failure.
- Artifact-server registrations now apply their `0600` mode check only on POSIX, while the Windows end-to-end fixture records each spawned server identity for health-independent teardown and includes monitor output in state-timeout diagnostics.
- Artifact-server end-to-end cleanup now identity-checks and terminates the detached Windows process tree before retrying temp-directory removal, and its Tailscale fixture invokes a real executable instead of assuming Windows can execute a `.cmd` file through `execFileSync`.
- The artifact server no longer refuses its state directory on Windows: the POSIX group/other write-bit check is enforced on POSIX platforms only, where Node's synthetic win32 mode had made every Windows start fail with `group- or world-writable`.
- Release-branch pushes now refuse missing, red, or stale gate evidence unless an exact-command main-guard allow-once entry records and authorizes the exception; version-1 records require a one-time refresh after upgrade.
- Artifact-server end-to-end fixtures now preserve native system paths, provide Node-backed Windows command shims, avoid Windows-illegal names, and label POSIX-only mode checks; configured Tailscale binaries no longer fall through to ambient discovery, and Windows process identity reads retry transient misses within their existing timeout bound.
- The artifact-server suite's state watcher canonicalises its temp path before `fs.watch`, so the Windows short-name spelling no longer trips libuv's fs-event assertion and aborts the vitest worker carrying the file.
- The What is running collector now bounds detailed worktree scans, reports partial discovery when capped, and distinguishes its 8-second timeout from exit failures with the exit code and first stderr line.
- Artifact-server tests now verify detached server process identity by PID, start time, argv, and executable before cleanup signals it, preventing Windows PID reuse from terminating the Vitest worker.
- Wake-channel directory watches now canonicalise path aliases before entering libuv, preventing Windows short-name spool paths from aborting the server, and the adopted consent matrix derives its case timeout from all real launcher combinations.
- The queue-not-empty Stop gate now exits silently for a zero-startable queue and for harness retries marked `stop_hook_active`, preventing an allowed stop from looping on block-shaped feedback.
- SDK role initialization receipts no longer require a skill declared `user-invocable: false` (the harness never lists one), and the pilot runner exits after a refused receipt instead of idling with the EXIT marker unwritten.
- SDK role LSP plugins now map .js, .mjs, and .cjs to JavaScript from the same table that drives worktree language detection, so plain .js worktrees are detected and navigable instead of silently unmapped while the receipt reports LSP available.
- Cross-OS process-spawning locks now pin the shipped wake-channel poll source, supply Windows process identity with spawn-recorded argv, await fixture-child exit before bounded teardown retries, and give measured long-running consent and lifecycle cases local timeout margins.
- Windows lane supervision now captures launcher and child identities with bounded `Get-Process` reads and spawn-recorded argv instead of CIM/WMI, rejects PID reuse by image and start time, and keeps the wake-channel polling backstop alive after initialization on Windows.
- Windows lane launcher PID reads now bypass the full CIM table, every PowerShell process read has a 10-second ceiling with unreadable evidence remaining unknown, and cross-OS timing locks follow their provider and polling contracts.
- Concurrent-test guard coverage injects deterministic process listings while retaining a real-machine count-reporting case; wake and artifact-server delivery bounds now follow their configured polling and readiness intervals, and lane capture fixtures derive their retry windows from the capture cadence.
- Windows lane launch identity capture now uses a timeout-bounded single-PID query, records the observed command-shim identity or a named capture timeout, and macOS lifecycle coverage waits for the literal terminal receipt while locking stage ordering.
- macOS process identity refreshes cached snapshots once for a missing PID without restoring polling fork storms, and artifact-server teardown retries bounded concurrent state writes.
- Windows OpenCode envelopes preserve command-shim stdout without detached spawning, terminate timed-out process trees through `taskkill /T`, persist timestamped launcher stages for timeout diagnosis, and cap the 4-vCPU CI runner at two Vitest workers.
- macOS process identity and queue enumeration now reuse 100 ms process-wide snapshots, Vitest leaves one runner core free, and the cross-OS probe preserves separate bounded shard logs instead of saturating the runner.
- Windows OpenCode runner locks now exercise synchronous, detached-pipe, and file-descriptor command-shim launches with output and exit-code diagnostics; envelope fixtures trace whether task children started, and adopted-launcher checks allow for slower Windows identity capture.
- Windows OpenCode test fixtures now mirror npm command shims' direct `%*` forwarding, and adopted-launcher subprocess checks close stdin and report bounded timeout diagnostics.
- Cross-OS CI now bounds every matrix step and always uploads the Vitest log plus a final process table; Windows OpenCode `.cmd` launches preserve product-built flags and paths through `cmd.exe`'s two parsing passes.
- Cross-OS CI now preserves a streaming test log before the job deadline and prints the runner process table; macOS lane identity polls no longer repeat slow `lsof` cwd reads, child cleanup is bounded by observed exit, and Windows `.cmd` OpenCode fixtures retain their arguments without deprecated shell joining.
- macOS lane capture now waits through transient shell identities, canonicalises equivalent cwd spellings, and reports recorded-versus-live identity fields on timeout; adopted launcher and Windows envelope fixtures now lock their installed provider and native command-shim assumptions.
- SDK roles resolve the INSTALLED context-mode plugin (the harness's `installed_plugins.json` entry, then the highest cached version) instead of a pinned version directory, so the first session after a context-mode update no longer fails closed on an absent path.
- macOS supervision now reads untruncated command identities with wide `ps`; Windows supervision reuses one full `Win32_Process` snapshot for 500 ms per worker/child classification, and cross-OS fixtures pin their actual process, path, executable, and signal assumptions.
- macOS lane launches now retry the native process provider before recording identity, report source-specific unavailable capture instead of a synthetic identity, and enumerate queued lane processes with one quote-aware `ps` query; remaining cross-OS fixtures now pin or name their actual host assumptions.
- Windows lane supervision now preserves drive-qualified lifecycle fixture paths, enumerates lane processes with one PowerShell CIM query in the queue gate, installs adopted launchers against native `.cmd`/PATH fixtures, and reliably terminates waiter fixture children before bounded cleanup retries.
- macOS lane lifecycle fixtures now classify live processes through the Darwin provider instead of forcing Linux `/proc`; process evidence pins the C locale, and cross-OS fixtures no longer assume an unconfigured loopback alias, a non-canonical temp spelling, or a short executable path.
- Windows CI fixtures now preserve native PATH/config semantics, use file URLs for dynamic SDK imports, compare canonical path identities, and skip only tests whose evidence is inherently POSIX-only.
- Lane supervision now reads process identity from `ps`/`lsof` on macOS and `Win32_Process` through PowerShell on Windows, while reporting source-specific unknown evidence and refusing unsupported external Windows tree termination legibly.
- Remaining Windows-only test and runtime paths now use file URLs for ESM entry points, canonical path identities and display separators, Node-backed command fixtures, pinned home/config directories, and explicit skips for POSIX-only signal, mode, and permission semantics.
- Windows OpenCode launches now resolve npm `.cmd`/`.bat` shims and invoke them through the command shell across lane, observer, fence, and envelope paths.
- macOS test fixtures now use canonical temporary roots, Tailscale detection accepts a pinned binary for hermetic probes, and `/proc`-dependent coverage skips explicitly outside Linux.
- Cross-platform lifecycle tests now compare canonical directory identities at archive boundaries, inject their process-liveness evidence, and derive assertion paths from the host rather than POSIX literals.
- Lane launcher and observer tests now provide their OpenCode fake through Node-backed POSIX and Windows command shims instead of assuming a `.sh` file on `PATH` is executable.
- Lane supervision routes every process read (`/proc` existence and state) through the injected seam, `wt-lane-wait` canonicalises its `--dir`, and the lifecycle, executor, adoption and waiter fixtures canonicalise their temporary roots, so a symlinked `TMPDIR` (macOS) and a fake pid that exists on the host no longer split a path or an identity.
- Windows subprocess fixtures import ESM sources through `file:` URLs and OpenCode envelope assertions normalise path separators.

### Changed
- Process-spawning test files now share one low-parallelism Vitest project, with AST-based enumeration and a drift check that requires every newly detected file to join the policy.
- The What is running pane now reads SDK stages from `.lane/lifecycle.json`, labels log-derived fallback stages, uses the lifecycle state machine's exported phase vocabulary throughout, and states explicitly that phases are unavailable for plain OpenCode/Codex lanes.
- Claude SDK roles now expose optional TypeScript/JavaScript LSP navigation through their generated
  role plugin when `typescript-language-server` resolves, and record a visible non-fatal absent state
  in logs, lifecycle evidence, and closing-report instructions otherwise.

## [0.181.0] - 2026-09-16

### Tooling
- Added a ratcheted local quality gate for complexity, source size, duplication, dead code, and dependency layering across the toolkit and plugin sources.

### Changed
- Claude SDK pilot, judge, and executor sessions now derive guards, tools, and copied skills from one
  role table: writers receive the selected shipped command guards and context tools, readers receive
  bounded reads plus context search without write/execute tools, and missing profile dependencies
  fail closed instead of starting an unguarded session.
- `@anthropic-ai/claude-agent-sdk` moved from 0.3.260 to 0.3.273 (no code adaptation needed; the upgrade
  canary passed its 66 checks on the new runtime). Notable upstream changes for the SDK runner's design:
  `omitClaudeMd` on an `AgentDefinition` (0.3.271), `pluginDelivery: 'initialize'` (0.3.261), a `Stop` /
  `SubagentStop` / `SessionStart` hook callback that times out now counts as no decision instead of a hook
  failure (0.3.273), and plan-mode writes route through `canUseTool` even under
  `allowDangerouslySkipPermissions` (0.3.269).

### Fixed
- Windows runner: citation candidate/marker reports and the cross-repo typecheck gate print repository-relative
  paths with `/` whatever the host separator (filesystem I/O untouched); the label-intent lens test spawns
  `pnpm.cmd` on Windows.
- The four SDK role test suites are hermetic on a clean machine: `WT_CONTEXT_MODE_ROOT` is honoured only when set
  (the fail-closed check on the resolved root is unchanged) and the tests install a minimal context-mode fixture.

### Quality
- First measured baseline (the ratchets `pnpm quality` enforces from this release on; the next release reports the
  delta): worst cyclomatic complexity 127 (`plugin/bin/lib/lifecycle-launch.mjs` `run`), worst cognitive complexity
  282 (`plugin/bin/lib/pilot-runner-core.mjs` `runPilot`), biggest file 2,729 lines (`plugin/bin/wt-observe.mjs`),
  longest function 709 lines (`plugin/bin/lib/lifecycle-state-machine.mjs`), max depth 7, max params 7, 687 ESLint
  warnings (528 SonarJS), duplication 2.90 % (tests included), 221 knip issues (124 unused exports), 2 frozen
  dependency cycles. SDK Runner status unchanged: EXPERIMENTAL.

## [0.180.0] - 2026-09-16

### Fixed
- The lane-orphan watcher now detects an orphan of its OWN kind — a `wt-lane-orphan-watch` process whose
  working directory was deleted and whose parent is init — and terminates it by exact PID after re-reading
  its identity; a live sibling, an unreadable identity or a non-init parent is reported, never signalled;
  off Linux the detector says `unavailable: /proc required` instead of reporting zero orphans.

### Changed
- The SDK pilot runner documentation now states its EXPERIMENTAL status and the three proofs still
  missing (a complete real FULL cycle, a no-GPT real run, a green cross-OS matrix), so a green
  exit is read as evidence about one run rather than approval of the runner.

## [0.179.0] - 2026-09-16

### Fixed
- SDK pilot exit 0 now means delivered: every card criterion is proven and E2E records a real
  procedure and output. Non-proven outcomes and unrun E2E checks are archived as partial, exit 2,
  and remain partial rather than accepted in orchestrator wave reports.
- SDK lifecycle work can no longer be silently deferred. The runner-owned `route_finding` tool creates
  a labelled, dependent, provenance-bearing card from `--board-contract`, records it in lifecycle
  receipts, enforces named-card report grammar, handles one-round scope contests, and mechanically
  surfaces routed cards in pilot and orchestrator reports.
- Claude executor Bash permissions now reject explicit parent-directory operands such as `cd ..` and
  interpreter `resolve('..', ...)` calls as defense in depth. A real-SDK regression fixture locks the
  SDK sandbox as the filesystem confinement boundary for paths computed beyond lexical inspection.
- The What is running pane now keeps open state inside each session instead of the plugin-wide
  store, and a slow snapshot refresh can no longer make the pane disappear after a toggle click.
- The What is running process section no longer reports `partial (unreadable process records)` when a
  process merely exited between the `/proc` listing and its record reads: a pid directory found absent
  after a null read is counted in `processVanished` and discovery stays complete (every listed pid absent
  still reports `unreadable`: that is the source going away, not a race); a record that still exists and cannot be
  read is still a read failure.
- SDK pilot runs now record a lifecycle partial, publish the standard external archive, and finalize
  summary, usage, transcript, and cost receipts after runner timeouts, repeated no-progress turns,
  or initialized SDK stream failures. Interrupted lifecycle relaunches refuse with one complete reset
  command, and timed-out lanes can be abandoned or extended through the runner-hosted lifecycle tool.
- Orchestrator waves now freeze each card worktree's base as a full commit SHA. Archived diffs,
  fidelity manifests, and wave reports keep using that SHA if the configured base branch advances.
- Lifecycle reports are now archived under the project root instead of inside the card worktree,
  so removing the completed worktree does not destroy its audit archive. `wt-pilot-runner` takes
  `--archive-root <project root>` and defaults to the checkout that owns the worktree; an archive
  root that resolves inside the worktree is refused at construction, before any phase runs.

## [0.178.0] - 2026-09-15

### Changed
- Upgraded the toolkit test runner from Vitest 3 to Vitest 4.1.11.

### Added
- Added per-file rich HTML artifacts via a visible top-of-file marker. Rich pages may run inline
  scripts in an opaque-origin sandbox, while connections and external images remain blocked.
- Added a conditional one-line SessionStart notice that teaches fresh sessions to turn absolute
  report paths into artifact-server links, but reports unknown without link instructions when the
  server cannot be verified.
- Added a warn-only, journalled PreToolUse Bash guard for test starts made while other test-runner
  processes are alive. It excludes its own process ancestry and reports process-enumeration failure
  as unknown rather than silently treating it as a zero count.

### Fixed
- Artifact-server discovery now parses the URL token in real Tailscale Serve status headers that
  carry trailing annotations, while retaining strict endpoint and proxy-mapping validation.
- Artifact-server root indexes now emit relative links so navigation remains under a proxy path
  mount, and Host refusals identify the presented Host without exposing the allow-list.
- Artifact-server HTTPS links now preserve the exact Tailscale Serve hostname, port, and mount path,
  and fall back to the direct tailnet address when the table is ambiguous or maps another service.
- Artifact-server Tailscale detection now resolves the Windows executable through PowerShell and
  `wslpath` on WSL without assuming an install directory, and records whether lookup failed or a
  successful lookup found no tailnet address.
- Guard journal records now classify firings as real, test-origin, or unknown at the shared write
  seam. Recurrence and scan reports show test firings as an explicitly excluded population and keep
  undecidable and pre-change records labelled unknown instead of inflating real recurrence counts.

## [0.177.0] - 2026-09-15

### Added
- Added the on-demand `/wir` What is running pane as a shipped function-hook module. Its generic
  collector carries explicit available, partial, or unknown verdicts, and workflow-toolbox lane,
  executable, service, and branch conventions attach through one registered layout descriptor.

### Fixed
- Process discovery now renders a legible unavailable verdict on unsupported platforms instead of a
  confident empty list. Failed clock-tick, directory, process-record, executable-lookup, and Git
  probes no longer become guessed ages, empty scans, dead processes, or unmerged branches.

### Changed
- `wt-run-gate` now names the tree it certified on the same line as the exit code —
  `tree=<branch>@<short-sha>[ dirty] dir=<absolute path>` — because an exit code answers for the
  COMMAND and never for the SUBJECT: a gate can be genuinely green about a tree nobody intended to
  certify. It degrades legibly rather than omitting the field, since an absent field reads as "the
  same as expected": a directory outside a repository prints `tree=not-a-repo`, and a git that
  cannot be launched prints `tree=unknown`. A tree carrying uncommitted tracked changes is marked
  `dirty`, because a record keyed by a tree signature is not reproducible from the commit alone.
  The two paths that never reach that line — a gate killed by a signal, and one that fails to
  launch — carry the same identity in their own message.

## [0.176.0] - 2026-09-15

### Fixed
- Artifact-server Markdown pages now render GitHub-flavoured pipe tables, including inline markup and
  escaped or code-span pipes, inside a phone-friendly horizontal scroll container.
- SDK lifecycle plan transitions now warn when a sentence claims an existing test, lock, guard, or
  behavior provides coverage without a repo-relative `path:line` citation, or when that citation's
  file or line does not exist. Future-work promises pass untouched. The heuristic remains warn-only
  until 100 independently sourced candidate warnings are audited with zero false positives, and it
  states that citation meaning is not mechanically verified.
- The `delegation-chain` skill no longer calls a `Monitor` persistent. Every watch now carries a
  deadline — at most 30 minutes, 10 in a single-prompt `-p` run — and the harness notifies the
  session to re-arm at expiry, so the skill states the expiry, what an event-less expiry means, and
  that work needing a longer watch belongs in a manifest-declared monitor or a durable record.
- Bounded the OpenCode skill-fence capability cache to its 64 newest results, pruned inside the same
  locked operation that publishes a cache miss. The lock cannot be stolen: it has no staleness
  displacement, so no process can take it from a holder and none can remove a lock it does not own at
  the moment of removal. A crashed holder therefore leaves a lock nobody steals and waiters time out,
  which is a deliberate availability trade rather than two writers in the critical section. Pruning
  refuses any cache directory not carrying the store marker this module writes, and no removal is
  recursive. Older binary/version results are discarded and may require one capability re-probe if
  that exact OpenCode installation is used again.

## [0.175.0] - 2026-09-15

### Added
- Added lifecycle-phase and model cost receipts for SDK pilot runs, archived report summaries, and
  the complete-only `wt-run-cost.mjs` LITE/FULL/HARD aggregator. Cost receipts use streamed assistant
  usage, provider-correct fresh-token formulas, archive-derived wall time, per-log legacy matching,
  family-split aggregate rows, explicit unknown counts, and run-identity deduplication.
- Added repeatable absolute local-plugin options to SDK pilots and orchestrators, with pilot and judge
  initialization receipts required to confirm every configured plugin loaded.
- Added the `sdk-pilot` skill to expose detached evaluation of the not-yet-supported SDK pilot runner.
- Added a versioned SDK-role rules manifest with strict source/heading validation, additive project
  manifests, and exact standing, phase-entry, and lane-brief delivery.
- Added required E2E evidence to pilot reports and required independent-review summaries on FULL runs.
- Added an always-on lane/orphan watcher, owner-mediated timeout decisions, exact-identity orphan
  cleanup, and an append-only lane-supervisor journal. Live work is never killed merely for age or
  silence; no-answer extensions are bounded before the recorded default becomes `abandon`.

### Changed
- SDK lifecycle plans and pilot reports now quote every folded card Definition-of-done criterion under
  `## Acceptance`, with named plan proofs and explicit report outcomes enforced at their edges.
- TDD and harden briefs now include the frontmatter-stripped changelog skill as server-written
  authoritative instructions and fail closed when its source is unavailable.
- Split the verify-by-ground-truth rule's oversized top section into addressable gestures and mapped
  gate, delegate-proof, and causal-attribution guidance to the relevant SDK pilot lifecycle roles.
- SDK pilot critics now receive the server-recorded discovery intake alongside the plan, and SDK
  pilots and orchestrators receive the resolved read-only project knowledge-base index path or an
  explicit absence.
- Claude SDK critic, review, and refutation lanes may Read the resolved knowledge-base index and its
  contained Markdown fiches; OpenCode lanes state when that external index is unavailable.

### Fixed
- Load-sensitive integration tests now synchronize on protocol replies, filesystem state, owned
  process identities, watcher sweep receipts, and child exit/stream closure instead of ambient
  process deltas or short sleeps. The load harness verifies every CPU burner by PID and argv before
  stopping it, and signing fixtures use private keys they create and own. Production test controls
  now announce every active name, quota barriers are bounded, malformed saturation controls retain
  real counting, and receipt/cleanup failures cannot mask watcher or suite outcomes.
- `wt-lane.mjs` now prints and journals the source brief path, age, first Markdown heading,
  and SHA-256 before detaching; refuses briefs older than 10 minutes unless the caller adds
  `--acknowledge-stale-brief`; and gives the worker a hash-verified private snapshot so the
  bytes it obeys cannot differ from the bytes the launcher announced. The age bound is
  configurable with `--max-brief-age`.
- Artifact-server monitors now retry pending startup discovery through the filesystem claim path,
  bounded by attempts, one minute of their own retry work, and a five-minute overall cap, and
  journalled through deferral, failure, attachment, or give-up.
- Run-cost receipts now reconcile output tokens present only in the authoritative Claude SDK terminal
  result into a named `reconciled` field and phase, compare the primary model's SDK usage with that
  result total, and retain otherwise-unattributed sub-model usage by model without claiming an
  independent whole-run output instrument.
- Lane supervision now defaults to warn-only `would-clean` evidence, derives orphanhood only from a
  terminal supervision record plus a gone launcher, bounds default extensions, and stores immutable
  per-run records behind an atomic pointer. Timeout decisions are limited to `extend` and `abandon`;
  relaunching from retained worktree state is an owner-driven abandon followed by a normal fresh
  launch. The lifecycle polls a live `running` worker through its recorded timeout-transition bound
  instead of killing it after a fixed grace. The watcher owner-filters attributable output, emits
  notices independently of guarded audit writes, reports journal failures and unjournaled kills,
  rotates its journal, and retries failures. Promote cleanup to `enforce`
  only after at least 100 audited `would-clean`
  firings show zero live victims. Codex brokers remain observed only because idleness detection is not
  implemented. Existing adopted launchers must be re-adopted after this change.
- Concurrent artifact-server session monitors now coordinate startup through a recoverable filesystem
  claim, preventing duplicate `serve` spawns while allowing a later monitor to replace a dead holder.
- The open-work Stop gate now detects project-scoped detached pilot/lane runners and fresh
  non-terminal launcher-owned lane logs; discovers suite worktrees from a non-Git umbrella;
  bounds process and log reads; reports live harness tasks without counting them because the Stop
  payload cannot distinguish Monitors from background jobs; and re-emits an unchanged idle verdict
  after its 45-minute cooldown.
- The SDK pilot plan check now reads a `### ` heading as a task when no list line sits under it, so a
  plan written with task headings is no longer refused, and a heading task missing its DoD is no longer
  accepted through an unrelated bullet; the refusal names both accepted task shapes.

## [0.174.0] - 2026-09-14

> **Not supported in this release:** the SDK pilot runner (`wt-pilot-runner`), the SDK orchestrator
> (`wt-run-orchestrator`), the Claude SDK executor and the SDK lifecycle server are present in the tree
> but not yet supported: no skill exposes them, a full end-to-end run is not yet proven, and their
> interface may change.
>
> **Default change:** without settings, the harness pilot now runs on Opus (Fable for hard cards) and the
> harness orchestrator on Opus (previously Sonnet for both).

### Changed
- The prompt-cache keepalive monitor is now on by default; set `WT_CACHE_KEEPALIVE_ENABLED=false` to disable
  it. It still acts only on a session idle past its provider threshold.
- SDK pilots now freeze executor family and per-role models with their route: consented runs use GPT
  lanes, while profiles without lane consent use a worktree-confined Claude SDK executor launched with
  its phase as `--role` (critic, review and refutation are read-only). Critic, code, review, and
  refutation models have route- and hard-aware defaults and independent profile overrides
  (`WT_EXECUTOR_CRITIC_MODEL`, `WT_EXECUTOR_CODE_MODEL`, `WT_EXECUTOR_REVIEW_MODEL`,
  `WT_EXECUTOR_REFUTATION_MODEL`). Harness pilot and orchestrator defaults are now Opus, with Fable
  for hard cards (`WT_PILOT_MODEL`, `WT_PILOT_HARD_MODEL`, `WT_ORCHESTRATOR_MODEL`); the SDK runner uses
  its own keys (`WT_SDK_PILOT_MODEL`, `WT_SDK_PILOT_HARD_MODEL`, `WT_SDK_ORCHESTRATOR_MODEL`), all Opus
  by default.
- SDK pilots and the SDK orchestrator read their Planka MCP endpoint from the `planka_mcp_url` plugin
  option (environment fallback `WT_PLANKA_MCP_URL`, empty by default: no board tools) instead of a
  hard-coded port.
- Lane model/skill allow-lists and user-facing artifact-server settings are now Claude Code plugin
  options, resolved consistently before their existing environment fallbacks. String lists use
  comma/newline syntax in plugin settings; test-only artifact-server knobs remain env-only.

### Added
- Added the `wt-secret-guard` Function Hooks plugin to the marketplace: it scrubs secrets from prompts and
  tool results and rewrites 1Password references. Requires `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1` and the
  1Password CLI.
- Added `/second-opinion`, a one-call read-only advisor that automatically uses GPT-6 Astra when
  GPT-lane consent and the Codex companion are present, otherwise Claude Fable through the Agent SDK.
  Fable calls fail closed at a configurable weekly scoped-quota ceiling, and detached output records
  route provenance plus a final exit marker.
- External OpenCode lanes now allow only `openai/gpt-5.6-luna`, `openai/gpt-5.6-terra`,
  `openai/gpt-5.6-sol`, and `openai/gpt-6-astra` by default. Set the comma- or
  whitespace-separated `WT_LANE_MODELS` allow-list to replace that default; model matching is exact.
- External OpenCode lanes can declare a comma- or whitespace-separated `WT_LANE_SKILLS` allow-list.
  Approved Claude skills are copied into lane-local OpenCode configuration while the Claude-skill fence
  remains forced; `save-memory`, `planka-tracking`, and `what-next` remain unconditionally refused as
  single-writer memory/board skills, including case and `_`/`-` name variants. Every toolbox OpenCode run
  now performs an uncached, bounded `opencode debug skill` check at launch with the run's exact environment,
  directory, and config, and fails closed if effective discovery reports a refused name or the probe fails.
  This is a checked-at-launch filesystem snapshot, not a defense against an actor racing local writes. Materialisation is rebuilt from scratch,
  rejects destination and source symlinks, requires the root frontmatter name to match its directory, and
  rejects nested `SKILL.md` files. Inherited `OPENCODE_CONFIG` is dropped rather than passed through.
- Added a default-on, dependency-free artifact server with per-user port discovery, bind-race
  single-instance startup, owner-only filesystem session registration and automatic last-session shutdown,
  identity-checked status/stop/restart controls, multi-root project-local defaults, URL helpers,
  escaped Markdown/text rendering, sandbox CSP, pinned realpath confinement, Host validation, and a
  non-shrinkable-by-default sensitive-file deny list. When Tailscale is detected it also binds the
  tailnet interface and reports direct or manually configured Tailscale Serve URLs.
- Added an off-by-default prompt-cache keepalive monitor (`WT_CACHE_KEEPALIVE_ENABLED`) that tail-reads the current session transcript,
  applies provider-specific idle thresholds, caps consecutive refreshes, and journals wake outcomes.
- Added the Kotlin JVM language pack with Kotlin/Gradle/Maven triggers, JUnit 5 and `kotlin.test`
  rules, SDK-only review agents, probe fixtures, and a documented fallback from the expired
  JetBrains Kotlin LSP release to `fwcd/kotlin-language-server`.
- Added the Svelte language pack with Svelte/Vite/Vitest selection, SDK-only review agents,
  `svelteserver` diagnostics, archived two-arm probes, and navigation-parity fixtures.
- Added the Groovy language pack with sole `.groovy`/`.gradle`, Gradle, and Spock trigger ownership,
  focused rules, SDK-only review agents, and archived headless probe fixtures. The attempted
  GroovyLanguageServer build did not start in the harness, so no Groovy LSP declaration ships.
- Added the Vue language pack with `.vue`, Vite, Vitest, and Vue TypeScript triggers, local family
  guidance, SDK-only agents, and archived Volar diagnostics/navigation fixtures. Volar 3.3.11 is
  installed under `~/.local`, but its available-binary headless probe initialized without delivering
  the planted diagnostic, so the pack intentionally ships without an `.lsp.json` declaration.
- The observer-pairing guard now archives checker-reported conflicting `meta.json` pairs under the state directory by default, with `WT_OBSERVER_PAIRING_CAPTURE_DIR` available to redirect evidence.
- SDK pilot runner summaries now record the requested model and resolver provenance alongside the
  model reported by the SDK initialization receipt and first assistant turn, explicitly flagging
  agreement, disagreement, or absent SDK evidence.
- `wt:card-cost -- --hops` now reports transcript-derived delegation depth, fan-out width, envelope estimates, async notification/read-back delivery, and message re-ingestion cost.
- Language-pack probes now measure archived native-LSP navigation capabilities through an explicit `--capability` axis and render a cross-language parity table.
- The PR review workflow now adds a `lock-enumeration` lens for changed test files, identifying assertions that enumerate open shared families instead of stating invariants.
- `wt-observe launch` now resolves locally available `definitionFile` observer requirements through the capability registry, while preserving server-side pass-through for unavailable files and refusing root-escaping paths.
- Pipeline nesting limits now use a per-branch remaining-depth budget, so a nested spec can start a fresh downward-only budget with its own `maxPipelineDepth` override without loosening an exhausted ancestor.
- Split the SDK pilot lifecycle server into focused state-machine/tool, launch/attestation, report-edge, and brief-composition modules without changing its MCP export surface or behavior.
- `wt-arc-watch` now surfaces qualified named-teammate idle records from the session spawn registry once, while suppressing records already closed by a later stop.
- Rule-edit horizon notices now cover shipped agent templates, explaining their bare-name adoption and re-adoption horizon.
- Language packs: `plugin/.lsp.json` is now GENERATED from `plugin/packs/*/.lsp.json` by `pnpm packs:lsp` (TypeScript first, then packs alphabetically; duplicate keys and incomplete declarations refused) and locked by a byte-identity test; two new packs, Python (`pyright-langserver`) and Java (Eclipse JDT LS, `jdtls`, JDK 21+ required; Groovy is guidance only, no declaration); one archived two-arm headless diagnostics probe per pack (`node toolkit/scripts/lsp-pack-probe.mjs <pack>`, verdict read from Claude Code's own debug log); the add-a-language recipe `docs/public/language-packs.md` and the pack README template `plugin/packs/README-TEMPLATE.md` with a sections gate.
- Measured wildcard-first Glob and Grep matches through in-worktree symlinks as confined to the worktree by the real SDK.
- Added the headless SDK orchestrator runner: deterministic multi-card pilot waves are judged by one
  read-only, wave-confined SDK session, while code owns receipts, reports, board comments, and all
  merge/publish escalations to main. Card IDs and real paths now fail closed, configured remotes and
  merge ref updates are fenced inside wave worktrees, symlinks prevent judge launch, MCP initialization
  completes its notification handshake, partial board mutations are reconciled in fatal reports, and
  receipts are copied beside the report.
### Fixed
- Artifact-server session monitors now deregister when their parent exits, and servers exit after three
  registration polls when their state directory disappears or `server.json` no longer names their PID,
  preventing orphan processes after an abruptly killed test run.
- `wt-pilot-runner.mjs` now records the launching `CLAUDE_CODE_SESSION_ID` in `.lane/env.log`, overwriting it on each launch like `wt-lane.mjs` and using an empty value when no session id is present.
- SDK pilot and orchestrator entrypoints now resolve one shared Agent SDK install after lane-consent
  checks, searching the development toolkit, target project, `CLAUDE_PLUGIN_DATA`, and global npm root
  in order. Installed-plugin refusals now print a one-line, copy-pastable install command instead of
  naming a missing toolkit directory.
- Adopt now refuses `wt-lane` script checks and installs when its resolved runtime plugin root is missing a module loaded by the transformed launcher.
- Every toolbox-owned OpenCode launch (`wt-lane`, verifier, envelope, intercepted verifier, and observer)
  now shares a forced `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=true` child environment, excluding Claude
  Code's single-writer skills while leaving OpenCode and `.agents` skills available. A model-free,
  isolated synthetic-skill probe fails closed when OpenCode stops honoring the fence and caches each
  successful verdict by resolved binary path and version in plugin state; adopted launchers load the
  same helper from their installed plugin.
- `wt-lane.mjs` now records the launching `CLAUDE_CODE_SESSION_ID` in `.lane/env.log`, using an empty value when no session id is present.
- SDK pilot routing now recognizes populated DoD headings; critic rounds retain trusted prior findings,
  ignore fenced fake DoDs, distinguish strictly parsed blocking from non-blocking findings, retain
  deduplicated optional findings from every round, bound report input, require successful receipts for
  advancement, disclose the enforced plan grammar, and report the actual critic-round count when the
  bound is exhausted.
- The actionability Stop gate now blocks only under a live autonomy mandate (or a legibly unreadable
  mandate), limits stale snapshots to one refresh request per snapshot, and journals every block with
  its reason, mandate classification, and consecutive index.
- Pilot and pilot-orchestrator watchdogs now pin `haiku` instead of inheriting the spawning session's
  model: a paired observer receives no model parameter from the spawner, so an unpinned watchdog ran
  on the premium tier. A lock now fails on any `observer:` pairing whose observer lacks a `model:`.
- Removed overlapping language-pack file triggers so Gradle DSL files follow their implementation
  language, Maven selects Java, and Svelte/Vue selection relies on framework-specific files.
- Signature CI now loads its signer policy and checker from the protected PR base ref while checking the PR checkout's commits.
- `wt-lane.mjs` now refuses a `--dir` outside a Git work tree before the consent gate, with an absolute `git worktree add` remedy; `--allow-no-git` remains available for deliberate non-repository lanes.
- `wt-spawn-registry-scan` now reopens a named agent only when a later outbound record or transcript write follows its last stop; a final stop still closes the arc.
- Lifecycle archives are now published by rename only after every summary and validation write, so a failed post-copy validation leaves no published archive.
- **`wt-lane.mjs` worker ends its whole process group on `SIGTERM`/`SIGINT`** (log `EXIT=143`/`130`): a launcher killed by pid used to die alone and leave the detached `opencode` lane running in the worktree, invisible to the caller.
- `wt-memory-index-check` no longer reports an existing subfolder fiche as a false dangling reference.
- SDK pilot runs now route a spent critic or review/refutation round bound to an archived partial report, require
  its exact `Partial:` reason, and return exit code 2 instead of deadlocking on an unavailable edge.
- SDK pilot runs now use `default` permission mode so `canUseTool` enforces worktree read confinement
  and the exact lifecycle/Planka allow-list; dangerous permission bypass is no longer enabled.
- Lane launches now consume read-only runner-owned snapshots outside the worktree and keep the launcher
  worker, `opencode`, and ordinary descendants in the reported process group terminated after receipt or
  timeout; processes that create their own session remain outside this guarantee.
### Fixed
- Lane briefs now require phase-bound `write_artifact` provenance and are recreated exclusively from
  server-held pilot context immediately before launch, with independent patch inputs re-derived then.
### Fixed
- Prospective review and refutation patches now enforce their output limit across the combined
  header, tracked diff, and every untracked-file diff, refusing as soon as the total exceeds it.
### Fixed
- Independent review and refutation now fail closed when their prospective patch cannot be built,
  exceeds the output limit, or has no substantive hunk despite a dirty tree; no brief is left
  launchable after refusal.
- Fidelity bundles apply lifecycle-name classification before handling symlinks. Unmatched symlink
  names now require `--other-file` at freeze, and manifests preserve that classification so verify
  cannot reinterpret an unknown-name symlink as recognized evidence.
### Changed
- The shipped SDLC protocol now requires a real-data, repeatable end-to-end check wherever possible,
  with verbatim output in the report; the closing-report checker accepts named e2e output or a
  reasoned `e2e not run`, and warns without blocking when both are absent.
- Workflow launches now fail loud unless `args.perAgent.model` is a non-empty string: the Workflow PreToolUse guard denies the call, and `wt-observe launch` refuses it unless `--allow-inherited-model` explicitly accepts inheritance.
- Ground-truth verification guidance now treats readings taken in one shared measurement window as
  one reading and requires witness lines selected against the suspected failure mode.
- The dev-implement example now shares its worktree and lane merge safety pipeline without changing emitted prompts.
- The SDK pilot lifecycle is now the runner-hosted `sdk-pilot-lifecycle` MCP server, replacing the
  Function Hook and raw Bash allow-list. It derives and freezes card routing; parses lane verdicts
  from attested reports; generates independent-review briefs from server-owned templates and
  nonce-binds both lane logs and reports; re-checks ancestors and relative glob prefixes through
  symlinks; and uses filesystem tree signature v3, which ignores index-only changes. The lifecycle
  run tool waits for lanes, so `--lane-silence` is removed. Fidelity bundles use canonical manifest
  v2 with exact snapshot-bound entry schemas, coherent commit heads, and length-prefixed signatures;
  `verify` supports `--require-same-tree` and `--require-head` (`--require-clean-tree` is deprecated).
  Lifecycle code is split into server/state, receipts/launch, and report-edge transaction modules;
  an uncertain post-commit HEAD is persisted and reconciled on retry without committing twice. The
  runner now requires `--card-file`, exposes only the exact documented Planka operations, uses
  mailbox-in/report-out owner communication, and supplies independent review with the prospective
  staged, unstaged, and untracked working-tree patch against the construction base.
- SDK pilot runs inject phase-specific continuation prompts when a pilot ends a turn before
  awaiting-fidelity, failing after three consecutive end turns without successful lifecycle progress.
- SDK pilot `critic-brief` artifacts are bound to the critic phase, matching every other lane brief's
  write-brief, run-lane, transition order while retaining the plan digest requirement.
### Fixed
- `wt-run-gate` signatures now invalidate records for content, deletion, mode, type, and symlink-target
  changes; the SDK pilot can write only its lifecycle-gated lane brief and report artifacts.
- SDK pilot completion now requires the correlated lifecycle result to equal the awaiting-fidelity
  receipt; refusal text containing that marker cannot complete a run. Fidelity manifests accept only
  named quality gates, lifecycle phases, integer exits, and typed top-level scalars. Archive success
  summaries are published only after archive creation and final tree-cleanliness validation succeed.
- SDK pilot lifecycle: a `changes-requested` review or refutation must now name at least one
  non-blank finding. An empty findings list was accepted, so a revision round could consume one of
  the bounded rounds while recording no reason for it. A `clear` outcome still carries no findings,
  which is the outcome that legitimately has none.
- Pilot model keys: the resolver and `wt-pilot-models` report the EFFECTIVE model a profile remaps
  an alias to (`ANTHROPIC_DEFAULT_<ALIAS>_MODEL`, process env over settings env), and a raw
  provider name in a `WT_*_MODEL` key is refused with that remedy — a GPT pilot is the same harness
  alias under a remapping profile, not a separate runner.
- `wt-quota-watch.mjs`: a usage percentage that falls between two polls is reported as a RESET
  only when the previously reported reset time has come AND identity continuity is established
  (account fingerprint unchanged, Claude route). Every other drop is `QUOTA DROP … unverified`
  with both reset times: before that time (a manual reset, or a change of account, binding or
  source) and, on the proxy route, after it too ("reset likely but unverified … probe before
  relying on the capacity") — the event type never exceeds the evidence, because a consumer acts
  on the type without reading the caveat. Classifier in `lib/quota-drop.mjs`.
### Added
- Add deterministic pilot-orchestrator intake triage and `wt-intake-triage` CLI: forced route handling,
  one batched strong-model classification, route-up-on-doubt, and an executable fixture lock for inline,
  lane-direct, and pilot work.
- Pilot runner now detects silent executor worktrees, injects a bounded status turn, and records `silence_injections`; pilots continue one `EXIT=124` lane with a diff-preserving brief before reporting a second-timeout PARTIAL.
- Add a SessionStart warning when `.claude/progress.md` has unsynced Planka-buffer entries, directing the session to fold them into the board and purge the section.
- Add `wt-claimed-test-check.mjs`, a warn-only scan for normative documentation claims that lack a plausibly relevant toolkit test.
- Pilot runner accepts an arbiter-written `--card-file`, traces injected turns to stdout, and records their count in `summary.json`.
- `wt-main-guard-hook.mjs` now journals (without denying) `git reset --hard` and `git checkout -f` only when their worktree has uncommitted changes.
- Add adopted standing-authorization and permission-class templates; escalations now consult owner-granted acts and a warn-only Stop hook journals covered and uncovered requests.
- Add a fail-safe `WT_SESSION_ROLE=relay` mode that leaves the five always-on monitors unarmed in relay sessions while preserving principal defaults.
- Add the v2 tracker-neutral queue snapshot contract, including startable, awaiting-owner, and
  unclassified counts; the autonomy watcher now reports a completed mission once per snapshot and
  the stop gate permits that finished mission to end.
- Add spawn-time pilot and orchestrator model profile keys with Anthropic `sonnet` defaults and
  process-environment/settings-profile resolution.
- Warn before an autonomy mandate freshness window expires so sessions can re-arm in time.
- Add `wt-lane-wait.mjs`, an allow-rule-covered Monitor command that waits for a lane worker and its terminal exit marker without printing the lane log.
- Record a redacted environment snapshot in `.lane/env.log` when a lane worker starts.
### Changed
- Run each release-only plugin eval case three times and decide it by a strict majority, reporting
  each case's pass count so transient model outcomes do not decide a release rerun.
### Fixed
- Pass the explicit repository root to bridge-routed `pr-review` reviewers and refuse launches that omit it.
- Replace 105 synchronous hook spawns inside a fixed test timeout with an in-process `writeJournalEntry` journal seam.
- Quota route: a proxy window whose `used_percent` is not a finite number within 0–100 is dropped, and an answer whose windows are all malformed reads as unknown instead of 0 %.
- Make autonomy-watch expiry transition tests deterministic with an injected test clock.
- Keep plugin eval expected-failure fixtures in temporary files instead of mutating the shipped declaration.
- Refuse adopted launcher generation when its consent transformation fragments are missing, duplicated, or leave relative imports behind.
- `wt-actionable-gate-hook` now falls back to transcript and declared-bound evidence when Linux lane detection errors, and names the detection failure in its block.
- Make the actionability-gate hook tests independent of ambient Linux lane detection; test-only.

## [0.173.0] - 2026-09-09

### Release notes
- Docs audit and coverage audit NOT run for this release (rituals suspended by the owner on 2026-09-03 until the thin-envelope campaign completes).
- Cross-family review of the whole range (GPT lane, five lenses + refutation): the five HIGH and two MEDIUM findings are fixed in this release, each with a lock proven red first; six lower findings are deferred and listed on the release card.
- Cross-platform verdicts for the two new plugin binaries: `wt-piped-gate-exit-code-guard-hook.mjs` parses the command text only (one `readFileSync`, no platform call) and behaves the same on Linux, macOS and Windows; `wt-opencode-verify.mjs` resolves the CLI with a POSIX `command -v` and a list of POSIX install paths, so on Windows it refuses with the legible `OPENCODE_UNAVAILABLE` marker unless `opencode` is reachable through those paths — it never returns a plausible verdict where it cannot run. Both read from source; Linux exercised, macOS and Windows not run.
- The TypeScript pack's SDK runner is now a toolkit development utility, not a shipped file (see `docs/public/known-issues.md`); the pack stays experimental.
- Plugin eval gate (`wt-plugin-eval-gate.mjs`, early-access flag on): 4/4 on the final run. Three runs on the same content: run 1 failed on a grader that could not match a line-wrapped command (fixed in this release), run 2 failed once on `opencode-verifier-unavailable` with a single haiku run that narrated instead of calling; the gate's single-run verdict is tracked as unstable (release card).
- npm packages are NOT published by this release; pending changesets are released separately.

### Changed
- Let the plugin eval gate track declared expected failures and reject malformed or expired expiry dates
- Document `<project root>/.claude/worktrees/<name>` as the gitignored convention for new concurrent worktrees.
- Require hand-written executor-lane briefs to request report lessons and harvest each report at its lane integration.
- Require a seam review and merged-tree gates when integrating parallel branches.

### Fixed
- The plugin eval grader for the changelog skill now accepts a command wrapped over several lines;
  `.*` never crossed a newline, so a correct multi-line answer graded as "pattern not found".
- `wt-actionable-gate-hook` now names whether a missing measurement needs its producer wired, is a
  normal no-recent-board-read lag, or reflects a producer that could not read the board; undeclared
  projects remain silent.
- Classify fresh actionability producer failures before missing snapshots or stale heartbeats, so
  tracker failures direct operators to the tracker rather than wiring or normal-lag guidance.
- `opencode-verifier` now invokes one stable `wt-opencode-verify.mjs` command, so a narrow allow
  rule covers the complete call rather than only one segment of its former shell chain.
- `wt-queue-not-empty-gate-hook` now treats recent files in every registered git worktree and a
  fresh non-terminal `.lane/run.log` as in-flight external lane work. A terminal `EXIT=<n>` log and
  a merely live process do not suppress the gate.
- `wt-queue-not-empty-gate-hook` now reports worktree activity as unknown when Git worktree
  enumeration fails, times out, or returns malformed output instead of claiming the root is idle.
- Mask secret-guard-tokenised values before guard-journal persistence
- Mask secret-guard-tokenised values when embedded in guard-journal fields
- Return the bare unavailable marker when the verifier cannot run its Bash probe
- Refuse a successful opencode verifier response that contains an external-directory denial, so the
  bridge can perform its one inlined recovery attempt instead of returning an ungrounded verdict.
- Keep opencode verification read-only by omitting `--auto` from the stable wrapper command.
- Move the TypeScript pack SDK runner into the toolkit, where its Agent SDK development dependency
  is owned, instead of resolving it through a distributed plugin's sibling checkout.
- Make adopted `wt-lane.mjs` import the installed canonical consent resolver and refuse when it cannot be found, rather than carrying a drift-prone inline copy.

### Added
- Add adoptable SDLC engineering protocol rule
- Add the TypeScript pack SDK agent runner as a toolkit development utility
  (`toolkit/scripts/run-typescript-pack-agent.mjs`), not a shipped plugin file
- Add `wt-piped-gate-exit-code-guard-hook.mjs`, a journaled warn-only warning for control-gate
  pipelines whose following `$?` would read the final pipeline element rather than the gate.
- SessionStart adopt checks now report each divergent managed copy as `behind vX` or `ahead of vX`
  and leave the owner or single writer to run the explicit refresh command.

## [0.172.0] - 2026-09-08

### Release notes
- Docs audit and coverage audit NOT run for this release (rituals suspended by the owner on 2026-09-03 until the thin-envelope campaign completes).
- The TypeScript pack ships with its SDK critic/reviewer agents declared but not yet exercised on a real increment (follow-up tracked); treat the pack as experimental.
- npm packages are NOT published by this release; pending changesets (patterns, pipeline-spec major) are released separately.

### Added
- Add an opt-in TypeScript development pack with TDD, gate, and SDK review guidance
- wt-lane launcher accepts --variant <name> and passes it to opencode (effort axis); a malformed name is refused
- Require the five SDLC closing-report sections in the findings checker.
- Add read-only gate-record status checks
- Add warn-only Findings disposition report checker
- Add release-only plugin eval gate
- Add the changelog skill for deterministic release records
- `wt-lane.mjs`: a stable-path adoptable detached external-lane launcher and the `external-lane` skill.

### Fixed
- adopt --check detects shipped content changes under an unchanged version
- `opencode-verifier` now runs the CLI as the bare word `opencode` whenever `command -v opencode` resolved it (`timeout 570 opencode run …`), so a narrow `Bash(timeout 570 opencode run:*)` allow rule can cover the verifier without the auto-mode classifier; the `"$BIN"` form is kept only for a binary found by the installer-path scan, which no allow rule can cover.
- The quota watcher now resolves the session route before polling. Configured CLI Proxy sessions report the bound account's normalized windows; unknown non-Anthropic routes stay explicitly degraded and never fall back to the Claude quota probe.

### Changed
- Make the pilot lifecycle discovery-led with mechanical LITE/FULL routing and bounded exits

## [0.171.0] - 2026-09-07

### Added
- Warn-only PreToolUse spawn-surface guards now journal and surface missing report channels, read-only briefs paired with wide or absent tool allow-lists, Workflow fan-outs inheriting the session model, and subagent self-verification spawns. The capability guard and the new guards share one trusted agent-type tools resolver.

### Changed
- Guard-journal entries now carry sanitised session and agent identities plus process `pid`/`ppid`; scan and SessionStart recurrence summaries report distinct sessions and unattributed firings while retaining firing counts for the recurrence trigger.
- The opencode envelope now keeps task copies, manifests, answers, and logs outside the opencode
  `--dir` working tree, under a unique plugin state directory by default; `WT_ENVELOPE_WORKDIR`
  provides an explicit per-invocation directory.
- Executor-lane consent is now declared as optional plugin `userConfig.executor_lane_consent`
  (boolean, default OFF). The shared resolver reads its persisted account value, requires it to
  agree with an existing `WT_EXECUTOR_LANE_CONSENT` account setting when both exist, and reports
  each source; missing, false, narrowing, or disagreement keeps routing on the SPLIT path.
- Hook-only durable state now resolves through `plugin/bin/lib/plugin-data-dir.mjs` from the active config
  directory's installed-plugin registry, so hooks and shell readers share `plugins/data/workflow-toolbox-<marketplace>/<legacy-root>`.
  An uninstalled inline session may use its matching `CLAUDE_PLUGIN_DATA`; otherwise the XDG fallback remains.
  Legacy entries are carried over per file on every canonical resolution (never overwriting a same-named entry), because an older installed plugin keeps writing the legacy dir until the owner updates it.
- `wt-opencode-envelope.mjs` and the `opencode-envelope` / `opencode-verifier` agents: default model
  `openai/gpt-5.6-luna` (fallback `openai/gpt-5.6-terra`). `openai/gpt-5.4` was withdrawn from Codex/ChatGPT
  accounts on 2026-08-31 ("not supported when using Codex with a ChatGPT account"), so every envelope call that
  relied on the old default failed. Routing rationale: 2026-09-05 measurements (Luna 93.0 SWE-bench Verified at a
  tenth of Terra's quota; both accept 326k input via Codex).

### Added
- `wt-gate-evidence-guard-hook.mjs` refuses declared repository commits touching `plugin/` or `toolkit/` unless every declared gate has a fresh green record for the exact working and staged tree. The first 19 firings warn and journal probation; an explicit `gates: skipped — reason` trailer is journaled as an auditable override.
- `wt-version-guard-hook.mjs` now discovers every staged plugin root and refuses a real `git commit` when its tracked version carriers diverge: `.claude-plugin/plugin.json`, a versioned `package.json`, and matching versioned marketplace entries. It names every carrier, version, and the exact repair; `WT_VERSION_GUARD_MODE=align` is opt-in and stages the highest version. The existing release-record guard is reused unchanged for its separate changelog invariant. Function-hook modules cannot inspect Git's staged index because their runtime forbids Node API imports, so this ships as a command hook only.
- `plugin/usage-manifest.json`: what the plugin consumes from the harness and the Agent SDK (frontmatter keys,
  hook events and payload fields, monitors, SDK query options, env vars, CLI surfaces, invariants) — the input a
  docs/changelog digest is diffed against (common shape with claude-mem, 2026-09-05).

### Fixed
- `shell-text.mjs` is now a compatibility re-export of `command-invocation.mjs`; heredoc and quoted
  text stripping has one implementation and one test file, including `<<-` and quoted delimiters.
- Lane-consent and saturation guards now share `command-invocation.mjs` for heredoc and quoted
  text stripping, so a fixture body mentioning `opencode run` is not mistaken for an invocation.
- `adopt install.mjs` now refuses `--install --dir <rules-or-docs-root>` when adopted `wt/`
  copies already exist, reports flat/nested duplicates as `DUPLICATE` during `--check`, and
  names the safe `--dir <root>/wt` and `--global` remedies.
- `wt-observe start` now names the checkout branch, short commit, and newest served UI bundle before launch, records them in `server.json`, and refuses a non-`main` checkout unless the explicit, loud `--allow-branch` override is passed. `wt-observe status` reports the recorded identity.
- `wt-adopt-check-hook.mjs` (PostToolUse Bash): the adopted-rules drift notice fired on any command whose TEXT
  contained the words `git push` — a card description written through a heredoc, a quoted grep — while no push
  happened (three false firings on 2026-09-05). The pre-filter is now `looksLikePush()`: heredoc bodies and quoted
  strings are dropped and only a `git [-C dir] push` at a command position counts (start, after `&&`/`||`/`;`/`|`/
  `(`/`{`/`$(`/newline, `sudo`/`env`/`VAR=` prefixes allowed). Known-answer selftest
  `wt-adopt-check-hook.selftest.mjs` (12 cases); the hook's entry point now runs only when executed, so the
  selftest can import it.

### Changed

- Raised `@anthropic-ai/claude-agent-sdk` from `^0.3.205` to `^0.3.260` for the upgrade canary. Claude Code 2.1.260 can send a completed task notification before its output file is fully written, so the canary retries a transient partial-file read.
- The opencode envelope now stores each invocation's manifest, task copies, and answers under its workdir-scoped `.wt-envelope/` directory.
- The opencode envelope records each task's requested model and returns a JSON-encoded answer on the successful single-task batch's one `MANIFEST:` line, allowing schema callers to validate the script-owned result; invocation manifests are named `envelope.manifest.json` for manifest readers.

### Added

- **`wt-delegation-ladder` gains a fence-expiry clause.** A brief, rule or card that fences
  something off because a condition holds NOW keeps blocking after that condition ends, because
  nothing re-checks it — and a stale fence reads exactly like a live one, same text, no way for a
  reader to tell which.

  The clause states both halves: name the expiry IN the fence rather than the fence alone, AND give
  it something that re-reads it — record the condition where whatever satisfies it will land, quote
  the source that decides a quoted state, and report rather than lift a fence that is not yours.

  Measured three times in one day on three different surfaces before this was written: a task card
  fixed the same afternoon and left open for two more days; a defect fixed in code and never
  published, so every adopter still met it; and a rule whose own lifting condition had been
  satisfied and recorded elsewhere while the rule still said it had not been proven. Nothing was
  wrong when written; each simply outlived the state it described.

### Added

- **`leaf-readonly` agentType** — a fenced worker type for roles whose output is KNOWLEDGE
  rather than a change (survey, ground, audit, locate, verify-by-reading). It declares an
  explicit `tools:` ALLOW-LIST instead of subtracting from the default surface, and sits
  between `lean` (zero tools) and `leaf` (every tool except messaging).

  The reason it exists is measured, not theoretical: **withholding `Write`, `Edit` and `Bash`
  does not make an agent read-only.** A surface that still carries an MCP server's
  file-writing, shell-executing, record-deleting or message-sending tools still HOLDS all of
  those with none of the three present (the listing and one invocation from it are observed; that
  a write through such a tool completes is an inference, and the allow-list does not depend on it) — and an enumeration of forbidden tools cannot cover a surface
  that grows every time a user installs another MCP server. An allow-list is the only form that
  closes tools nobody has installed yet.

### Changed

- **`wt-delegation-ladder` gains a "read-only is an ALLOW-LIST" clause.** The rule previously
  described read-only enforcement only through the executor-briefing split; it now states the
  invariant (*the agent holds nothing that mutates anything outside its own context*), why a
  deny-list cannot work (an enumeration cannot cover a surface that grows with every installed
  MCP server), that an allow-list may silently deliver less than it declares, and that a newly
  written agent type is not spawnable in the session that wrote it.

- **`leaf`'s description no longer implies a fence it does not provide.** It denies
  `SendMessage` and nothing else; its own guidance previously read "you keep every tool except
  inter-agent messaging" without saying what that breadth includes. Both the description and the
  agent-facing guidance now name the reach explicitly and point a read-only role at
  `leaf-readonly`. No behaviour change: `leaf` keeps exactly the surface it always had, and no
  existing routing moves.

### Notes

- ⚠ An allow-list can deliver LESS than it declares, with no error: `Grep` and `Glob` were
  declared by two different definitions on this harness family and did not arrive. It errs SAFE
  (fewer tools, never more), so the fence holds — but a role must not assume search is
  available, and a caller should verify a spawned agent's ACTUAL surface rather than trust the
  declaration.
- ⚠ A newly added agentType becomes spawnable after a DELAY of roughly ninety minutes, with no
  restart and no announcement. Two readings taken at zero and sixty minutes both returned
  `Agent type not found` and were simply too early — do not read one refusal as impossibility, and
  re-probe instead of concluding.

### Added

- **A task's remaining-work ledger is a claim about the tree, and the briefing guidance now says to
  re-derive it.** A multi-part task carries a running "these remain" list written by whoever last
  touched it; it goes stale the instant a commit lands without a tracker write, and nothing
  announces the drift — the ledger stays confident, specific, and formatted exactly like a verified
  fact. Briefing an executor from a stale one asks for work already done, and the executor is not
  the safeguard: told to fix a defect, it has every reason to build a second mechanism beside the
  first, or to rewrite what exists and silently drop hardening the original carried. The clause
  names the favourable tell — a lane returning a clean tree or a suspiciously small diff — and the
  one command that settles it before the brief is written.

### Added

- **The briefing guidance now carries a platform check.** `wt-delegation-ladder.md`’s “Briefing an
  executor” section told an arbiter to state invariants, traps, evidence format and escalation
  triggers — all of which check a brief against the TASK. Nothing checked it against the PLATFORM,
  and a capability that worked last week reads as furniture. A prescribed remedy can be withdrawn
  while the rule still names it, at which point the brief is wrong BEFORE the executor reads it:
  the agent behaves correctly, cannot comply, and explains — a round trip bought for nothing, and
  the competence of both parties is exactly what hides the cause. The clause covers a tool, a write
  path, an output channel or an agent type, and says to confirm at brief time rather than infer
  from the rule that prescribes it.

### Fixed

- **`opencode-envelope` and `opencode-verifier` no longer die under the Workflow tool (Path A).**
  Both agents located their wrapper script via `${CLAUDE_PLUGIN_ROOT:-$WT_PLUGIN_ROOT}` — a
  two-variable fallback that covers an interactive session (which has `CLAUDE_PLUGIN_ROOT`) and a
  Path B delegated session (which the server backfills with `WT_PLUGIN_ROOT`), but NEITHER
  variable is set for an agent spawned through the Workflow tool. Measured on run `wf_7d40d5d6-086`:
  the path collapsed to `/bin/wt-opencode-envelope.mjs`, `MODULE_NOT_FOUND`, and the agent burned
  its entire `maxTurns: 3` budget on a `find` before returning empty.
- Both definitions now carry a THIRD fallback: when neither variable is set, read the harness's
  own `installed_plugins.json` registry (`${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/installed_plugins.json`)
  for the `workflow-toolbox@…` entry's `installPath` — the same content root `CLAUDE_PLUGIN_ROOT`
  would have pointed to. The whole resolution is one self-contained shell expression inside the
  already-required single Bash call, so it costs no extra turn.
  The registry is read through its `{version, plugins}` envelope, with a fallback to the legacy
  flat map, so both shapes resolve. An earlier draft of this fix read only the flat shape and
  therefore threw on every real config directory — the executable lock covering it had been
  written from the same understanding and agreed with it, which is why the lock now builds its
  fixture from the enveloped shape and exercises both branches.

### Changed

- The `opencode-verifier` task-file lock now asserts the PROPERTY of the extractor's happy path —
  that it resolves the plugin root through the same three fallbacks as the retry path — instead of
  pinning the entire shell expression byte-for-byte. The literal form went red on every correction
  to the resolver, including the one that made it work, while its green had never been evidence
  that the path resolved at all. Resolution correctness is locked executably in
  `opencode-plugin-root-resolution.test.ts`.

### Added

- **The raw opencode event stream is kept beside an external call's transcript** (`agent-<id>.opencode.jsonl`),
  because the reader already owns a converter for it — `opencodeEventsToTranscriptLines` emits a
  chained transcript and maps the usage into the shape every agent's header already renders.
  Duplicating any of that in this hook would fork a format that has one owner.
- The hook's own two lines remain the FALLBACK, for a plain-text call that emits no events at all.
- The sidecar is written only when the output genuinely parses as that stream — never as an empty
  file, which would read as "converted to nothing" rather than "not an opencode stream".

### Fixed

- Adopt checks now classify copies by a trailing-whitespace-normalized fingerprint of their
  banner-stripped content across project/global `rules/` and `rules/wt/` locations, report the
  selected location, and distinguish newer divergent copies as ahead/forked rather than behind.
- `wt-merge-chain-guard-hook.mjs` now stays silent while journaling `decision: "silent"` for a chained merge followed only by diagnostic reads; chained gates and unclassified commands continue to warn.
- The shared `wt-queue-gate` state directory now expires recognized stale queue, mandate, cooldown, and defunct-session watch markers opportunistically during normal reads and writes, without deleting unknown records.
- `adopt:migrate --execute --secondary-dir <rules-dir>` now reconciles a second configuration
  directory after verified moves: only symlinks to moved managed files are removed, then one
  absolute `wt -> <primary>/rules/wt` directory symlink is created and verified. A planned move
  without `--secondary-dir` now refuses unless `--ignore-secondary` explicitly accepts the risk,
  preventing a silent broken second configuration.
- `report-contract-lens.ts` is now an explicitly manual tool with the `pnpm wt:report-lens <report-file>` entry point, documentation of its non-automatic status, and a pre-harvest invocation in `lesson-harvest`.
- `wt-queue-not-empty-gate-hook` now detects recent work in live `opencode run` and `codex exec` lanes by reading their Linux `/proc/*/cmdline` `--dir` arguments, including lanes in separate repositories.
- Advisory plugin hooks now stay silent for payloads from Workflow-tool subagents, keeping their reminders and session guidance out of delegated agent context.
- `wt-outbound-guard-hook`: a Workflow-tool subagent on Path A (harness label `workflow-subagent`, session transcript in the hook payload, several runs in the session) was still nudged at SubagentStop and lost its structured return; the exemption now matches the harness label and finds the run by the agent's own transcript file instead of requiring exactly one run.
- **Four guard hooks no longer journal paths or path-derived text from tool input**. `wt-stale-date-guard-hook`, `wt-missing-package-script-guard-hook`, `wt-isolated-spawn-report-path-hook`, and `wt-observer-pairing-guard-hook` now record only class labels plus bounded shape evidence in the guard journal. Their model-facing warnings keep path detail only where the warning would be materially less usable without it.
- The quota watcher now resolves the session route before polling. Configured CLI Proxy sessions report the bound account's normalized windows; unknown non-Anthropic routes stay explicitly degraded and never fall back to the Claude quota probe.

## [0.170.0] - 2026-09-03

### Added

- `WT_GUARD_MODE=observe` for the plugin's warn-only guards: `wt-merge-chain-guard-hook.mjs`,
  `wt-pipestatus-bash-only-guard-hook.mjs`, `wt-find-newermt-format-guard-hook.mjs`,
  `wt-git-commit-backtick-guard-hook.mjs`, `wt-var-colon-modifier-guard-hook.mjs`,
  `wt-missing-package-script-guard-hook.mjs`, `wt-pgrep-env-dump-guard-hook.mjs`,
  `wt-plugin-release-record-guard-hook.mjs`, `wt-isolated-spawn-report-path-hook.mjs`,
  `wt-observer-pairing-guard-hook.mjs`, and `wt-stale-date-guard-hook.mjs`. In observe mode they
  still detect and still journal their events, now stamped with `mode: "observe"` and recorded as
  `decision: "silent"` (never `warned`, so a reader counting `warned` as "the hook spoke" stays
  honest), but emit no model-facing warning text; the default remains `enforce`. The journal reader
  and `wt-guard-journal-scan.mjs --json` count `silent` events (own `silent` column, included in `total`), so
  the recurrence hook keeps seeing a muted guard's firings.

## [0.169.0] - 2026-09-03
> The entry below arrived with a branch merge but its code did NOT: no commit in that merge
> touches the hook it describes. It stays here rather than under a released heading, because a
> changelog that announces work absent from the tree is worse than one that says nothing.

### Added

- **The 13 shipped rules under `plugin/rules/` now carry a fourth adopt-managed set: `docs`.**
  `adopt --set docs` installs `plugin/docs/rules-rationale/*.md` to `<config-dir>/docs/wt/`, with
  the same fingerprint banner and edit-safety as the `rules` set. This is the shipped-rules twin
  of the private user-rule static-prefix cut of 2026-09-02: a rule keeps every directive line, and
  a dated field case or hook-superseded section moves VERBATIM to its rationale doc, leaving one
  pointer line behind. Verified LOSSLESS at cut time with a one-off script,
  `toolkit/scripts/verify-rules-rationale-split.mjs --baseline <pre-cut dir>` (same algorithm as
  the private-rule pass's `verify-split.py`): **13/13 rule/rationale pairs, 0 missing, 0
  duplicated, 0 mid-paragraph splits.** That script is NOT part of `pnpm test` — a frozen
  byte-for-byte baseline is right for a one-time migration proof and wrong for a permanent lock,
  since it would forbid ever legitimately retiring a sentence from a shipped rule again. The
  ongoing gate is `toolkit/packages/build/test/rules-rationale-referential.test.ts`: every
  pointer's `§heading` resolves in its rationale doc, every rationale-doc heading is referenced
  by a pointer, a doc exists for every rule and vice versa, and no rationale-doc line is
  duplicated verbatim in its rule — an invariant that survives future rewrites instead of
  freezing today's prose. Proven red-then-green with a real mutation.
  ⚠ Honest yield: 3 of the 13 rules had a section either hook-superseded or a genuine dated field
  case to move — 393 bytes / 38 tokens of the set's cold-start prefix (≈0.4%, A/B-measured, three
  identical-cache runs per arm); the other 10 fuse directive and evidence in the same paragraph
  throughout and have nothing extractable under the whole-paragraph-only invariant. Two further
  hook-collapse candidates (wt-delegation-ladder's "wrapper never renders its own verdict",
  wt-step-back-architectural's "twin elsewhere") were attempted and REVERTED after an independent
  cross-family review found the named hook's own message does not restate a directive the removed
  text carried — both stay whole rather than shipping a rule that reads as fully covered when it
  is not. This pass is a small correctness gain (the clauses a shipped hook truly does enforce
  mechanically are now named as such) rather than a size gain.

### Fixed
- **Three guards no longer record raw command text in the guard journal** (`wt-merge-chain` recorded the
  merge segment as `reason`, `wt-git-commit-backtick` the flagged commit-message fragment,
  `wt-find-newermt-format` the flagged argument). Found by the adversarial security review of the observe-mode
  change; the merge-chain security lock now forbids the segment text too.
- **Twenty-four capabilities the pre-release coverage audit found undocumented are now described in
  their mapped docs** (quota-probe JSON contract, adopt changelog spans, run-gate `--fail-pattern` and
  authorized-scope shapes, actionable-gate and registry-heartbeat env knobs, static vs dynamic
  orchestrator missions, `STOP_GATE_INTERVAL_MIN`, `leaf-readonly`, `labelRole`, prompt-tag escaping,
  pr-review routing knobs and its `incomplete` verdict).
- **Fourteen doc claims corrected after the pre-release docs audit** (adopt `SKILL.md`: agent copies come from
  `agent-templates/` and there are four of them; `--migrate --execute` is the real move; the merge-chain guard is
  warn-only and its separator set is `&&`, `;`, `|`, `||`, newline; three rationale docs no longer say a warn-only
  hook "enforces").
- **`wt-merge-chain-guard-hook.mjs` records a CLASSIFICATION of the segment that follows a chained
  `git merge`, never the command text.** The record now says whether the trailing segment was a blind
  gate (a real catch) or a read of the merge's own log/exit code (the documented safe pattern), so the
  guard's precision becomes measurable — and no raw shell text, which can carry exported credentials
  on some machines, ever reaches the guard journal.

- **The lesson-harvest hook re-offered reports it had already harvested.** It does keep a registry,
  and the registry is keyed correctly (`path → mtime`) — but the registry FILE and the directories
  it searches were both derived from the raw `cwd`. Since `cwd` changes turn to turn (a worktree, a
  subdirectory, a temp path), every distinct cwd got its own partition, and a run from a deep cwd
  also looked in a `.claude/reports` that does not exist there.
  Measured on one machine: **133 state files, 126 of them an empty object** — 95% of the state was
  written by runs that found nothing to look at.
  Both halves now resolve by exact key first, then by walking REAL ancestors, the way the queue
  snapshot's path resolver already did. The `path → mtime` key is unchanged; the
  `WT_LESSON_HARVEST_STATE` and `WT_LESSON_HARVEST_DIRS` overrides still win.
  ⚠ The state filename now carries a hash suffix, so existing partitions are not read. Effect is a
  ONE-TIME cold start per project: already-harvested reports may be offered once more, then
  remembered correctly. Nothing is lost — the registry only suppresses repeats.
- **`wt-plugin-release-record-guard-hook.mjs`'s remedy no longer asks a branch to bump the
  version.** `no-publish-from-branches.md` forbids a branch from bumping the version at all — the
  bump happens on `main`, at push time, and a branch's changelog entry carries no version heading.
  On any branch other than `main`/`master`, the warning now asks only for a changelog entry under
  `## [Unreleased]` and says so explicitly; the version-bump remedy is unchanged on `main`.
- **`wt-hook-registration-drift-hook.mjs`'s `UserPromptSubmit`/`SessionStart` timeout raised from
  5s to 15s**, matching the two user-level hooks already registered on the same event. Measured
  2026-09-02 on a session restarted right after a plugin rollout: `UserPromptSubmit hook timed out
  after 5s — output discarded` — right after a restart the SessionStart loops load the machine and
  5s was not always enough headroom, even though the hook's own cold wall time measures ~20-25ms on
  this machine (5 runs, before and after). The hook is advisory (registration drift detection), so
  its silent loss on timeout is harmless — which is exactly why it must not keep failing invisibly.
  Also made SessionStart cheaper on repeat: the declared-hooks parse (JSON.parse + a regex sweep
  over the whole plugin manifest) is now cached in the per-session state dir, keyed on the
  manifest's own `mtime`+`size`, so a repeat SessionStart against an unchanged manifest reuses the
  cached set instead of re-parsing it — the parse only re-runs once the manifest has actually
  changed (a plugin reload). A new test locks the hook's cold run under a 2s budget against the
  real manifest and proves the cache reuses the same declared-hooks set across two SessionStart
  calls.

## [0.168.0] - 2026-08-28

### Fixed

- **A guard no longer reads a heredoc body as a command.** A command line carries code and data in
  one string, and nothing textual separates them — mentioning a footgun is not committing one, and
  a regex over a command string cannot tell the difference. Writing a test fixture whose heredoc
  body mentioned an external-CLI invocation was REFUSED by the lane-consent gate, which refuses
  rather than warns, so it blocked correct work outright.

  The fix is at the shared level, not in the guard that shouted: `plugin/bin/lib/shell-text.mjs`
  now holds the ONE implementation of `stripHeredocs` / `stripQuotedSpans`, the two byte-identical
  hand-written copies in `wt-main-guard-hook` and `wt-pilot-guard-hook` import it instead, and
  `stripNonExecutedText` strips heredoc bodies before its character loop.

  ⚠ Order matters and is locked: heredocs FIRST, because a body can contain a quote that would
  otherwise pair with one outside it and swallow real code between them. The lock is paired —
  removing the fix reddens the false-positive row while the "still catches a real invocation" rows
  stay green, so the guard was not blinded to buy the fix.

## [0.167.0] - 2026-08-28

### Added

- **Every external-CLI call now leaves a node behind.** Until now a call made by a wrapper agent
  wrote nothing to disk, so a run surfaced its Claude agents from the journal and never its
  external work. The hook writes the two files a node is built from — and it is the only place
  that can, because hooks are per session: nothing outside the delegated session observes its
  tool calls, while a plugin hook loaded INTO it does.

  Three properties are locked, each proven red by a mutation targeting only itself:

  - the node uses a **derived** id (`<agentId>-lane…`), never `agentId`. The harness writes the
    calling agent's own transcript and meta at `agent-<agentId>.*` in that same directory, so
    using `agentId` truncates the agent's own turns and relabels its node as the external one —
    silently, with nothing raised;
  - two calls with different `tool_use_id` produce **two** nodes, and the same call reported twice
    produces **one**;
  - a token count that could not be measured is **absent, never zero** — a zero renders as a
    measurement nobody made.

### Fixed

- **A test specified a race against itself.** The autonomy-watch expiry case set the mandate
  freshness window to 60 ms and then required a check that SPAWNS A SUBPROCESS to finish inside
  it. It failed 2 of 3 full-suite runs and passed 5 of 5 alone — and passing alone was never a
  control, since it passed alone before the fix too. The window now outlasts a spawn.

## [0.166.0] - 2026-08-28
### Added

- **The actionability producer hook now BOUNDS the spill-file read it was doing unconditionally.**
  The harness can answer a large tool call by writing the response to a file and handing the hook a
  PATH; that path arrives inside the tool response, so reading it unconditionally let an untrusted
  value choose which file the process opened. Four bounds now apply — absolute, canonically inside a
  root the harness actually spills into, a plain file, and under a size cap — in a new
  `plugin/bin/lib/spill-containment.mjs`. It returns null on every refusal and never throws, so the
  caller's contract is unchanged: an unreadable spill stays a recorded failed attempt and no
  snapshot is written from a guess.

  Extracted into `lib/` rather than written inline because the hook EXECUTES at import, so a test
  importing it hangs on a stdin nothing closes. Both bounds are proven red independently: deleting
  the allow-list reddens only the outside-root case, deleting `realpath` reddens only the
  symlinked-directory case.

### Added

- **`wt-delegation-ladder` gains a fence-expiry clause.** A brief, rule or card that fences
  something off because a condition holds NOW keeps blocking after that condition ends, because
  nothing re-checks it — and a stale fence reads exactly like a live one, same text, no way for a
  reader to tell which.

  The clause states both halves: name the expiry IN the fence rather than the fence alone, AND give
  it something that re-reads it — record the condition where whatever satisfies it will land, quote
  the source that decides a quoted state, and report rather than lift a fence that is not yours.

  Measured three times in one day on three different surfaces before this was written: a task card
  fixed the same afternoon and left open for two more days; a defect fixed in code and never
  published, so every adopter still met it; and a rule whose own lifting condition had been
  satisfied and recorded elsewhere while the rule still said it had not been proven. Nothing was
  wrong when written; each simply outlived the state it described.

### Added

- **`leaf-readonly` agentType** — a fenced worker type for roles whose output is KNOWLEDGE
  rather than a change (survey, ground, audit, locate, verify-by-reading). It declares an
  explicit `tools:` ALLOW-LIST instead of subtracting from the default surface, and sits
  between `lean` (zero tools) and `leaf` (every tool except messaging).

  The reason it exists is measured, not theoretical: **withholding `Write`, `Edit` and `Bash`
  does not make an agent read-only.** A surface that still carries an MCP server's
  file-writing, shell-executing, record-deleting or message-sending tools still HOLDS all of
  those with none of the three present (the listing and one invocation from it are observed; that
  a write through such a tool completes is an inference, and the allow-list does not depend on it) — and an enumeration of forbidden tools cannot cover a surface
  that grows every time a user installs another MCP server. An allow-list is the only form that
  closes tools nobody has installed yet.

### Changed

- **`wt-delegation-ladder` gains a "read-only is an ALLOW-LIST" clause.** The rule previously
  described read-only enforcement only through the executor-briefing split; it now states the
  invariant (*the agent holds nothing that mutates anything outside its own context*), why a
  deny-list cannot work (an enumeration cannot cover a surface that grows with every installed
  MCP server), that an allow-list may silently deliver less than it declares, and that a newly
  written agent type is not spawnable in the session that wrote it.

- **`leaf`'s description no longer implies a fence it does not provide.** It denies
  `SendMessage` and nothing else; its own guidance previously read "you keep every tool except
  inter-agent messaging" without saying what that breadth includes. Both the description and the
  agent-facing guidance now name the reach explicitly and point a read-only role at
  `leaf-readonly`. No behaviour change: `leaf` keeps exactly the surface it always had, and no
  existing routing moves.

### Notes

- ⚠ An allow-list can deliver LESS than it declares, with no error: `Grep` and `Glob` were
  declared by two different definitions on this harness family and did not arrive. It errs SAFE
  (fewer tools, never more), so the fence holds — but a role must not assume search is
  available, and a caller should verify a spawned agent's ACTUAL surface rather than trust the
  declaration.
- ⚠ A newly added agentType becomes spawnable after a DELAY of roughly ninety minutes, with no
  restart and no announcement. Two readings taken at zero and sixty minutes both returned
  `Agent type not found` and were simply too early — do not read one refusal as impossibility, and
  re-probe instead of concluding.

### Added

- **A guard for the plugin's own release record.** A commit staging changes under `plugin/`
  while staging neither the version nor this changelog now warns. The published packages have
  enforced the equivalent for a long time — touch a package source without a changeset and
  `changeset-gate` goes red — but the plugin had no counterpart, so a plugin fix could be merged
  and pushed with no bump and reach no adopter, silently. Measured 2026-08-27: exactly that
  happened to the queue-gate guard-journal wiring.
  Ships **warn-only**: a work-in-progress commit that bumps once at the end of a branch, and a
  plugin change with no release surface, both fire it legitimately. Promotion to blocking is a
  separate decision taken from the guard journal's record.

### Note on the version number

This entry carries no version deliberately. `main` and `card/1837086183-lane-artefacts` incremented
their counters independently after forking at 0.160.0, so the same numbers denote different content
on the two sides. Choosing the next number is part of reconciling that fork, not part of this
change.

### Added

- **The briefing guidance now carries a platform check.** `wt-delegation-ladder.md`’s “Briefing an
  executor” section told an arbiter to state invariants, traps, evidence format and escalation
  triggers — all of which check a brief against the TASK. Nothing checked it against the PLATFORM,
  and a capability that worked last week reads as furniture. A prescribed remedy can be withdrawn
  while the rule still names it, at which point the brief is wrong BEFORE the executor reads it:
  the agent behaves correctly, cannot comply, and explains — a round trip bought for nothing, and
  the competence of both parties is exactly what hides the cause. The clause covers a tool, a write
  path, an output channel or an agent type, and says to confirm at brief time rather than infer
  from the rule that prescribes it.

## [0.165.0] - 2026-08-27
- **A task's remaining-work ledger is a claim about the tree, and the briefing guidance now says to
  re-derive it.** A multi-part task carries a running "these remain" list written by whoever last
  touched it; it goes stale the instant a commit lands without a tracker write, and nothing
  announces the drift — the ledger stays confident, specific, and formatted exactly like a verified
  fact. Briefing an executor from a stale one asks for work already done, and the executor is not
  the safeguard: told to fix a defect, it has every reason to build a second mechanism beside the
  first, or to rewrite what exists and silently drop hardening the original carried. The clause
  names the favourable tell — a lane returning a clean tree or a suspiciously small diff — and the
  one command that settles it before the brief is written.

## [0.164.0] - 2026-08-27

### Fixed

- **The stop-gate claimed to have observed an idle worktree when it had not looked.** Its activity
  scan returned a boolean, and THREE different facts collapsed into its `false`: no git root could
  be resolved from the cwd, the bounded walk spent its entry budget before finishing, and the whole
  reachable tree was walked with nothing recent. The emitted line asserted `no recent worktree
  activity` in all three, so a reader — and the decision "may I start something else" that reads it
  — could not tell an observation from an inability to observe.
  The scan now reports WHICH fact it established (`recent` · `idle` · `no-root` · `bounded`), and
  the emitted line names it. **Behaviour is unchanged**: only `recent` suppresses the gate, so the
  hook still speaks in every case it spoke in before — speaking when unsure is deliberate for a
  stop-gate, and the defect was the claim, never the decision.
  ⚠ The silent bail on the INVENTORY path is deliberately UNTOUCHED: its own comment states that
  silence is intentional, and making a per-turn hook speak there would turn every adopter without a
  producer into a permanently red gate.

## [0.163.0] - 2026-08-27

### Added

- **Task tracking: closing a card updates its DESCRIPTION, not only a comment.** The rule said
  where detail belongs and never said to refresh the description when the work lands, so the
  stale pre-work claim stayed on the surface every reader — human or tool — sees by default.
  Measured on an adopter's 51-card board: a fidelity check read descriptions, read zero comments,
  and reported three shipped features as never built. The clause also states that any machine-read
  field convention is parsed from the description, so recording it in a comment looks recorded and
  is invisible.

## [0.162.0] - 2026-08-27

### Fixed

- **Worktree preparation told the wrong actor to run the wrong command.** The concurrent-sessions
  rule instructed the SPAWNED AGENT to rebase its isolated worktree. The pilot guard refuses a
  delegate's own rebase, so the brief ordered something the agent could not do — it relayed and
  waited, costing one round trip per delegate before any work started. The SPAWNER now prepares
  the tree, immediately after the spawn call returns.
- **And the operation itself was wrong for a fresh worktree.** A fresh worktree branches off the
  repository's DEFAULT branch, so `git rebase <integration-tip>` replays upstream's own commits
  onto the integration branch and exits 1 with a conflict. `git reset --hard <tip>` is correct
  while the worktree carries no commits of its own. The discriminator is now stated, because the
  correction inverts later in an arc: once the worktree has its own commits, `reset --hard` would
  destroy them.

### Added

- **The delegation ladder now says adoption is a PRECONDITION, not an adjective.** The pilot pair
  ships as unregistered templates — deliberately, since the harness does not honour `observer:` on
  a plugin-registered agent and a registered pilot would run without its watchdog. A project that
  has not adopted them has no `pilot` to spawn, and nothing said so: the spawn failed after a
  complete brief had already been written. Also records that an adoption is picked up within
  minutes, so the "~90 minutes or a restart" caution applies to hand-written definitions only.

## [0.161.1] - 2026-08-20

### Fixed

- **The stop-gate no longer reads a session driving an external lane as "nothing running".** It
  decided whether work was in flight from subagent transcripts alone, so a session whose turn ends
  with a CLI lane writing inside a worktree looked idle — nothing that lane does passes through a
  tool call the session makes. The gate now also counts recent worktree activity, and the negative
  direction is locked too: `node_modules` writes do not count, and a sibling worktree under an
  umbrella root cannot silence a different session.

## [0.161.0] - 2026-08-20

### Fixed

- **The commit-signature check no longer accuses commits the remote already has, and no longer goes
  blind on the ones it adds.** A range like `<remote>/<branch>..HEAD` answers "what would this push
  add" only while the branch is a straight line; merge the default branch in and the range
  legitimately contains that branch's whole history — other people's commits, unsigned, already
  published. On a repository whose default branch is unsigned, the check refused a push by listing
  120 such commits and proposed rebasing them.
- **The exclusion is scoped to the remote being pushed TO, not to every remote-tracking ref.** A
  bare `--not --remotes` over-corrects in the dangerous direction: on a repository carrying 43
  tracking refs — 31 of them leftovers from a deleted remote, 11 from an archive that is never
  pushed, exactly one a push target — it reported ZERO commits on a range that would genuinely add
  62. A guard that falls silent on precisely what it exists to inspect does not degrade, it inverts.
  The remote is derived from the range's left side and validated against `git remote`; when it
  cannot be established, nothing is excluded and the check over-reports, because a noisy guard is
  recoverable and a mute one is not.

### Changed

- **An escalation now names the option it recommends.** `wt-proactive-decision-making` asked for
  every branch to be presented and stopped there — the bare menu, the one message shape that costs
  a reader more than silence, because they must construct the answer rather than validate one. The
  rule now carries both independent axes, in order: is this theirs at all, and only then, did you
  name what you recommend. It also states plainly which of the two can be mechanised and which
  cannot.

## [0.160.0] - 2026-08-10

### Added

- **The memory index probe now shows how many fiches sit behind each index line.** It verified
  REACHABILITY and said so, but nothing showed how much sat behind a single line — a store can pass
  every check while most of its content is, in practice, unknown to any session reading the index.
- The count is **one hop and member-shaped**, deliberately. A transitive count read 138 on nearly
  every line of a 353-fiche store, because fiches cross-reference each other liberally, and a leaf
  and a 44-member hub then printed the same number.
- The count no longer consults the hub CLASSIFICATION either: that ratio answers "do the hub-only
  checks apply", a different question, and gating on it made a genuine three-member hub report zero.

### Fixed

- **An entry the probe could not measure prints as unmeasured, never as `0`.** A missing
  measurement and a genuine zero are different facts, and collapsing them produced the one number a
  reader takes as measured.
- Unreadable fiches are surfaced as an explicit reason instead of being skipped in silence, so a
  partially-read store cannot render as a fully-measured one.

⚠ This is an EXPOSURE, not a guard: a number with no verdict and no threshold. A discoverability
ratio was considered and rejected — its numerator requires reading a sentence, which would put a
model inside a guard. An index line that fronts three fiches but describes them badly is still
invisible; the probe simply no longer implies otherwise.

## [0.159.2] - 2026-08-10

### Fixed

- **`wt-actionable-snapshot-producer-hook.mjs` now records WHY it could not measure.** It has always
  stayed silent rather than guess from a partial read — correct — but that silence was
  indistinguishable from the hook never firing, not being installed, the project having no board, or
  the tool call not being one it watches.
- The three real conditions are now named separately (unreadable payload, unparseable payload, no
  board pointer), because they have three different remedies and one shared message would rebuild
  the defect this closes.
- The record is bounded, and the bound is asserted by a test: a hook that fills a disk over a long
  session is worse than one that says nothing.

⚠ On a board large enough that every read exceeds the tool-result limit, this hook cannot compute a
snapshot at all — measured at 2,957,161 characters with the narrowest possible query, both filters
silently ignored. **This change does not fix that**; it makes it visible instead of silent, so the
frequency can be counted before deciding whether a fallback is worth its cost. No network access
was added.

## [0.159.1] - 2026-08-10

### Changed

- `plugin/bin/wt-observe.mjs` rebuilt. Its sibling-checkout resolution moved out of the launcher
  into a shared module so a second caller could use it instead of copying it — **no behaviour
  change to `wt-observe` itself**, which is why this is a patch and not a minor.

The second caller is a development-only gate that does not ship: this repo's own `pnpm test` now
compiles the private companion app's consuming surface against this working tree, so a widened type
here fails HERE rather than in whichever repo happens to run its gates next.

## [0.159.0] - 2026-08-10

### Added

- **`wt-wake-floor` — a monitor that measures nothing, so nothing can silence it.** It waits, emits
  one line, and waits again. It reads no queue, no cards, no delegates, no transcript, no git state.
- Registered in `plugin/monitors/monitors.json`, so the harness places it at session start like the
  others; it dies with its session and returns with the next one, and nobody has to re-arm it.

### Why a monitor that knows nothing is worth shipping

`wt-autonomy-watch` fires on a conjunction — live mandate, queued work remains, nothing in flight,
idle long enough. The second term reads a queue snapshot. When that snapshot is stale the term is
unverifiable, the conjunction cannot hold, and the watcher stays quiet.

That is correct behaviour, and it is the problem: **a watcher right to stay quiet and a broken one
emit the same nothing.** Worse, the two correlate — an idle session is precisely one that has
stopped refreshing the inputs its own alarm depends on, so the alarm goes blind as a consequence of
the state it exists to report.

Measured on the development machine: a mandated session stopped with 118 open cards and nothing in
flight; the conditional watcher was armed the entire time and never emitted; no turn came back for
**3 h 24**.

So the conditions are kept, but their role changes: `wt-autonomy-watch` stays above this one and
wakes EARLIER when it can see work, carrying the count and the next item. **It refines; it no
longer authorises.**

### Notes for adopters

- ⚠ **Silent unless a project-scoped autonomous mandate is declared** (`wt-autonomy-arm`). Absent,
  malformed or expired mandate: nothing is ever emitted. Ordinary interactive sessions never hear
  from it.
- That mandate gate is the one thing it reads, and it is deliberately **not a measurement of work**:
  it is a declaration of intent, and unlike a queue snapshot it does not go stale as a side effect
  of the session being idle.
- Cadence defaults to 15 minutes; `--poll <seconds>`, or `WT_WAKE_FLOOR_IDLE_MINUTES` at process
  start.
- ⚠ **An empty wake costs a full turn** that re-reads the session's accumulated context. That is the
  price of not being silenceable, and it is the trade this monitor makes on purpose.

### What its message deliberately does NOT claim

```
FLOOR: N minutes elapsed on my interval. I measure only that — not whether you are idle,
and not whether work remains. Check the queue yourself.
```

An earlier draft said "no turn for N minutes". This process cannot know that — it measures its own
cadence — so a session working steadily would have been told it had been idle. The second sentence
exists because an unconditional ping carries no evidence that anything is pending, and without it
the ping gets read as one.

### ⚠ Not established

That the harness arms this monitor at session start. It follows the same manifest path as the four
existing monitors, which are observably placed thirteen seconds into a session — but this one has
not been through a restart yet, and the end-to-end proof (a turn arriving in the exact state that
failed: mandate live, snapshot stale, nothing in flight) is deliberately left open rather than
assumed.

## [0.158.0] - 2026-08-09

### Added

- **`plugin/bin/wt-wake-channel.mjs` plus `plugin/.mcp.json` — a wake channel, so a process
  OUTSIDE a session can hand that session a turn.** Until now nothing could: there is no session
  id to address and no socket to knock on, and the harness wake reaches only the session that
  LOADED the MCP server. So the doorbell has to live inside the house. An observer stays outside,
  drops a file into a spool directory, and this server — loaded by the observed session — turns
  it into a turn.
- The server speaks JSON-RPC 2.0 over stdio **by hand**. It has to: this plugin ships with zero
  third-party dependencies, so the MCP SDK cannot travel. The framing was grounded against the
  SDK already running on the development machine rather than inferred —
  `dist/esm/shared/stdio.js:9-19` splits the read buffer on `\n`,
  `dist/esm/shared/stdio.js:28-30` serialises as `JSON.stringify(message) + '\n'`.
  Newline-delimited, not LSP `Content-Length`.
- Spool location is `WT_WAKE_SPOOL`, else `${XDG_STATE_HOME:-$HOME/.local/state}/wt-wake-channel/inbox`,
  with a `consumed/` subdirectory; poll interval `WT_WAKE_POLL_MS` (default 5000); diagnostics on
  stderr only, and only under `WT_WAKE_DEBUG`.

### Notes for adopters

- ⚠ **This is the first `mcpServers` entry this plugin has ever declared.** Installing the plugin
  now starts one extra Node process per session. It holds no tools, answers `tools/list` with an
  empty list, and emits nothing at all unless something writes into its spool — but it is a new
  process, and that is worth knowing before upgrading.
- ⚠ **It is inert without a host-side opt-in.** The wake requires the plugin to be listed in the
  machine's `allowedChannelPlugins` (a root-owned managed-settings file) *and* named in the
  session's `--channels` tag at launch. Neither is done by installing. Absent them, the server
  loads, answers the protocol, and never wakes anything.
- ⚠ **What is NOT established**: that Claude Code turns this server's notification into a turn.
  The emission is proven at the process level, and the harness path was measured on the
  development machine through a different plugin — evidence about the harness, not about this
  code. Treat the end-to-end wake as unverified until you see it.

### Design choices worth naming, because each one costs something

- **stdout is the protocol**, so nothing else may ever be written there — one stray byte corrupts
  the stream for the whole session. That is also why the executable is excluded from the
  operator-CLI help sweep: even valid help text would break its transport.
- **A broken spool is silent.** A supervision channel that crashes what it supervises is worse
  than one that stays quiet, so every filesystem failure is swallowed. The cost is that a
  misconfigured spool reports nothing; `WT_WAKE_DEBUG` is the way to see it.
- **Move-then-emit.** A crash between the two must not replay a wake — losing one is recoverable,
  repeating one forever is not.
- **Nothing is emitted before `notifications/initialized`**, so a session never gets a spurious
  wake at startup.

## [0.157.0] - 2026-08-08

### Added

- **`wt-lane-consent-gate-hook.mjs` — a `PreToolUse` hook that ENFORCES the executor-lane
  consent switch (`WT_EXECUTOR_LANE_CONSENT`) at the moment a lane call actually runs**,
  closing the gap the card behind this release was opened for: the switch existed
  (`wt-lane-consent.mjs`, read/write) and disagreement between it and the auto-loaded rules was
  already detected at session start (`wt-lane-consent-check-hook.mjs`), but nothing mechanical
  ever consulted it AT CALL TIME — `opencode-verifier` shells out unconditionally, and the
  pilot-wave skill's "check consent first" step is prose a model can silently skip. The new hook
  fires only on a command that actually invokes the lane (`opencode run` / `codex exec`,
  quote/comment-stripped — the same detection `wt-lane-saturation-hook.mjs` already uses) and
  denies it (`permissionDecision:'deny'`) unless the account/project consent chain resolves to
  consented, naming which level refused.
  ⚠ **Fails CLOSED, not open** — the deliberate exception among this directory's guards: every
  other deny-capable hook here fails OPEN on its own internal error (a broken entry path must
  never itself block a command). A consent gate protects the opposite property — an unreadable
  or malformed settings file must never be silently read as "yes" — so both the 'unknown' branch
  of the underlying consent resolution and this hook's own top-level errors resolve to a denial.
  This does not change what any project's rules describe as policy; it makes the existing opt-in
  switch enforceable at the one place it previously had no effect.

### Added

- **`wt-label-intent-producer-hook.mjs` — a `PostToolUse` hook (matching `mcp__planka__get_board`)
  that mechanically runs `toolkit/scripts/label-intent-lens.ts` on a real board read**, instead
  of relying on the `what-next` skill's own "MANDATORY" prose line telling a model to run it.
  Measured, fresh session, 2026-07-27: that line's anti-false-verdict half held (a session
  correctly refused to claim "zero label gap" without having run the lens), but the "run it"
  half did not reliably trigger the actual invocation — a text instruction can refuse a false
  claim, it cannot make an action happen. The hook shells out to a project's own vendored
  `toolkit/node_modules/.bin/tsx` against the real script as a genuine child process, and
  parses ONLY that script's own printed summary line — it never recomputes the check itself,
  never touches a card or a label, and stays silent (no `additionalContext`) on every failure
  direction: no vendored `toolkit/`, no `tsx` binary, a timeout, unparsable output, or a
  genuinely clean board all produce nothing, never a guessed verdict or manufactured noise.
  New pure module `plugin/bin/lib/label-intent-runner.mjs` (locate `tsx` + the script, run it,
  parse its summary) is unit-tested independently of any real child process, plus an
  integration layer spawning the real hook against a fake-but-executable toolkit fixture.
  Registered in `plugin/.claude-plugin/plugin.json`'s `PostToolUse` hooks. Documented in
  `docs/public/known-issues.md` item 11, and in `plugin/skills/what-next/SKILL.md`'s Step 0,
  which now marks its own long-standing reserved caveat CLOSED for `label-intent-lens.ts`
  specifically (the sibling `card-hygiene-lens.ts` remains skill-invoked only, a named open
  follow-up).

## [0.155.0] - 2026-08-08

### Changed

- **`wt-queue-not-empty-gate-hook.mjs` is now REGISTERED as a Stop hook, alongside
  `wt-actionable-gate-hook.mjs` — resolving the register-or-retire decision the previous
  release (`0.154.0`) left open.** A side-by-side comparison of the two hooks' predicates
  refuted the "superseded" claim this file's own header used to carry: `wt-actionable-gate-hook.mjs`
  is Planka-only, only produces its snapshot from specific unfiltered board reads, requires a
  project-local `depends-on-parser.mjs`, and gives up unconditionally after `BLOCK_MAX=3`
  consecutive blocks; `wt-queue-not-empty-gate-hook.mjs` is tracker-agnostic (any adopter can
  wire a marker writer, on any tracker or none), has no give-up cap, and structurally reaches
  cases the registered hook cannot — no tracker wired, a filtered last board read, a missing
  dependency parser, or a registered-hook snapshot stale past its own give-up ceiling. Ground
  truth on this project's own disk state showed the gap open: the registered hook's snapshot
  was ~29 hours stale (past its 2h staleness window and past its 3-block give-up cap) while 58
  tracked items remained open.

  Removed the corresponding entry from `hook-registration-exclusions.mjs` (it named this as
  "NOT a deliberate exclusion — a register-or-retire decision pending", which is now resolved).
  Both hooks can refuse the same stop when both markers exist for a project — deliberate, not
  a bug, and each throttles independently; their emitted messages were already distinguishable
  before this change (`"Actionability gate: …"` vs `"open work remains, nothing running · N
  open …"`), so no message-text change was needed to tell them apart.

  New test asserts the registration directly against `plugin.json`'s `Stop` array, not merely
  the exclusions map shrinking (`hook-registration-coverage.test.ts`); updated the manifest-shape
  assertions in `actionability-gate.test.ts` and flipped `queue-not-empty-gate.test.ts`'s own
  "does NOT register" test to assert registration.

## [0.154.0] - 2026-08-08

### Added

- **A mechanical gate closes the OTHER arrow of hook registration drift: a shipped
  `plugin/bin/*-hook.mjs` script that `plugin.json` never declares.** The existing
  registration-drift checks (`wt-hook-registration-drift-hook.mjs`,
  `plugin-hook-registration-drift.test.ts`) verify that every DECLARED path resolves to a real
  file — that direction fails loudly, at load time. The opposite direction fails silently: a
  file can exist, carry its own tests and documentation, and simply never run, because nothing
  is broken. That is exactly how `wt-lesson-harvest-hook.mjs` shipped unregistered in `0.134.0`
  (fixed in `0.151.0`) and how `wt-lesson-harvest-hook.mjs`'s sibling audit found a second
  instance, `wt-queue-not-empty-gate-hook.mjs`.

  New: `hook-registration-coverage-core.mjs` derives the shipped hook set from the
  `plugin/bin/` directory (never a hand-maintained list) and compares it against the manifest's
  declared set plus a new exclusions map, `hook-registration-exclusions.mjs` — same shape as
  the existing `docs-provenance.ts` decision list, one entry per deliberately-unregistered
  script with its reason. The gate (`hook-registration-coverage.test.ts`) also refuses a STALE
  exclusion (naming a script that no longer ships) and a REDUNDANT one (naming a script that
  IS declared), so the map itself cannot silently drift from what it claims.

  Two entries are excluded today: `wt-adopt-rules-check-hook.mjs` (a deliberate deprecation
  shim, invoked directly by name rather than through the manifest) and
  `wt-queue-not-empty-gate-hook.mjs` (NOT a deliberate exclusion — a register-or-retire
  decision against `wt-actionable-gate-hook.mjs`, a second Stop hook answering an overlapping
  question, left to the maintainer rather than resolved by this gate).

## [0.153.0] - 2026-08-08

### Added

- **Two brief-quality clauses added to `wt-delegation-ladder.md`'s "Briefing an executor"
  section, ported from a private rule after they proved durable and environment-free.**
  The first: quote a task's definition of done as an unedited block in every brief — a brief
  written from the briefer's own reading, rather than the task's text, can invert a closure
  criterion, and the executor has only the brief to obey. The second: an example shown to
  illustrate a register in a brief gets pasted into the delivered artifact verbatim, because
  the executor cannot tell a demonstrated style from real content — show the shape in a form
  that would be wrong to paste instead.

## [0.152.0] - 2026-08-08

### Fixed

- **`wt-lesson-harvest-hook.mjs` is now actually registered as a Stop hook.** It shipped in
  0.134.0 with its own tests, its own crash-safety coverage, and a known-issues.md entry and
  CHANGELOG line both describing it as already firing "at each turn end" — and
  `plugin/.claude-plugin/plugin.json` never listed it under `hooks.Stop`. Nothing in the harness
  invoked it; the file existing and being tested was not the same fact as it being wired, and
  the shipped prose asserted the latter without checking it.

  Caught the same way the card that reported it was framed: `declaredHookPaths()` against the
  real manifest returned no `/bin/wt-lesson-harvest-hook.mjs` entry under `Stop`, for any event.
  A new test in `hook-registration-guards.test.ts` locks it — RED before this fix (asserted the
  entry, got the three unrelated Stop scripts back), GREEN after.

  ⚠ **Two more `*-hook.mjs` files under `plugin/bin/` are unregistered the same way** —
  `wt-adopt-rules-check-hook.mjs` is a deliberate deprecation shim (documented in its own header,
  invoked directly by name for sessions that snapshotted the old path, never through the
  manifest) and is correctly excluded. `wt-queue-not-empty-gate-hook.mjs` is not: it is actively
  maintained, documented in `known-issues.md` as a Stop hook, and absent from `plugin.json`
  exactly like this one was. Left unfixed here — it is a different mechanism from
  `wt-actionable-gate-hook.mjs` (which IS registered and may or may not supersede it), and
  deciding that needs its own card rather than riding this one's fix.

## [0.151.0] - 2026-08-08

### Added

- **Three private-machine guards ported to the shipped set, warn-only, from an inventory
  that first ruled out most private hooks as machine calibrations.** All three read as
  pure prose/shape heuristics with no machine-specific string:
  - `wt-isolated-spawn-report-path-hook.mjs` (PreToolUse on `Agent`) — warns when an
    isolated spawn's brief names an absolute write/report target that is not already
    inside a worktree, so the spawner is told BEFORE the tree gets reaped that the
    delivery will not land where it looks like it should.
  - `wt-pgrep-env-dump-guard-hook.mjs` (PreToolUse on `Bash`) — warns on a full-listing
    `pgrep`/`ps` (`-a`/`-l`/`-af`/`-ef`/`aux`/`-o args=` without a `-p` filter), which can
    dump an entire wrapped shell's exported environment into the transcript. Its flag
    matcher was hardened during the port: the original regex read any hyphenated
    argument word (`pgrep my-pattern`) as if it contained a flag — fixed to require the
    dash be preceded by whitespace or the string start.
  - `wt-propagation-reminder-hook.mjs` (PostToolUse on `Write`/`Edit`/`MultiEdit`) — asks
    the propagation question (who/when/what/shipped-twin) the moment a shipped or
    machine-tooling path is edited; deliberately silent on `<config-dir>/rules/*.md`,
    already covered by `wt-rule-edit-horizon-hook.mjs`.

  All three are journalled via the shared `recordGuardEvent()` and test-locked in BOTH
  directions (fires on the real case, silent on correct work), proven by a mutation in
  each direction on a copy outside the repo.

### Fixed

- **`capability-scout` (a shipped, `whenToUse`-advertised example workflow) failed
  immediately with `agent type 'code-scout' not found`, on both the Workflow tool and a
  minimal single-stage control run.** Its one agentType (`code-scout`) is a hand-authored
  capability-registry stand-in, resolved ONLY by `wt-observe launch` from the sidecar
  `capability-scout.capabilities.json` — the Workflow tool (Path A) has no capability-
  resolution hook, so an adopter following the workflow's own invitation to "launch it"
  through the ordinary Workflow tool met a hard, unexplained failure on first contact with
  the capability-registry example. Its `whenToUse` now states the `wt-observe launch`
  requirement as its first sentence, in REQUIRES language, instead of a plain suggestion.
  The custom agentType itself is kept — it is the point of the example — rather than
  silently swapped for a stock type, which would have removed the very mechanism the
  workflow exists to demonstrate.
- **New mechanical gate,
  `toolkit/packages/build/test/workflow-agent-resolvability.test.ts`**: every workflow
  under `toolkit/examples/*.workflow.ts` (derived from the directory, never a hardcoded
  list) is checked for a literal, hardcoded `agentType` a stock install cannot resolve.
  A workflow may deliberately require one, named in the test's own
  `JUSTIFIED_NONSTOCK_AGENT_TYPES` map with a reason (mirrors the existing
  `guard-journal-family.test.ts` justified-exclusions shape) — but only when its own
  `whenToUse` states the requirement in its first sentence, checked by the same gate. A
  survey of every shipped example confirmed `capability-scout` was the ONLY one hardcoding
  a non-stock agentType with no user opt-in; every other custom-routing knob in this repo
  (`agentTypes.review`, `agentTypes.verify`, `agentTypes.inventory`, …) is optional,
  probe-gated, and falls back to a stock Claude type by construction.

## [0.150.0] - 2026-08-08

### Added

- **`wt-missing-package-script-guard-hook.mjs` — warns when a `pnpm`/`npm run`/`yarn` command
  invokes a script that isn't defined where it will actually run.** In a workspace, running a
  workspace-root gate (`pnpm test`, `pnpm lint`) from inside a sub-package that doesn't define
  that script fails with a package-manager error and a non-zero exit — and that failure reads,
  most often right after a merge, as a real regression rather than the wrong-directory mistake
  it actually is.

  It tracks `cd`/`&&` chains across the command instead of reading the Bash tool's own reported
  cwd once, so `cd toolkit && pnpm test` resolves against `toolkit`. This tracking exists
  because an earlier, untracked version of this guard (in a private precursor) warned on that
  exact correct command within minutes of shipping — the dominant real shape, missed by a
  verification set written alongside the code it was verifying. Ships **warn-only**: it never
  refuses a command, only names the script, the directory that doesn't define it, and — when an
  ancestor package.json does — where to run it from instead.

  See `docs/public/known-issues.md` for the full contract, including what it deliberately does
  not cover.

## [0.149.0] - 2026-08-08

### Fixed

- **`--help` and `-h` now work on every operator-facing `wt-*` CLI in `plugin/bin/`, instead
  of being refused as an unknown flag.** Eighteen binaries — `wt-arc-watch.mjs`,
  `wt-autonomy-arm.mjs`, `wt-autonomy-watch.mjs`, `wt-check-commit-signatures.mjs`,
  `wt-check-observer-pairing.mjs`, `wt-command-repeat-check.mjs`, `wt-guard-journal-scan.mjs`,
  `wt-lane-activity.mjs`, `wt-lane-consent-check.mjs`, `wt-lane-probe.mjs`,
  `wt-memory-index-check.mjs`, `wt-pilot-card-reconcile.mjs`, `wt-push-scope-check.mjs`,
  `wt-quota-watch.mjs`, `wt-run-gate.mjs`, `wt-spawn-registry-scan.mjs`,
  `wt-stale-date-guard.mjs`, `wt-verdict-cap-check.mjs` — used to exit non-zero on `--help`,
  the same as any typo'd flag; a script probing one of them for availability would read that as
  "broken". They now print their own usage (most of it already existed as a header comment
  nobody saw) and exit 0, while an actually-unknown flag still refuses with a non-zero exit —
  the parser was not made permissive to get there. `wt-debug.mjs`, `wt-observe.mjs`,
  `wt-lane-consent.mjs`, `wt-lane-postdiff-check.mjs`, and `wt-service-watch.mjs` already
  behaved this way and needed no change. `wt-quota-probe.mjs` is the one deliberate exclusion —
  it takes no arguments at all. A new gate, `cli-help.test.ts`, globs `plugin/bin/*.mjs` (minus
  hooks and a named-and-justified exclusion list) so a CLI added later ships this by
  construction, not by remembering to add it.

## [0.148.0] - 2026-08-08

### Fixed

- **`wt-autonomy-arm.mjs --status` no longer says `armed` about a mandate the watcher has
  already refused to fire on.** 0.147.0 keyed the mandate marker on the project so a restart
  can inherit it, but shipped the freshness check TWICE — once in the watcher's own poll and
  banner, once in `--status`'s own report. They drifted immediately: given the same 9-hour-old
  marker at the same instant, the watcher correctly printed `mandate=stale(540min) · CANNOT
  FIRE`, while `--status` still printed `AUTONOMY MANDATE: armed`, because it only ever checked
  whether the file existed, never its age. A person asking "do I still have a mandate?" got a
  confident, wrong answer at the one moment they thought to check. Both readouts now call one
  shared classifier (`plugin/bin/lib/autonomy-mandate.mjs`), so there is no second copy left to
  disagree. `--status` reports exactly one of three states, each with its own exit code: `0`
  armed and live, `3` present but **expired** — past the freshness window, will not fire, named
  with its age and told to re-arm — and `1` no marker at all. `3` is new and distinct from `1`
  on purpose: "no mandate" and "a mandate that will not fire" are different facts a caller may
  need to branch on differently.

## [0.147.0] - 2026-08-08

### Fixed

- **A restart no longer kills your autonomy mandate.** `wt-autonomy-arm.mjs` used to key its
  marker on `CLAUDE_CODE_SESSION_ID` — a restart mints a new session id, so the marker the old
  session wrote became permanently unreachable, and `wt-autonomy-watch.mjs` read
  `mandate=absent` for a session that still believed it held one. Silent, and it never
  recovered on its own; the reported case was three restarts in one day, each one needing a
  manual re-arm nobody remembered to do. The marker is now keyed on the **project**, not the
  session: a restarted session inherits whatever mandate is still fresh for that project, with
  no gesture required. Inheritance is bounded by an 8-hour freshness window
  (`WT_AUTONOMY_WATCH_MANDATE_FRESHNESS_MINUTES`), read from the marker's own timestamp rather
  than its file mtime, so a mandate declared this afternoon does not still count tonight — and
  when a session picks up a mandate it did not itself declare, the wake and the arming banner
  both say so explicitly (`mandate=present(inherited)`, `inherited from session <id>, mandate
  declared NNmin ago`), rather than waking anyone silently. `wt-autonomy-arm.mjs` gained a
  `--project <dir>` option (defaults to `cwd`) to target a project explicitly.

## [0.146.0] - 2026-08-08

### Fixed

- **A STALE span could look complete while quietly skipping most of what actually shipped —
  the span now says so.** 0.145.0's changelog span (below) guarded only the file's own
  boundary: whether the installed version predated the OLDEST heading in the whole file. That
  misses the sharper case: this repo's own changelog has a real, permanent gap INSIDE its
  recorded span, not only at its edge — 61 of the minor versions between 0.68 and 0.144 never
  got a `## [x.y.z]` heading (a mechanical gate now forces every new release to carry one, but
  history is what it is). Measured: a stale copy at v0.70.0 got a confident, well-formatted
  17-entry span presented as the record for a range that actually spans roughly 75 versions of
  movement — a partial span dressed as a complete one, which is worse than an empty span
  because it doesn't even look suspicious. Every recorded span now reports its own coverage,
  computed only from the two requested versions — never from the file's oldest or newest
  heading, which is exactly the comparison that missed this: `COVERAGE: complete` when every
  version between them has an entry, `COVERAGE: INCOMPLETE — approx. N version(s) … have NO
  changelog entry at all` when some don't, `null` when the two versions don't share a major
  (the arithmetic doesn't apply across a major bump, and this reports "cannot determine" rather
  than guess).

## [0.145.0] - 2026-08-08

### Added

- **A session on a project with a STALE adopted rule now sees what it actually missed, not
  just that it missed something.** `adopt --check` used to report `STALE (installed v0.112.0
  < v0.125.2)` and stop there — a version number moved, nothing said what changed, and a
  session with no way to weigh the delta rationally ignores it, which is how a stale copy
  stays stale. It now prints the real `plugin/CHANGELOG.md` entries for that exact span,
  newest first, so a session reading "0.127.0 ships an always-on autonomy watcher" can decide
  for itself: *I have a hand-rolled equivalent at project level — I can adopt this and delete
  mine.* Capped at 10 entries with an explicit omitted-count on a very large span, so the
  section stays readable without ever dropping a count silently. Report-only: it never writes
  or acts, and every other `--check`/`--install` status (ABSENT, UP-TO-DATE, EDITED, …) is
  unchanged. Pure logic lives in `plugin/skills/adopt/scripts/changelog-span.mjs`, with a
  byte-identical inlined copy in `install.mjs` itself (which must stay a single relocatable
  script — its own tests copy it alone into a synthetic plugin root) kept honest by a
  drift-lock test rather than an import.

## [0.144.0] - 2026-08-07

### Added

- `wt-lane-activity.mjs`: a read-only sibling to `wt-lane-probe.mjs` that answers "what is
  this GPT lane actually DOING", not just "is something running on it". `wt-lane-probe.mjs`
  proves WHERE a lane is running (cwd attribution); this reads the two sources it never
  touches — the opencode CLI's own log (names the current sub-task from the latest matching
  line) and its local SQLite session store, opened read-only (running token total + model).
  A stall verdict is emitted only when the process is alive AND both sources independently
  agree nothing moved for the stall window; either source being unreadable, or the two
  disagreeing, reports `unknown` rather than guessing — a single-source stall check inverts
  instead of degrading (measured on a live lane: the store's newest row said `finish:stop`
  26 minutes earlier while the process had been alive 29 and the log showed live sub-agent
  activity — database alone would have called it stuck, elapsed time alone would have called
  it healthy). Every field is a measurement or an explicit `unavailable`/`unknown` reason,
  never a zero standing in for "could not read". Data-dir resolution is Linux-only by
  default (XDG data dir) — macOS/Windows report `dataDirSupported:false` explicitly rather
  than a guessed path; `--data-dir`/`OPENCODE_DATA_DIR` overrides it. `node:sqlite` (Node
  ≥22.5) degrades to a stated `storeReadable:false` reason on this plugin's Node ≥20 floor,
  never a crash. Pilot orchestrator docs (`plugin/agent-templates/pilot-orchestrator.md`)
  point operators to it right after `wt-lane-probe.mjs`.

## [0.143.0] - 2026-08-07

### Added

- `wt-guard-recurrence-hook.mjs`: a SessionStart surface that turns the guard journal's
  recorded firing COUNT into something a session meets unasked. `wt-guard-journal-scan.mjs`
  could already answer "has this guard recurred", but nothing invoked it — a counter nobody
  reads is not a trigger. This hook reuses the scan CLI's parser (now extracted to
  `plugin/bin/lib/guard-journal-read.mjs`, shared by both readers) and speaks only when the
  same guard's firings for the same "reason" (its own `class`, or one shared `(unclassed)`
  bucket per guard) cross the durable-fix rule's own threshold — more than twice in one week.
  It names the count and the guard, never an instruction to reflect, carries the journal's own
  two bounds every time it speaks (event count ≠ confirmed-defect count; only guards wired to
  the journal are counted), and is silent on the common path and on any read failure (missing
  or unreadable journal directory, malformed line, unrecognised record shape) — never an error.

## [0.142.0] - 2026-08-07

### Changed

- `wt-durable-fix-at-the-right-level`: the "mechanise on sight" trigger is now a COUNT, not a
  judgement. The former test — *could a hook/gate/test/check make this impossible to repeat?* —
  was evaluated mid-task by whoever had just worked around the problem, which is the same
  unenforceable shape the ladder forbids in an escalation clause. It now reads: the same guard
  firing for the same reason more than twice in one week means mechanise what it guards, or fix
  the guard.
- The rule now states its own bound explicitly: a count covers RECIDIVISM only, and the first
  occurrence of a class is invisible to it.

## [0.141.1] - 2026-08-07

### Fixed

- **The guard journal shipped in 0.141.0 was polluting its own test suite's real journal.**
  17 of the 19 `toolkit/packages/build/test/*.test.ts` files that spawn a real
  `plugin/bin/*guard*.mjs` process never redirected `WT_GUARD_JOURNAL_DIR`, so every
  `pnpm test` run wrote real records into the operator's own
  `~/.local/state/wt-guard-journal/` (measured: 670 junk records, in bursts of 64, from one
  run). Fixed with two layers rather than 17 edits: a vitest `setupFiles` module
  (`toolkit/test-support/guard-journal-isolation.setup.ts`) makes the redirect the DEFAULT
  for every test worker, so every existing call site that inherits `process.env` (the
  pattern all of them use) is fixed without being touched; a `globalSetup` module
  (`toolkit/test-support/guard-journal-isolation.global-setup.ts`) snapshots the real
  journal directory before and after the whole run and fails the suite loudly if it
  changed, so a future test that bypasses the redirect (e.g. constructs its own `env: {}`)
  cannot silently reintroduce the leak. A full `pnpm test` run now leaves the real journal
  location byte-for-byte unchanged (verified: identical file list and MD5 before/after).


### Added

- **A shared, durable guard-refusal/warning journal, and its read CLI.** Sixteen of the
  eighteen `plugin/bin/*guard*.mjs` guards now call one shared helper,
  `plugin/bin/lib/guard-journal.mjs`, the moment they decide to block or warn — an
  append-only NDJSON line per event, rotated one file per ISO-8601 week under
  `~/.local/state/wt-guard-journal/`. The insight "this recurring defect deserves a
  mechanism" is a judgement call and cannot itself be mechanised; repetition can — this
  turns "I think this happened before" into a number a new read CLI,
  `wt-guard-journal-scan.mjs`, can print per guard for the current week. The write is
  fail-open by construction (same posture as `writeFailOpenTrace()`): every failure mode
  is swallowed inside `recordGuardEvent()`, proven by a test that points the journal at an
  uncreatable directory and asserts the guard's own decision output is unchanged. Two
  files are deliberately not wired — `wt-outbound-guard-hook.mjs` (its own durable
  registry answers a different question) and `wt-stale-date-guard.mjs` (a report CLI, not
  a hook) — named with reasons in a family test that globs `plugin/bin/*guard*.mjs` itself,
  so a future guard shipped without instrumentation fails the suite rather than going
  unnoticed.

### Added

- **Three shell-trap guards ported from private machine-local hooks into the shipped
  plugin, all PreToolUse on Bash, all warn-only.** Every one of these is a property of a
  common shell/tool combination, not of any one machine — every adopter meets it
  unguarded.

  - **`wt-pipestatus-bash-only-guard-hook.mjs`** — warns on a bare `PIPESTATUS` reference:
    bash-only, expands EMPTY with no error under zsh (a piped gate's exit code then reads
    as nothing). Measured against 163 distinct real commands referencing `PIPESTATUS`
    across every session transcript on this machine: 163/163 fired. The guard cannot
    distinguish a genuine reference from prose merely discussing the trap, the same known
    false-positive family as the sibling guards here — ships warn-only.
  - **`wt-find-newermt-format-guard-hook.mjs`** — warns when a `find … -newermt <arg>`
    argument is not ISO-8601: some `find` builds accept only ISO-8601 there, reject a
    natural-language date on stderr, and a swallowed/piped stderr then reads as "no recent
    files" instead of "the date format was rejected". Measured against 555 distinct real
    `find … -newermt` commands: 256 fired, dominated by genuine natural-language/relative
    forms plus a residual class of bare shell-variable arguments the guard cannot evaluate
    — an intentionally conservative posture. Ships warn-only.
  - **`wt-git-commit-backtick-guard-hook.mjs`** — warns on an unescaped backtick inside a
    double-quoted `git commit`/`tag`/`notes` `-m`/`--message` argument: inside double
    quotes a backtick pair IS command substitution, silently splicing empty output into
    the stored message with no error. Measured against 466 distinct real candidates: a
    first pass without heredoc-awareness fired on 16/466, and reading all 16 showed 12
    were the `-m "$(cat <<'EOF' … EOF)"` heredoc-in-command-substitution form — this
    project's own dominant commit convention, where the backtick sits inside a
    quoted-delimiter heredoc body the shell never expands (75% false-positive rate on the
    fired set). Fixed by stripping heredoc bodies before matching, the same technique
    `wt-unquoted-tool-glob-guard-hook.mjs` already uses; re-measured: 4/4 fired, all 4
    genuine, 0 false positives. Ships warn-only (4 true positives over 466 candidates is
    real signal, far short of the scale this repo requires before a guard denies).

  All three registered in `plugin/.claude-plugin/plugin.json`, documented under "Shipped
  Hooks, Guards & Monitors" in `docs/public/known-issues.md`, mapped in
  `toolkit/examples/docs-provenance.ts` (both the shipped-hooks doc-surface entry and the
  per-script mapped list), and covered by a synthetic crash-safety payload each in
  `plugin-hook-crash-safety.test.ts`.

## [0.139.0] - 2026-08-07

### Added

- **`wt-main-guard-hook.mjs` — guards the MAIN session against a set of irreversible Bash
  actions, mirroring `wt-pilot-guard-hook.mjs` for the one actor that guard deliberately
  no-ops on.** `wt-pilot-guard-hook.mjs` guards every subagent but skips any call with no
  `agent_id`, i.e. the main session itself — on the theory that the main session is the
  arbiter that already holds the gate. That was aspirational, not mechanical: nothing
  actually executed when the main session ran `npm publish`, a force-push, a remote branch
  deletion, or a catastrophic `rm -rf` — only prose rules did.

  **Posture is a measured split, not one verdict for the whole guard.** Four classes ship
  blocking (`permissionDecision: 'deny'`): publish, force-push, remote branch deletion, and
  `rm -rf` on the filesystem root or the home directory. Measured against 2,788 distinct real
  Bash commands drawn from every session transcript on this machine: publish 16/16, force-push
  13/13, remote branch deletion 4/4 — 0 false positives across all three; root/home `rm -rf` had
  zero occurrences in the sample and stays blocking structurally (no legitimate use exists).

  Two classes matched the same trigger shapes and measured the opposite way, so they ship
  journal-only instead (allowed, logged, never denied): `rm -rf` on a git repository root was
  10/10 false positives — every match was a disposable clone or a worktree purge about to be
  recreated; `rm -rf` on an unresolvable target (`"$VAR"`, a glob) was 319 candidates, sampled
  and found to be `rm -rf "$VAR"` where `$VAR` was bound earlier in the same multi-line command
  to a scratch path this segment-local classifier cannot see. Both stay detected and journaled
  to `~/.local/state/wt-main-guard/journal.jsonl`, so the gap is visible rather than silent.

  A `git merge` integrating a branch INTO `main`/`master` while on `main`/`master` — the
  opposite direction from what the pilot guard blocks — is journal-only by design, legitimate
  for the arbiter, recorded for traceability. Denials carry a one-time, file-based escape hatch
  (`~/.local/state/wt-main-guard/allow-once.json`, byte-exact match, single-use). See
  `docs/public/known-issues.md` for the full per-class breakdown.

## [0.138.0] - 2026-08-07

### Added

- **`wt-merge-chain-guard-hook.mjs` — warns when a `git merge` is chained with what verifies it.**
  A merge can do nothing — `Already up to date` when run from the wrong tree, or an abort — and the
  commands after it then run on the **unmerged** tree and return 0. Three gates green, three honest
  exit codes, certifying a subject nobody intended to certify.

  ⚠ The exit code cannot detect this, and that is the point: it belonged to the gate, the gate
  genuinely passed, and it answered a question about the wrong **subject**.

  A shipped rule already stated the invariant. Adopters have had that rule for weeks with nothing
  enforcing it — this is the rung below a rule, and the reason the hook exists.

  **Warn-only, and measurement is why rather than caution.** 1,140 real `git merge` commands were
  replayed from every session transcript on this machine — 21,503 files, 172,497 Bash calls scanned
  — against the guard's own executable. 376 matched, and the large majority are the *safe* pattern:
  capture the merge's own exit code or log, then inspect it. A literal "anything after a merge"
  predicate cannot tell that apart from the blind chain, so it stays far short of the 197/0 bar the
  sibling glob guard cleared before earning a deny.

  That replay also found a defect reading had not: a bare word boundary after `merge` matched
  `git merge-base`, `merge-tree` and `merge-file`. It was present in a version that looked correct
  on inspection.

  ⚠ **It covers the CHAINED shape only.** A merge run from the wrong tree — the variant that
  actually recurred four times the day this shipped — is a sibling defect this does not catch, and
  its silence there must not be read as coverage.

## [0.137.0] - 2026-08-07

### Added

- **`wt-var-colon-modifier-guard-hook.mjs` — warns when a colon follows an unbraced parameter
  name.** In zsh that starts a *modifier*, not concatenation: `git show "$s:src/file.ts"` fails with
  `bad substitution`, and the empty result reads as "not found" rather than as an error. Other
  letters mutate the value silently instead of erroring.

  **Two measurements ship in its header, not one**, because the first is what makes the second
  credible. Over 125 distinct commands from real history, each fed to the guard's own executable: an
  ad-hoc 34-letter set gave 22 warnings of which 6 were genuine — **27% precision**. Narrowed to the
  13 letters `man zshexpn` documents, warnings fell to 6, **all 6 genuine**.

  ⚠ **Warn-only despite 100% on that sample**, and the reason ships with it: narrowing raised
  precision without raising recall. An unrecognised letter after the colon does not reliably fall
  back to literal — zsh's parser can skip it and try the next character — and it cannot see inside a
  command substitution. The blocking bar here is the sibling glob guard's 197/0 over 82,015
  commands; this does not clear it and does not pretend to.

  Its exclusions came from measurement rather than design: quoted-delimiter heredocs and
  single-quoted spans — including ones containing nested double quotes, found in a real PowerShell
  invocation — were producing false positives on commit messages that merely *described* the trap.
  An unquoted heredoc delimiter does expand and is still matched; a test pins that, because
  inverting it would silence the guard on a real case.

## [0.136.0] - 2026-08-07

### Fixed

- **The memory-index probe now names what it did NOT verify, on the green path too.** It reported
  `0 unreachable, 0 dangling`, and a session read that as *"the index is fine"*. That is not what
  was checked.

  **Reachable** answers *does a path exist from the index to this fact*. The question that decides
  recall is *would a session know to take that path*. Those are different, and the gap is invisible
  from the probe's side — it prints healthy on precisely the defect it appears to cover. A real
  store sat at two index lines with zero unreachable, green on every run, while one of those lines
  fronted a 103 KB note covering fifteen subjects and naming three of them.

  The probe now states on every run, clean ones included, that it verified reachability and the
  size ceilings and did **not** verify discoverability. On the green path specifically: a bound
  named only in the failure branch is a bound nobody reads, and the whole defect is that a clean
  run reads as full coverage.

  ⚠ **No new metric, and that is a measured decision rather than a scope cut.** All 13 hubs in this
  project's own store under-describe their contents, 6% to 57%, none above 60%. A check firing on
  13 of 13 flags nothing — it is noise that gets switched off and takes any real case with it. The
  condition is normal, not exceptional, which is what makes the honest-wording fix the right one.

  Reported by a session on another project whose store passed both checks continuously while being
  unusable. Worth noting which instrument caught it: the fidelity-checker's routing test, which runs
  only when spawned. The probe, which runs on a hook continuously, is the one with the blind spot.

## [0.135.0] - 2026-08-07

### Added

- **`wt-unquoted-tool-glob-guard-hook.mjs` — ships BLOCKING, which no other new guard does, because
  this one was measured first.** In zsh an unquoted glob passed as a *tool option value* fails two
  ways and **both look like a clean result**: with no match zsh aborts the command before any
  redirection, so nothing runs and the empty output reads as "no hits" or "the feature is absent";
  with a match it expands against the current directory, so `--include=*.ts` silently becomes
  `--include=app.ts` and the search covers one file instead of a tree.

  The failure does not look like a failure. It looks like a finding.

  Measured on material it did not choose: 5,193 session transcripts, 82,015 Bash commands, 206
  distinct after dedup, each fed to the guard's own executable as a real PreToolUse payload —
  **197 true positives, 0 false positives**, 9 correct silences from its heredoc and prose
  exclusions. Those figures are in the file's header so the next reader inherits the evidence
  rather than the conclusion.

  What makes blocking safe is the narrowness of the population, and it is checkable in two regexes:
  only `--include`/`--exclude`/`--include-dir`/`--exclude-dir` and
  `-name`/`-iname`/`-path`/`-ipath`/`-wholename`. An ordinary argument glob (`ls *.ts`,
  `for f in *.md`) cannot match either — and that form is normally correct, so flagging it is
  exactly the false-positive class that gets a guard switched off.

  ⚠ Its non-coverage ships with it, so its silence is not read as coverage: a bare unquoted glob as
  an ordinary argument is deliberately not flagged, and it says nothing about the sibling zsh traps
  — unquoted word-splitting, or `$var:path` read as a parameter modifier.

  Filed as a ticket by a session on another project, which also ran the measurement and rejected the
  tempting shell-level alternative: `unsetopt nomatch` closes the abort half and leaves the
  expansion half, turning a loud failure into a silent wrong answer.

## [0.134.0] - 2026-08-07

### Added

- **`wt-lesson-harvest-hook.mjs` — the lesson harvest now fires by itself.** The extraction already
  shipped as a skill, and a rule already named the script and said when to run it. Neither fired:
  measured here, **0 skill invocations out of 37** came from description matching alone, and the
  rule that names the script records its own failure rate — eight reports carrying three to six
  lessons each, three harvested by hand, the rest never read again.

  Improving the description could not have fixed that: description matching is probabilistic and
  its non-firing is silent, so a better description raises a probability rather than creating a
  trigger. Naming it in a rule had already been tried — that is rung two, auto-loaded and still
  skippable. This is the first rung: something that executes.

  What makes it hook-shaped rather than another instruction is that its trigger needs no judgment —
  a report file exists and is newer than the last run.

  ⚠ **It only surfaces.** It never writes to a knowledge base; that stays with the single session
  integrating the card, which is the constraint the extractor was built around. It names report
  paths and counts rather than lesson text, because a Stop hook's output reaches the human too.

  ⚠ **Honest scope, and the uncovered half is the larger one**: this covers lessons that reached a
  REPORT. A correction arriving mid-conversation has none, and three of the most useful facts of one
  measured night belonged to no card at all.

## [0.133.0] - 2026-08-07

### Fixed

- **The watchdog templates pointed at a file only the maintainer's machine has.** Both instructed
  the observer to read `~/.claude/rules/delegation-lanes.md`, which no adopter possesses. It
  INVERTED rather than failed: the clause exists because observers once flagged a legitimate direct
  CLI invocation by citing a stale paraphrase instead of the live rule, so the fix was "read the
  source, never quote it". For an adopter the pointer resolved to nothing, so the instruction did
  nothing and the observer fell back on the paraphrase — exactly the failure it was written to
  prevent. It worked here, which is why nobody saw it.

  They now point at `wt-delegation-ladder.md`, which adopters receive and which already carries the
  same distinction as its fourth prohibition — including the half that matters most: a direct
  invocation is not the prohibited shape, because invocation is its own provenance. One source of
  truth, one pointer change. The remaining `DD/MM` provenance stamps went in the same pass.

  The durable half is a check refusing any shipped agent template that references a home-anchored
  path, proven RED by adding one. Detection was never the problem — the pointer was plainly
  visible to anyone reading the file — so the fix that matters is the one that fires with nobody
  looking.

## [0.132.0] - 2026-08-07

### Added

- **`wt-autonomy-arm.mjs` — the mandate the autonomy watcher refuses to run without can now be
  declared with a shipped command.** Until now the watcher could name what was missing and no
  adopter had any way to supply it: `mandate=absent` with nothing in the plugin able to write that
  marker. A diagnosis with no remedy.

  Run it to arm, `--disarm` to withdraw, `--status` to report. The exit code carries the verdict so
  a caller need not parse prose. It refuses to guess a session id rather than write a marker
  nothing will ever read.

  ⚠ **It is deliberately not a hook.** A hook stamping the marker at session start would declare a
  mandate for every session whether or not anyone wanted one, reintroducing exactly the noise the
  watcher's gate exists to prevent. Declaring a mandate is an act; this is the act. The marker is
  per session and does not survive a restart — stated rather than worked around, because a mandate
  silently inherited by a later session could keep waking somebody after the intent behind it had
  expired.

### Changed

- **The autonomy watcher's banner now names what supplies each missing precondition**, not just
  which one is missing: the arming command for an absent mandate, the queue-snapshot hook for an
  absent or stale snapshot. Naming the gap without naming its remedy moves a reader from "I cannot
  tell whether this works" to "I know it is broken and not what to do" — better, and still short of
  actionable.

  Raised by a session on another project, which read the 0.130.0 banner, went looking for the tool
  that would arm it, and found none.

## [0.131.0] - 2026-08-07

### Changed

- **The four pilot agent definitions are rewritten in a telegraphic register — 11% smaller, with
  every content unit accounted for.** These files are read by an agent under pressure that must act
  correctly on the first read, so the gain came from STRUCTURE, not from shortening words: prose
  describing a set of cases and their outcomes became tables, state-transition explanations became
  imperative sequences, and duplicated incident explanations collapsed into one causal chain.

  The largest single reduction, `pilot-watchdog.md` at 51%, is one prose list of tells becoming a
  seven-row evidence table. Its warning markers, headings and list items are unchanged in number,
  and the wrapper-versus-direct-invocation nuance survives intact, including the clause that tells
  an observer to stay silent when its digest cannot distinguish the two.

  ⚠ **Abbreviation was tried and rejected.** An intermediate attempt reached 5% by substituting
  symbols for words (`+`, `w/`, `w/o`). That buys bytes by making each sentence slower to parse,
  which is the opposite of what these files are for.

  Four content locks in the test suite — assertions that a specific normative clause is still
  present and still says what it said — caught an earlier attempt that had rephrased them. They are
  the reason this rewrite can be trusted to have preserved meaning rather than merely counted units.

## [0.130.0] - 2026-08-07

### Fixed

- **`autonomy-watch` now says whether it can actually fire.** It had the exact defect it exists to
  remove elsewhere: an unarmed watcher and a watcher with nothing to report produced the identical
  observation — nothing. A session could not tell "running and quiet because all is well" from
  "running and structurally unable to ever fire here", and the second is the common case: the
  monitor needs a mandate marker the session must write and a queue snapshot the stop gate must
  have written, and both are absent by default.

  It now writes one line at arming, on the same stream as its wakes, naming the idle threshold, the
  poll interval, and the LIVE state of both preconditions — plus `CANNOT FIRE` when either is
  missing. The line prints in every session including ordinary interactive ones with no mandate,
  which is deliberate: `mandate=absent` is precisely the reading worth seeing, and a banner
  suppressed in that case would be silent in the only situation it exists for.

  `absent`, `unreadable` and `stale` are reported as three distinct states rather than collapsed,
  because they call for three different actions — write a snapshot, fix a malformed one, refresh an
  old one. Freshness is read from the snapshot's own `at` field, the same way the polling code reads
  it, never from file mtime: a banner that judged freshness differently from the code it describes
  would announce `fresh` about a snapshot the watcher itself treats as stale, and a banner that lies
  about why the watcher is quiet is worse than no banner.

  Reported by a session on another project, which went looking for the monitor on disk, found it
  running, and could not determine from any output whether it had ever been able to do anything.

## [0.129.0] - 2026-08-07

### Added

- **`adopt --set autonomy` — a project can now adopt an autonomy mandate the same way it adopts
  the rules.** The new `plugin/autonomy/AUTONOMY.md` is a project-agnostic template: it names no
  tracker product, no board, no path and no per-machine quirk, and where a project must supply its
  own facts — what may leave the machine, which branch is protected — it asks for them by name
  rather than assuming any one setup's.

  Its purpose is structural rather than documentary. An autonomy mandate written into a `/loop`
  prompt is authored once and is stale within the hour; written into a FILE the wake re-reads, the
  instruction that matters most — re-arm the wakeup as the last action of the turn — is read at the
  moment it must be executed. The adopted copy carries the same versioned banner and content
  fingerprint as the rules set, so a stale copy is detectable after a plugin bump and a locally
  edited one is never overwritten without `--force`.

### Changed

- **The adopt engine derives its set list instead of repeating it.** `--set all`, the unknown-set
  error, the `--dir` rejection and the "these other sets exist too" advisory all read from the
  `SETS` map, so a future set needs none of those five edits. The advisory in particular was
  written for exactly two sets and would have been wrong in every branch with three; it now names
  the untouched sets with correct grammar for one, two or more.

  `renderItem`'s banner choice is inverted rather than extended — plain-markdown prepend is now the
  default any new kind receives, instead of silently falling into the frontmatter-aware path meant
  for agent definitions. Behaviour for the `rules` and `agents` sets is unchanged.

## [0.128.0] - 2026-08-07

### Fixed

- **The delegated-arc watcher now says WHOSE delegate it is alarming about.** Two of its sweeps
  had different scopes and only one was project-scoped: transcript staleness reads this project's
  sessions, while the liveness sweeps read `~/.local/state/wt-liveness`, which every project on
  the machine shares. A session was therefore woken by a `WAITING-ON-SPAWNER` line for a delegate
  belonging to a different project, with nothing in the line to say so and nothing it could do
  about it. Emissions now carry `(foreign to this project)` when the record's agent id is not
  among the watcher's own transcripts, and `(project unknown)` for a record that declares no
  correlation key at all — those being different states, not two shades of one.

  It **labels rather than filters**, deliberately: `lib/liveness.mjs` must never suppress a real
  stall because a side input could not be checked, and liveness records carry no project field,
  so a filter would silently drop exactly the records that lack one. The emission count is
  unchanged and a test asserts it, so the label can never quietly become a filter.

  The identifier set is derived only when the transcript baseline is replaced, never per poll —
  measured at ~710 ms for 1606 transcript metadata parses on a real project, which a 60-second
  poll loop would otherwise pay to recompute an identical answer.

## [0.67.0] - 2026-08-03

### Added

- **`wt-lane-probe.mjs` — verify that a delegate's work is really being routed to its executor
  lane WHILE it runs, instead of asking the delegate afterwards.** It reads the working directory
  of each live lane process and matches it against the worktrees of the delegates currently
  running. A statement in a report is the testimony of the party under check; a live process's
  cwd is an execution trace that party does not write. Keep BOTH: they fail differently — an
  in-flight sweep sees nothing if it lands between two invocations, a report-time check sees
  nothing if the report is wrong. The orchestrator definition calls it and archives the result.
  ⚠ A cwd proves work is happening in a tree; it does **not** prove the delegate that owns the
  tree is alive — a dead delegate leaves its lane running.

- **`lesson-harvest` skill — find a closure report's own lessons section, mechanically.** Every
  delegate closure report already carries one; nobody was harvesting them. Measured on one
  night's eight reports: **3 to 6 reusable lessons each**, of which three were harvested by hand.
  ⚠ It DETECTS and EXTRACTS; it never writes to a knowledge base — that stays with whatever
  single writer owns it. And it distinguishes "no section at all" (a malformed report — read it
  yourself) from "the section says none" (a decided, empty value): a silence is not a declared
  absence.

- **`stale-card-sweep` skill + `toolkit/scripts/stale-card-sweep.ts` — the ADD-side symmetric of
  the reversal sweep.** When something is REMOVED, sweeping what still cites it is already
  standard practice. When something is ADDED, nothing sweeps what still ASKED for it — so a
  tracked item stays open after a sibling's implementation already covered it, and someone
  redoes the work. Measured cost of its absence, on the night it was built: a delegate spawned
  on an already-shipped item, returning an empty branch.
  ⚠ Two staged layers, deliberately: the mechanical one shortlists by the closing diff's changed
  files (words fail — the same idea gets written five different ways and a keyword search returns
  a zero that reads as "does not exist"); the judgment layer decides. **Below ~200 open items the
  tool tells you to read them all instead** — reading everything cannot miss a reformulation, a
  filter can. The filter is a degradation accepted for volume, never an improvement.

### Changed

- **`wt-delegation-ladder.md` gains three harness facts that were nowhere in the shipped set**,
  each of which produces a silent false negative — you conclude a delegate is dead when it is not.
  The addressing contract (short name is the normal route and keeps working after completion; the
  raw id is the fallback); **a resumed delegate is invisible in the interactive agent list**,
  which is what makes the failure expensive; and **a delegate's transcript is a different file
  from the session's own** — a freshness watcher armed on the session file measures the SESSION's
  writes, so it reports "active" for as long as the session keeps talking. It can never fire, and
  its silence is indistinguishable from a healthy delegate. Plus the naming/observer trade-off
  stated as a three-way choice rather than a prescription.

- **`wt-checkpoint-and-compaction.md`: a resource limit is a door, not a loss.** Do not stop
  early to avoid being cut off — with durable state an interrupted arc resumes, while budget left
  unspent inside a window is gone. The tell is a sentence forming in your own reasoning ("I won't
  start anything else, there's only N% left"), and the question at that moment is not "can I
  finish?" but "is there budget left to spend?". Stated for the single-account case explicitly,
  because that is the objection that would make an adopter dismiss it: what makes the cut harmless
  is the durability of the work, never a spare budget.

## [0.66.0] - 2026-08-02

### Added

- **`wt-stale-date-guard.mjs` — flags an operational deadline in markdown prose once it has
  passed, without flagging the far more common dated FACT that never expires.** The motivating
  case: a rule carried "the next usable account is <date>" for four days past that date, read as
  current the whole time, because a rule file is a snapshot with no expiry mechanism — a past
  date reads exactly like a future one.
  The hard part is not the arithmetic, it is the classification: on one real 27-file corpus, **54
  of 54** dates were provenance ("measured on …", "(name, DD/MM)"). A guard that cannot tell them
  apart emits 54 false alarms on its first run and gets disabled within the week. Three keyword
  tiers, checked in priority order — **acknowledged-past** ("l'échéance est passée", "no longer",
  "discontinued") wins over **deadline** ("jusqu'au", "valid until") wins over **provenance** —
  with the window bounded to the sentence rather than a flat character radius. A date matching
  none of the three is reported as UNKNOWN, never silently dropped and never silently treated as
  a deadline.
  ⚠ **Honest scope:** zero unknowns on the corpus it was tuned against is not evidence of
  generalisation, and one provenance marker was added narrowly to close the last case on that
  corpus. On prose it has not seen, UNKNOWN is the intended output, not a metric to drive to
  zero. Standalone CLI — not wired into any hook or CI.

- **A mechanical guard against private tracker identifiers on the shipped surface.** It walks
  `plugin/`, `docs/public/` and the README on every run rather than checking a list of known
  files, so a file nobody thought of is covered by construction.

### Fixed

- **40 private tracker identifiers removed from the shipped surface**, replaced by what they
  referred to rather than deleted — provenance mentions went UP (542 → 551), which is the control
  separating a rewrite from an erasure. A reader outside the machine that hosts the board could
  not resolve `card #<id>`; it was a bare identifier with no referent. Three of the forty lived in
  byte-identity-mirrored artifacts and were fixed at their true source, not in the copies.

## [0.65.0] - 2026-08-02

### Fixed

- **`wt-arc-watch` no longer reports a cleanly-finished agent as stale.** Its "has this agent
  stopped?" check anchored on the transcript's last record, but a PAIRED observer (the
  `observer:` watchdog) writes its own `{type:"observer-ref"}` heartbeats into that same
  transcript file, on its own polling cadence. Those records carry no `uuid`, `parentUuid`,
  `role` or `message` — they are not part of the turn chain at all — yet they moved the anchor
  forward by up to 46 seconds, pushing a genuine stop record outside the acceptance window.
  Measured across one session's 105 stop-matched agents: **all 51** whose naive gap fell in the
  5.89s–46.3s band had an `observer-ref` as their literal last line, and **all 51** fell back
  inside the existing 1000 ms tolerance once those are excluded. Zero exceptions.
  ⚠ **The tolerance constant is unchanged, deliberately.** Re-deriving a larger one would have
  spanned the same 1–46 s range and silently masked genuine mid-turn deaths, with no way left to
  tell the two apart — the failure this module's own header warns against. The anchor now takes
  the **maximum over non-observer-ref records** rather than walking back from the end, so an
  interleaved heartbeat cannot hide a genuinely later turn either.
  ⚠ **Known scope:** locked by tests against real captured record shapes and proven red before
  green, but **not yet observed in production** — the running watcher is the previously published
  build. The both-directions check after adoption: a cleanly-finished agent must stop producing
  `STALE`, and an agent that died mid-turn must still produce it.

- **`--audit-overlap` names the direction of every divergence.** A `DRIFT` line used to read
  `(missing)` without saying which side it was missing FROM, leaving the reader to supply the
  half that decides what to do. Each per-line entry now reads `(missing from shipped template)`
  or `(missing from project copy)`, and the summary adds a direction breakdown alongside the
  existing `drift` count. Verdicts and exit codes are byte-identical to the previous build on the
  same input — only what the audit SAYS changed, never what it decides.

## [0.64.0] - 2026-08-02

### Added

- **`wt-check-observer-pairing.mjs` accepts `--agent-id`** and correlates by the raw agent id
  first, falling back to `--name` only when no id is given. `--name` is now optional. This
  closes the coverage limitation disclosed in 0.63.0: an **anonymously spawned** agent has no
  name to match on, and anonymous is precisely the mode a lane-delegating agent must use —
  harness-managed `isolation` deletes a worktree whose agent has yielded to an external
  executor, so that agent's tree is empty at the exact moment the reaper looks at it. Every
  verdict now carries a `matchedBy` field (`id` or `name`) so a reader can see what the result
  rests on rather than inferring it.

### Fixed

- **The pairing check no longer returns `unknown` for the majority of real spawns.** It gated
  its mtime-correlation branch on `taskKind === 'async'`, a value the harness does not appear
  to write: across every `.meta.json` on one machine (1687 files), 546 carried
  `in_process_teammate`, **zero** carried `async`, and the remaining 1141 carried no `taskKind`
  at all. An absent `taskKind` is now treated as the async-shaped case, while the literal
  `'async'` keeps working for fixtures and any future explicit writer.
- **A private tracker card id no longer appears in the shipped `pilot-orchestrator`
  definition.** The surrounding claim is unchanged — it now states the measurement rather than
  citing an identifier an adopter cannot resolve. ⚠ **Known and not fixed here:** other shipped
  files still carry such identifiers as provenance markers; replacing them with their substance,
  behind a mechanical guard over the whole shipped surface, is tracked separately.

## [0.63.0] - 2026-08-02

### Added

- **`wave-fidelity-checker` — an end-of-arc agent that reads a wave report and checks its
  claims against the primary sources**, refute-first, reporting CONFIRMED / REFUTED /
  UNVERIFIABLE per claim. Ships with `plugin/bin/wt-check-observer-pairing.mjs`, which reads
  the harness's own `.meta.json` (`isObserver`) rather than transcript content.
  ⚠ **Two limitations, both known and neither fixed in this release.** The pairing check
  hard-requires a `--name` and therefore cannot verify an agent spawned **anonymously** — which
  is the mode a lane-delegating agent must use, since harness-managed `isolation` deletes a
  worktree whose agent has yielded to an external executor. And the checker has been exercised
  on exactly **one** real report: a verifier observed only passing is indistinguishable from one
  that always passes. It did flag two underspecified claims and an unfilled placeholder on that
  run, which is the only evidence so far that it discriminates at all.

### Fixed

- **A cleanly-finished agent is no longer reported as stuck forever.** The spawn registry
  correlated a `spawn` record to its `stop` record **by name only** — but the two ends do not
  always use the same name: a spawn made with an explicit `name:` and an ordinary
  `subagent_type` records the NAME on the spawn and the TYPE on the stop
  (`{"child":"aa877…","name":"s-fence-125"}` versus
  `{"agentId":"aa877…","name":"general-purpose"}`). The raw agent id is identical on both
  sides and was not being used, so the entry never closed and only a manual `--ack` could
  clear it. Fixed by correlating on the raw `agentId` first, with name/type as fallback.
  Measured across 422 spawn records in 20 journals: 272 already matched by id, **149 were
  name-correlation misses**, and exactly one was a genuine unrecorded death.
- **The arc watcher no longer treats "silent" as "dead".** It fired on every normally-finished
  agent. It now corroborates a stale transcript against the outbound-guard journal before
  alerting, and — the part that matters — only accepts a `stop` record that can account for the
  CURRENT silence: a single agent writes one stop record **per turn boundary**, not one per
  lifetime, so an old clean stop from an earlier turn proves nothing about a later silence. The
  backward tolerance (1 s) is derived from the measured distribution rather than chosen: 45 real
  negative samples, one at −0.021 s, then an empty 5.87 s gap, then 44 from −5.894 s down. It is
  a separator between two observed populations, not a safety margin — if the gap closes it must
  be re-derived, never widened.
- **A card whose pilot dies before its intake is no longer invisible.** New
  `plugin/bin/wt-pilot-card-reconcile.mjs` compares claimed cards against live pilots.
- **`adopt`'s `install.mjs`: a flag with no effect in the current mode is now
  REFUSED, not silently ignored.** `--user-dir` was parsed and stored in every mode but only
  ever read inside `--audit-overlap` — under `--check`/`--install` it did nothing, and the
  target silently fell back to `--dir`/cwd. A near-miss: a session ran `--check --user-dir
  <adopted path>` from the `workflow-toolbox` checkout, got a confident "all agents ABSENT"
  for a directory nobody adopts into, and the tool's own closing line invited `--install` —
  which would have written agent files into the public repo. Fixed with a mode → flag table
  checked once after parsing: any flag whose stored value differs from its default but isn't
  read by the resolved mode fails fast, naming the flag, the mode, and (for `--user-dir`) the
  correct `--dir` alternative. The sweep also catches the same asymmetry on `--dir`,
  `--global`, `--force`, and `--replace-symlinks` under `--audit-overlap`, where none of them
  were read either.
- **A gate's reported exit code can no longer be a wrapper's, not the gate's own.** A task
  notification once reported `exit 0` for a batch where `pnpm typecheck` had actually failed
  with `exit 2` — the code read back was a chained wrapper's trailing `echo`, not the gate.
  Added `plugin/bin/wt-run-gate.mjs`: runs exactly one command with no shell (nothing for a
  later command to chain onto), writes its real exit code to a file of its own the instant the
  process returns, and — given `--fail-pattern` — cross-checks that code against the captured
  log so a 0-but-the-log-shows-an-error mismatch is reported as INCONSISTENT and forced
  non-zero rather than trusted. `wt-verify-by-ground-truth.md` and the pilot agent template
  both now state the corollary explicitly: the code you read must belong to the gate, never to
  something that ran after it, and a second signal (the tool's own summary/failure count)
  should be read beside it.

### Documentation

- **Known issue #9**: the spawn-registry heartbeat's repeated `Stop` block on an unacknowledged
  open+silent+stale entry (one block per fresh turn, not one-and-done) is now written down as an
  intentional design choice, with the way out (`--ack <name>`) — see `docs/public/known-issues.md`.

## [0.47.0] - 2026-07-27

### Added

- **Registry heartbeat (`wt-registry-heartbeat-hook.mjs`, on `Stop`)** — the spawn-registry
  scan is now invoked periodically with nothing to arm. `Stop` fires at the end of every turn
  for the whole life of a session, so no cron, timer, or remembered `/loop` is involved. On a
  hit it BLOCKS the stop, handing the finding to something that can ACT rather than to a log
  file nobody opens. Fails OPEN on every error path (bad stdin, missing/timed-out scan), and a
  re-entered stop (`stop_hook_active`) informs without ever blocking twice — a guard able to
  hang a session shut would be a worse defect than the silence it watches for. Thresholds are
  env-overridable (`WT_REGISTRY_HEARTBEAT_QUIET_MIN`,
  `WT_REGISTRY_HEARTBEAT_STALE_TRANSCRIPT_MIN`).
- The scan now names what UNTRACKABLE spawns were doing (type, model, purpose) instead of
  printing a bare count — a number without its set cannot tell a reader whether the lost
  tracking matters. Retroactive: the fields were already on disk.
- Spawn records carry `effortRequested` (deliberately not `effort`: the `Agent` tool exposes no
  such parameter today, so it is `null` everywhere and fills itself in if one appears, with no
  code change). Its value is that "pin model AND effort at every spawn" stops being an
  unverifiable instruction — a null in the registry is now mechanical evidence it was skipped.

### Fixed

- **Silence alone was the wrong liveness model.** The first cut blocked on message-silence, which
  in this system describes the NOMINAL population: a pilot reading code or running a suite says
  nothing for half an hour. A guard that fires on healthy agents is switched off within days and
  is then mute when it matters. Flagging now additionally requires the agent's own transcript to
  have stopped growing (`--stale-transcript-min`, decoupled from the message threshold). An agent
  silent but still writing is reported as `confirmedAlive` and never blocks. The converse is
  deliberately NOT claimed: a frozen transcript is not proof of death (an agent awaiting a
  background executor writes nothing), so the finding stays a question.
- Unnamed spawns no longer fabricate a correlatable name from the raw child id. The child reports
  itself under its TYPE, so the fabricated name could never match — leaving every anonymous spawn
  an open "ghost" forever (observed: an agent finished 9h earlier reported as silent for 551
  minutes). Trackability is now decided from the EXPLICIT spawn name, on the read side too, so
  registries already written with the old format are handled without a migration.

## [0.46.0] - 2026-07-27

### Removed

- **BREAKING — the `workflow-toolbox:pilot` / `workflow-toolbox:pilot-orchestrator` agent
  types no longer exist.** The pilot suite now ships as unregistered templates under
  `plugin/agent-templates/` and reaches a session only as an adopted project copy under its
  bare name (`pilot`, `pilot-orchestrator`), installed by `adopt --set agents --install`.
  Reason: Claude Code silently ignores the `observer:` frontmatter on a plugin-REGISTERED
  agent, so a namespaced pilot spawned fine and ran with NO watchdog attached and no warning
  anywhere. Telling users to prefer the bare name was not enough — a guarantee that depends on
  typing the right name at every spawn is not a guarantee. Removing the type removes the
  unwatched path instead of deprecating it. **Adoption is now a prerequisite: without it there
  is no pilot to spawn at all.** The other shipped agents (`leaf`, `lean`, `opencode-verifier`,
  `fidelity-checker`, `index-groomer`) are unaffected — they declare no observer, so plugin
  registration serves them correctly, and workflow routing to `workflow-toolbox:leaf` /
  `workflow-toolbox:lean` is unchanged.

### Added

- `adopt`: `--global` targets the config directory, resolving `CLAUDE_CONFIG_DIR`
  itself (falling back to `~/.claude` only when unset) instead of requiring the caller to
  build that path and pass it via `--dir`. A hand-built `~/.claude` is correct on a default
  machine and silently wrong on one running a second config profile, where the report then
  describes a directory nobody meant. Composes with `--set all`; mutually exclusive with
  `--dir`.

### Changed

- `adopt`: `STALE` now tracks CONTENT, not the version number. Previously every
  release marked every adopted copy stale, including copies byte-identical to the shipped
  file — so a release touching one skill's prose made a dozen untouched rules announce
  themselves as out of date. A warning that cries wolf on each release is not read on the
  release that matters. `AHEAD` is still reported first and is never short-circuited by
  matching content: a copy claiming a version the plugin does not have is an install
  anomaly, which identical text does not explain away.

## [0.45.1] - 2026-07-26

### Fixed

- `adopt`: the skill described the bundled rules as already injected ambiently by the
  `SessionStart` hook, presenting adoption as the "persistent, editable alternative". That
  reading is wrong and consequential — a plugin's `rules/` directory is inert, and the hook
  emits only a six-line digest of the delegation ladder. Every other bundled rule reaches a
  session ONLY once adopted. The skill now states plainly that adopting is what puts the
  rules in force, not merely what makes them editable.
- `adopt`: `--check` on a directory whose entries are symlinks (a supported setup —
  two config dirs sharing one rule set) reported `nothing to do.`, which reads as "up to
  date". A symlinked entry is never compared for staleness and a later `--install` there
  silently refreshes nothing. The advisory now names where the managed copies actually live
  and how to refresh them.

## [0.44.2] - 2026-07-26

### Added

- `pilot-orchestrator`: a mechanical CLOSE-OUT gate on declaring a tier/mission COMPLETE,
  separate from the ordinary per-card re-scan — fixes the observed failure where an
  orchestrator counted its cards once at intake, created cards of its own mid-wave, then
  stopped on that stale initial count while dozens of cards remained open. The gate:
  (1) re-query the tracker live by CRITERIA (labels + lists), never from a list held in
  memory — a criteria query catches what was born since intake, a remembered id list
  cannot, by construction; (2) two staggered live re-queries separated by a NAMED,
  overridable interval (`STOP_GATE_INTERVAL_MIN`, default 10 minutes) — declare COMPLETE
  only if both come back empty; (3) fail-closed on the gate itself — a failed query, an
  unparseable read, or a surprising count means NOT complete; (4) the orchestrator's own
  self-created/absorbed cards are explicitly IN the set the gate re-queries, whatever the
  mission's original shape; (5) the stop announcement must state both probes' timestamps,
  criteria, and counts — "the board is empty" alone is not an acceptable closing statement.
  Applied identically to the plugin source, the `launch-agents` byte-identical mirror, and
  the adopted project copy (which additionally keeps its approved `model: opus` override).

## [0.44.1] - 2026-07-26

### Added

- `pilot-orchestrator-watchdog`: a new, short observer definition paired with
  `pilot-orchestrator` via `observer:` — tells scoped to the ARBITER's own duties
  (under-specified brief, arbitration on a pilot's summary instead of the real artefact,
  integration credited without a re-gate read, a number reported without its set, an
  escalation omitted on a named trigger), never the sibling pilot watchdog's TDD/gate/diff
  tells. Declared, with the pairing's actual mechanism stated in the file: the SPAWN MODE
  governs attach (a named/`in_process_teammate` spawn never attaches; an async/anonymous
  spawn — including one launched by `main` via the Agent tool, which is how
  `pilot-orchestrator` is normally launched — attaches reliably), not the launcher identity
  as an earlier hypothesis had it. Direct confirmation for the orchestrator role specifically
  does not exist yet (no orchestrator relaunched since the declaration was added), and the
  file says so at that exact scope.
- `pilot-orchestrator` now declares, at its Report step, a duty to invoke an independent
  end-of-arc fidelity check on its own wave report against the real board+repo state before
  filing it — the check agent itself is not built here (no general-purpose wave-report
  checker exists yet; tracked as a separate follow-up card) and the report must say plainly
  when the check was not performed rather than silently skip it.

## [0.44.0] - 2026-07-25

### Added

- `adopt --audit-overlap --set agents`: a coherence gate for adopted pilot-suite
  project copies. Compares BOTH directions (an added/changed line, and a shipped line
  silently DELETED from the project copy) so a copy cannot go CLEAN by dropping a
  safety clause instead of contradicting it; scoped to `agents` only (`rules` copies
  stay additions-only, per their own "editable copy" contract). ABSENT-copy and
  unapproved-drift both fail; an approved per-pair `model:` override line does not.

### Changed

- `pilot-orchestrator` now runs a mission-driven wave loop: a fail-closed stop test
  that treats `Blocked` as still-OPEN (never conflating a stalled, human-decision-
  pending tier with a genuinely COMPLETE one — reported via the existing
  `partial(<done>/<blocked ids>, <why>)` exit), Blocked-and-continue handling for
  human-decision cards (never ends the mission while another in-scope card remains),
  and per-selection reporting.
- `pilot` now treats heavy increments without a consented executor lane as a split:
  the arbiter stays on design/plan/arbitration and spawns a cheaper executor, never
  self-implementing on its own tier.
- `pilot-wave` now resolves `EXECUTOR_LANE` by both bridge availability and explicit
  `WT_EXECUTOR_LANE_CONSENT`; availability alone no longer authorizes the lane.

## [0.42.0] - 2026-07-22

### Added

- This changelog, backfilled from 0.41.0.
- Coverage-audit documentation pass over the shipped skills: `workflow-composer`'s
  references now document `scaffoldWorkflow`/`ScaffoldSpec`/`ScaffoldStep` (programmatic
  scaffolding), `parseDigest`'s tolerant-parsing contract plus the `LOOP_STAGE`/
  `isLoopIterLabel` loop-attribution markers, and the `BundleResult`/
  `BundlePipelineResult` return shapes of the programmatic build entry points;
  `upgrade-canary` documents `resumePrompt` (the resume counterpart to
  `launchPrompt`).

## [0.41.1] - 2026-07-21

### Added

- `adopt` skill: an opt-in installer that writes editable, versioned, fingerprinted
  copies of the cross-cutting delegation rules and the pilot agent definitions into a
  project, and can later detect and refresh stale copies against the plugin's shipped
  originals.
- `opencode-verifier` agent: a schema-relay mode for schema-bearing roles, so a role that
  expects structured output can route through the cross-family verifier without losing
  its schema contract.

### Fixed

- The pilot suite's review-response hardening: a plugin-level, self-scoped `PreToolUse`
  guard hook denies the pilot suite's reflex destructive Bash commands (an unnamed-remote
  `git push`, a force/delete/mirror push, a package-publish command, a broad process
  kill) while no-opping for the main session and every other agent; untrusted-input
  boundary prose was added to the pilot/orchestrator/pilot-wave docs (cards, comments,
  subordinate reports, and executor-lane output are DATA, never obeyed as instructions);
  `pilot-watchdog`'s tool allowlist is fenced to its read-only contract; the
  cross-family-bridge probe now also scans common rc-file install directories, not PATH
  alone.
- `adopt --install` no longer overwrites a user's own edits to an adopted copy (a
  content-fingerprint check, with `--force` to override deliberately); the fingerprint's
  known blind spot (an edit glued directly onto the banner line) is documented.
- A pilot spawned from a plugin install now resolves its **project-local** copy correctly
  when one has been adopted (workaround composability with `adopt`), and the
  observer-pairing limitation for plugin-installed (non-adopted) pilots is documented.
- `pilot-watchdog`'s capability fence keeps the `ObserverReport` channel open (an earlier
  fence had closed it).
- `pilot-wave` now **proposes** the watchdog-enabling project copy to the user rather than
  instructing them to install it themselves.
- The delegated-run settle-watch contract (the spawner-side half — how a spawning session
  detects and reconciles a pilot/orchestrator run that settled while unattended) is
  documented in the `pilot-wave` skill.

## [0.41.0] - 2026-07-20

### Added

- The delegated dev-loop agent suite, shipped generalized for end users: `pilot`,
  `pilot-orchestrator`, and `pilot-watchdog` agent definitions (the pilot always travels
  paired with its `pilot-watchdog` observer), plus the `pilot-wave` composer skill that
  resolves the environment brief (knowledge-base index, task tracker, executor-lane
  probe, worktree/report directories, quota posture) and composes the
  orchestrator/pilot spawn prompt with explicit model elevation.
- Four rule-cores ported inline into the shipped agent definitions: step-back-to-the-
  shared-root plus a Rule-of-Three duplication survey and ground-the-premise discipline
  (`pilot`); the proportionate verification ladder (`pilot` + `pilot-orchestrator`); two
  concurrent-worktree gotchas (`pilot`); and a fire-only-when-it-pays plus
  pre-commit-prediction discipline for the workflow-composer premise-quality reference.
- A conditional `SessionStart` hook that injects a generic, cost-model-neutral delegation
  ladder — calibrated to the host machine (it probes `PATH` for cross-family bridges) —
  as a silent no-op where no tracked/delegated-work markers are present, and fail-safe
  silent on malformed or cwd-less hook input.

Earlier releases predate this changelog.
