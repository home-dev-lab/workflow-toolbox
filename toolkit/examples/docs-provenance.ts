// docs-provenance.ts — the committed doc ↔ source provenance map (Tier 2 of the
// doc-alignment defence; Tier 1 is packages/build/test/docs-contract.test.ts).
//
// Each entry says: "these SOURCE modules are DESCRIBED BY these doc surfaces".
// pr-review consumes it mechanically: when the reviewed diff touches a mapped
// source (prefix match on the Route stage's changedFiles), it appends a
// `docs-alignment` reviewer lens scoped to the mapped surfaces — LLM judgment
// for the prose the mechanical Tier 1 anchors cannot check.
//
// Maintenance contract:
// - Paths are repo-relative (repo root, not toolkit/). `sources` entries are
//   PREFIXES (a directory prefix maps the whole subtree).
// - The manifest is validated by examples/test/docs-provenance.test.ts: a
//   source prefix matching zero files, or a doc path that no longer exists,
//   fails the suite LOUDLY — fix the manifest in the same change that moved
//   the file.
// - When you add a doc surface that explains a module's behavior, add the pair
//   here in the same commit. Over-mapping is cheap (one extra reviewer prompt
//   line); under-mapping silently skips the lens.

export interface ProvenanceEntry {
  /** Repo-relative path prefixes of the implementation this entry covers. */
  readonly sources: readonly string[]
  /** Repo-relative doc surfaces that describe those sources. */
  readonly docs: readonly string[]
}

export interface PluginBinDocDecision {
  /** Repo-relative shipped executable path under plugin/bin/. */
  readonly script: `plugin/bin/${string}.mjs`
  /** How this shipped executable is accounted for in the doc inventory. */
  readonly status: 'mapped' | 'exempt' | 'missing-doc-surface'
  /** One-line reason for the recorded outcome. */
  readonly reason: string
}

export interface PluginBinCoverageAudit {
  /** Shipped plugin/bin scripts with neither a manifest mapping nor a recorded outcome. */
  readonly unclassified: readonly string[]
  /** Recorded decisions whose script path is not a shipped plugin/bin executable. */
  readonly unknownRecordedScripts: readonly string[]
  /** Duplicate decision entries for the same shipped script. */
  readonly duplicateRecordedScripts: readonly string[]
  /** Scripts recorded as mapped but absent from the docs-provenance manifest. */
  readonly mappedWithoutManifest: readonly string[]
  /** Scripts recorded as exempt/missing but ALSO mapped in the manifest. */
  readonly nonMappedDecisionsWithManifestEntry: readonly string[]
  /** Exact plugin/bin manifest entries lacking a matching `mapped` decision. */
  readonly manifestScriptsWithoutMappedDecision: readonly string[]
}

export const PLUGIN_BIN_DOC_DECISIONS: readonly PluginBinDocDecision[] = [
  {
    script: 'plugin/bin/wt-crossos-dispatch.mjs',
    status: 'missing-doc-surface',
    reason: 'The internal merge/release operator runbook is maintained by the integrating session outside this worktree; CLI --help describes its interim invocation contract.',
  },
  {
    script: 'plugin/bin/wt-signature-exception.mjs',
    status: 'missing-doc-surface',
    reason: 'Only the plugin CHANGELOG and the CLI --help describe the owner-exception pin and attestation setup; known-issues covers the pre-push signature guard but not this setup command.',
  },
  {
    script: 'plugin/bin/wt-grounding-sources.mjs',
    status: 'mapped',
    reason: 'The deep-grounding source-registry reference documents list, init, layering, and missing dependency reporting.',
  },
  {
    script: 'plugin/bin/wt-grounding-prompt-hook.mjs',
    status: 'mapped',
    reason: 'The deep-grounding skill and source-registry reference document first-prompt injection and cooldown reminders.',
  },
  {
    script: 'plugin/bin/wt-grounding-pre-send-hook.mjs',
    status: 'mapped',
    reason: 'The deep-grounding source-registry reference documents the outbound refusal, retry behavior, switch, and journal.',
  },
  {
    script: 'plugin/bin/wt-agent-effort-hook.mjs',
    status: 'mapped',
    reason: 'The README documents the per-agent effort options, their defaults, and when the hook applies them.',
  },
  {
    script: 'plugin/bin/wt-config.mjs',
    status: 'mapped',
    reason: 'The README documents the effective-value table, JSON output, and orphaned pluginConfigs report.',
  },
  {
    script: 'plugin/bin/wt-config-context-hook.mjs',
    status: 'mapped',
    reason: 'The README documents the main-session non-default and orphan configuration summary.',
  },
  {
    script: 'plugin/bin/wt-artifact-server.mjs',
    status: 'mapped',
    reason: 'The artifact-server skill documents serving, URLs, roots, lifecycle controls, Tailscale access, and the security boundary.',
  },
  {
    script: 'plugin/bin/wt-artifact-server-ensure.mjs',
    status: 'mapped',
    reason: 'The artifact-server skill documents the default-on persistent monitor, registration, discovery, and bind-race startup.',
  },
  {
    script: 'plugin/bin/wt-artifact-server-context-hook.mjs',
    status: 'mapped',
    reason: 'The artifact-server skill documents the conditional SessionStart link-generation announcement.',
  },
  {
    script: 'plugin/bin/wt-intake-triage.mjs',
    status: 'missing-doc-surface',
    reason: 'The pilot-orchestrator template is its executable caller; this focused intake helper adds no standalone operator guide.',
  },
  {
    script: 'plugin/bin/wt-claimed-test-check.mjs',
    status: 'missing-doc-surface',
    reason: 'A repo-maintenance precision checker recorded in the Unreleased changelog; this pairing-half card adds no user-facing operating guide.',
  },
  {
    script: 'plugin/bin/wt-escalation-journal-hook.mjs',
    status: 'mapped',
    reason: 'The adopted standing-authorization template documents this warn-only Stop hook and the authorization format it reads.',
  },
  {
    script: 'plugin/bin/wt-pilot-models.mjs',
    status: 'mapped',
    reason: 'The pilot-wave skill and adopted pilot-orchestrator template document this spawn-time model resolver CLI.',
  },
  {
    script: 'plugin/bin/wt-changelog-entry.mjs',
    status: 'mapped',
    reason: 'The changelog skill and known-issues document this deterministic Unreleased-entry and changeset writer.',
  },
  {
    script: 'plugin/bin/wt-plugin-eval-gate.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this release-only early-access eval gate, its covered contracts, and its honest skip output.',
  },
  {
    script: 'plugin/bin/wt-opencode-verify.mjs',
    status: 'mapped',
    reason: 'Known-issues documents the one-command verifier entry point and the allow rule that covers it; the opencode-verifier agent definition is its only caller.',
  },
  {
    script: 'plugin/bin/wt-lane.mjs',
    status: 'mapped',
    reason: 'README, known-issues, and the external-lane skill document the stable adopted launcher and lifecycle contract.',
  },
  {
    script: 'plugin/bin/wt-suite-lock.mjs',
    status: 'mapped',
    reason: 'Known-issues documents the machine-wide suite lock, bounded wait, stale recovery, bypass, and operator controls.',
  },
  {
    script: 'plugin/bin/wt-suite-lock-run.mjs',
    status: 'mapped',
    reason: 'Known-issues documents the variable-facing runner and its literal argv contract.',
  },
  {
    script: 'plugin/bin/wt-lane-control.mjs',
    status: 'mapped',
    reason: 'Known-issues and the external-lane skill document the owner decision CLI and its identity refusals.',
  },
  {
    script: 'plugin/bin/wt-lane-orphan-watch.mjs',
    status: 'mapped',
    reason: 'Known-issues and the monitor README document automatic arming, safe cleanup classes, evidence, and the journal.',
  },
  {
    script: 'plugin/bin/wt-claude-executor.mjs',
    status: 'mapped',
    reason: 'PILOT-RUNNER documents this internal SDK lifecycle executor, including its role models, CLI handoff, and knowledge-base Read boundary.',
  },
  {
    script: 'plugin/bin/wt-lane-wait.mjs',
    status: 'mapped',
    reason: 'The external-lane skill documents the allow-covered monitor waiter and its lane exit contract.',
  },
  {
    script: 'plugin/bin/wt-pilot-runner.mjs',
    status: 'mapped',
    reason: 'The sdk-pilot skill and pilot-runner guide document the SDK runner, launch, mailbox, profile env, and measurements.',
  },
  {
    script: 'plugin/bin/wt-worktree-remove.mjs',
    status: 'mapped',
    reason: 'PILOT-RUNNER documents retained-worktree marker expiry, fail-closed board checks, and guarded removal.',
  },
  {
    script: 'plugin/bin/wt-loaded-version.mjs',
    status: 'missing-doc-surface',
    reason: 'The Unreleased changelog announces the live-session loaded-version check; CLI --help documents its arguments and exit codes, but no operator guide covers it yet.',
  },
  {
    script: 'plugin/bin/wt-worktree-sweep.mjs',
    status: 'missing-doc-surface',
    reason: 'The Unreleased changelog announces report-only sweeps; CLI --help describes invocation, but no operator guide documents the command yet.',
  },
  {
    script: 'plugin/bin/wt-lane-prune.mjs',
    status: 'missing-doc-surface',
    reason: 'The changelog and CLI --help describe conservative host-state archiving; no operator guide covers this command yet.',
  },
  {
    script: 'plugin/bin/wt-worktree-sweep-hook.mjs',
    status: 'missing-doc-surface',
    reason: 'The Unreleased changelog announces report-only session hooks, but no operator guide documents the session summary and throttled background report yet.',
  },
  {
    script: 'plugin/bin/wt-worktree-sweep-tick-hook.mjs',
    status: 'missing-doc-surface',
    reason: 'The Unreleased changelog announces report-only prompt hooks, but no operator guide documents the silent throttled background report yet.',
  },
  {
    script: 'plugin/bin/wt-run-cost.mjs',
    status: 'mapped',
    reason: 'PILOT-RUNNER documents archived cost collection, unknown handling, and complete-only route aggregation.',
  },
  {
    script: 'plugin/bin/wt-pilot-fidelity.mjs',
    status: 'mapped',
    reason: 'The adopted pilot-runner guide documents Main\'s shipped evidence freeze/verify command and its mechanical limits.',
  },
  {
    script: 'plugin/bin/wt-run-orchestrator.mjs',
    status: 'missing-doc-surface',
    reason: 'The SDK wave driver ships before its operator guide; the follow-up documentation task owns its launch and escalation guidance.',
  },
  {
    script: 'plugin/bin/wt-actionable-gate-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents the shipped Stop gate and its snapshot contract.',
  },
  {
    script: 'plugin/bin/wt-actionable-snapshot-producer-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents the shipped Planka producer and what it deliberately stays silent on.',
  },
  {
    script: 'plugin/bin/wt-actionable-snapshot-refresh.mjs',
    status: 'mapped',
    reason: 'Known-issues documents the bounded direct refresh command, its completeness checks, and its output shape.',
  },
  {
    script: 'plugin/bin/wt-label-intent-producer-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents the shipped label-intent-lens producer, its trigger, and what it deliberately stays silent on.',
  },
  {
    script: 'plugin/bin/wt-adopt-check-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this SessionStart adoption-state notice under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-adopt-rules-check-hook.mjs',
    status: 'mapped',
    reason:
      'Deprecated name kept as a shim delegating to wt-adopt-check-hook.mjs, so sessions already running when the rename landed keep the hook; same doc surface as its target. Remove one release after the rename.',
  },
  {
    script: 'plugin/bin/wt-lane-saturation-hook.mjs',
    status: 'mapped',
    reason:
      'Known-issues documents this PreToolUse external-lane contention guard (deny-by-default as of 0.118.0) under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-env-prerequisite-drift-hook.mjs',
    status: 'mapped',
    reason:
      'Known-issues documents this SessionStart post-adoption environment-drift light under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-work-journal.mjs',
    status: 'mapped',
    reason: 'The work-journal guide documents the retired journal\'s readers, verification, restore, unlock and closed-day export, plus board setup, reconciliation and verified retirement.',
  },
  {
    script: 'plugin/bin/wt-session-env-dedup-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this SessionStart session-env duplicate-export cleanup and size alarm under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-arc-watch.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this monitor, its terminal-state output and attributable completion relay under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-delegate-wake-scan.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this session-scoped completion replay and optional registry resume observer.',
  },
  {
    script: 'plugin/bin/wt-autonomy-arm.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this mandate-declaration CLI, its per-session marker and its deliberate not-a-hook shape under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-autonomy-watch.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this monitor, its mandate gate, and its once-per-idle-stretch wake contract under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-wake-floor.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this elapsed-time floor, its mandate and session-owned lane gates, and its fail-safe inconclusive firing under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-cache-keepalive.mjs',
    status: 'mapped',
    reason: 'Known-issues and the monitor guide document this default-on cache refresh monitor, its compaction and freshness gates, settings inputs, cap, and journal.',
  },
  {
    script: 'plugin/bin/wt-observer.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this transcript observer, its mechanical premature-stop path, and its wake-spool-only output contract under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-check-commit-signatures-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this dual PostToolUse/PreToolUse commit-signature gate under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-check-commit-signatures.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this standalone CLI and its exit-code contract under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-check-observer-pairing.mjs',
    status: 'mapped',
    reason: 'Wave-fidelity checker docs tell operators to run and interpret this CLI.',
  },
  {
    script: 'plugin/bin/wt-debug.mjs',
    status: 'mapped',
    reason: 'Public debugger CLI described in the README, architecture, toolkit docs, and debugger skill docs.',
  },
  {
    script: 'plugin/bin/wt-delegation-ladder-hook.mjs',
    status: 'mapped',
    reason: 'README and plugin docs describe the shipped SessionStart delegation-ladder injection.',
  },
  {
    script: 'plugin/bin/wt-hook-registration-drift-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this SessionStart/UserPromptSubmit stale-registration detector under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-lane-consent-gate-hook.mjs',
    status: 'mapped',
    reason:
      'Known-issues documents this PreToolUse external-lane consent gate (fail-closed on unreadable settings and on its own internal errors) under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-adopt-check-hook.selftest.mjs',
    status: 'exempt',
    reason: 'Known-answer selftest of wt-adopt-check-hook.mjs (mapped): run by the gates and by hand after an edit, it has no invocation contract of its own beyond `node <file>`; the hook it exercises is the documented surface.',
  },
  {
    script: 'plugin/bin/wt-lane-consent-check-hook.mjs',
    status: 'exempt',
    reason: 'A disagreement detector for wt-lane-consent.mjs (mapped) with no user-facing invocation contract of its own — it only ever surfaces a SessionStart notice when the resolved consent state disagrees with itself; the CLI it complements is the operative surface a reader is pointed at (see the pilot-wave DOCS_PROVENANCE entry).',
  },
  {
    script: 'plugin/bin/wt-lane-consent-check.mjs',
    status: 'exempt',
    reason: 'Same disagreement-detector role as its hook sibling, standalone: it audits for drift against wt-lane-consent.mjs (mapped) and has no independent invocation contract that a reader would look up on its own.',
  },
  {
    script: 'plugin/bin/wt-lane-consent.mjs',
    status: 'mapped',
    reason: 'The pilot-wave skill documents this CLI as the way to read and change the executor-lane consent switch.',
  },
  {
    script: 'plugin/bin/wt-lane-postdiff-check.mjs',
    status: 'mapped',
    reason: 'Pilot docs point operators to this snapshot/check pair after every executor-lane call, to flag files touched outside the brief.',
  },
  {
    script: 'plugin/bin/wt-lane-activity.mjs',
    status: 'mapped',
    reason: 'Pilot orchestrator docs tell operators to run this reader, right after wt-lane-probe.mjs, to see the current sub-task, tokens/model, and stall verdict of a lane wt-lane-probe reports active.',
  },
  {
    script: 'plugin/bin/wt-lane-probe.mjs',
    status: 'mapped',
    reason: 'Pilot orchestrator docs tell operators to run this probe to verify executor routing.',
  },
  {
    script: 'plugin/bin/wt-lesson-harvest-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this Stop hook, its surface-never-persist boundary and its silence conditions under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-memory-index-check-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this SessionStart knowledge-base probe under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-memory-index-check.mjs',
    status: 'mapped',
    reason: 'Fidelity-checker docs instruct operators to run and consume this CLI/report.',
  },
  {
    script: 'plugin/bin/wt-observe.mjs',
    status: 'mapped',
    reason: 'Public launcher CLI with durable docs across the README, toolkit docs, and debugger docs.',
  },
  {
    script: 'plugin/bin/wt-opencode-json-extractor.mjs',
    status: 'exempt',
    reason: 'Internal helper invoked only by the opencode-verifier bridge to strip the model answer out of a redirected JSON event stream; no standalone operator-facing contract of its own.',
  },
  {
    script: 'plugin/bin/wt-opencode-envelope.mjs',
    status: 'mapped',
    reason: 'Workflow-composer and workflow-debugger document the operator-facing routing and forensics contract for the shipped opencode-envelope script.',
  },
  {
    script: 'plugin/bin/wt-outbound-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this spawn-registry writer/nudge hook under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-model-fallback-check.mjs',
    status: 'mapped',
    reason: 'Known-issues documents the transcript CLI and its exit contract.',
  },
  {
    script: 'plugin/bin/wt-model-fallback-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents the model-fallback PostToolUse and SubagentStop warning hooks.',
  },
  {
    script: 'plugin/bin/wt-duplicate-pilot-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse duplicate pilot spawn guard and its review-based probation under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-cancelled-call-relay-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this SubagentStop cancelled-call relay guard under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-probe-claim-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this SendMessage probe-claim guard under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-pilot-card-reconcile.mjs',
    status: 'mapped',
    reason: 'Pilot orchestrator docs tell operators to run this reconciliation CLI on claimed cards.',
  },
  {
    script: 'plugin/bin/wt-pilot-guard-hook.mjs',
    status: 'mapped',
    reason: 'Pilot docs explicitly describe this shipped guard and the verbs it refuses.',
  },
  {
    script: 'plugin/bin/wt-main-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse main-session guard, its measured-BLOCKING and journal-only classes, and the allow-once escape hatch under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-push-scope-check.mjs',
    status: 'mapped',
    reason: 'Pilot docs instruct operators to run this push-scope guard before escalation/push.',
  },
  {
    script: 'plugin/bin/wt-push-guard-install.mjs',
    status: 'mapped',
    reason: 'Pilot docs describe the installed pre-push hook and its single-use behavior.',
  },
  {
    script: 'plugin/bin/wt-queue-not-empty-gate-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this tracker-agnostic Stop gate and its marker contract under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-quota-probe.mjs',
    status: 'mapped',
    reason: 'README, privacy, and security docs describe this bundled public quota probe.',
  },
  {
    script: 'plugin/bin/wt-wave-facts.mjs',
    status: 'mapped',
    reason: 'README and the wave-preparer agent document this read-only facts collector, its flags and the facts file the agent reads.',
  },
  {
    script: 'plugin/bin/wt-second-opinion.mjs',
    status: 'mapped',
    reason: 'The second-opinion skill documents route selection, detached invocation, output provenance, quota refusal, and the read-only ownership boundary.',
  },
  {
    script: 'plugin/bin/wt-quota-watch.mjs',
    status: 'mapped',
    reason: 'README, privacy, and security docs describe the bundled quota monitor and probe pairing.',
  },
  {
    script: 'plugin/bin/wt-registry-heartbeat-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents the shipped Stop heartbeat and its repeated-block semantics.',
  },
  {
    script: 'plugin/bin/wt-run-gate.mjs',
    status: 'mapped',
    reason: 'Pilot docs instruct operators to use this non-bypassable gate runner for repo gates.',
  },
  {
    script: 'plugin/bin/wt-report-findings-check.mjs',
    status: 'mapped',
    reason: 'Pilot, lesson-harvest, and known-issues docs describe this closing-report checker, its e2e advisory, and its probation mode.',
  },
  {
    script: 'plugin/bin/wt-observer-pairing-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PostToolUse observer-pairing reporter under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-service-watch.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this service monitor and its degraded-flag contract under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-jdtls.mjs',
    status: 'mapped',
    reason: 'The Java pack README documents the launcher its .lsp.json runs: JVM choice order, WT_JDTLS_JDK_DIRS, the one-line refusal, and the per-platform discovery.',
  },
  {
    script: 'plugin/bin/wt-tsls.mjs',
    status: 'mapped',
    reason: 'The TypeScript pack README documents the backend selection, extension mapping and protocol refusal of its shipped LSP launcher.',
  },
  {
    script: 'plugin/bin/wt-wake-channel.mjs',
    status: 'exempt',
    reason: 'Internal dependency-free MCP transport whose complete invocation contract is the adjacent plugin/.mcp.json registration.',
  },
  {
    script: 'plugin/bin/wt-session-start-registry-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents the SessionStart scan hook and its explicit-session contract.',
  },
  {
    script: 'plugin/bin/wt-spawn-capability-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse unwritable-report spawn blocker under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-spawn-channel-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this warn-only PreToolUse Agent report-channel advisory.',
  },
  {
    script: 'plugin/bin/wt-spawn-readonly-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this warn-only PreToolUse Agent read-only boundary advisory.',
  },
  {
    script: 'plugin/bin/wt-right-sized-spawn-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse expensive-default Agent spawn blocker.',
  },
  {
    script: 'plugin/bin/wt-workflow-model-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this warn-only PreToolUse Workflow inherited-model advisory.',
  },
  {
    script: 'plugin/bin/wt-nested-spawn-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this warn-only PreToolUse Agent nested self-verification advisory.',
  },
  {
    script: 'plugin/bin/wt-spawn-registry-scan.mjs',
    status: 'mapped',
    reason: 'Known-issues documents the standalone scan/ack CLI and its explicit-session contract.',
  },
  {
    script: 'plugin/bin/wt-spawn-shape-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse observer-preserving spawn guard under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-rule-edit-horizon-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PostToolUse ambient-rule reload-horizon notice under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-rule-convention-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse rule-writing-convention blocker under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-live-config-tree-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse live-ambient-rules-tree switch guard under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-stale-date-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PostToolUse stale-deadline advisory under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-shipped-twin-check-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PostToolUse shipped-twin advisory under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-stale-date-guard.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this standalone CLI, its usage, and its exit codes under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-stop-hook.mjs',
    status: 'mapped',
    reason: 'README, architecture, privacy, security, and toolkit docs describe this shipped Stop hook.',
  },
  {
    script: 'plugin/bin/wt-command-repeat-check.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this unregistered standalone CLI and its flag/exit-code contract under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-verdict-cap-check.mjs',
    status: 'mapped',
    reason: 'Fidelity-checker docs tell operators to run this CLI on verifier reports.',
  },
  {
    script: 'plugin/bin/wt-verifier-cli-guard-hook.mjs',
    status: 'mapped',
    reason: 'Opencode-verifier and routing docs describe the shipped mechanical verifier guard.',
  },
  {
    script: 'plugin/bin/wt-envelope-intercept-hook.mjs',
    status: 'mapped',
    reason: 'Opencode-verifier and routing docs describe the shipped Path-B mechanical envelope relay.',
  },
  {
    script: 'plugin/bin/wt-unquoted-tool-glob-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse unquoted-glob blocking guard under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-rm-critical-path-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse and PermissionRequest critical-path rm refuser under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-suite-lock-bypass-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse warn-only suite-lock bypass guard for Agent-tool sub-agents under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-zsh-word-split-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse zsh scalar word-split warn-only guard under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-var-colon-modifier-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse var-colon-modifier warn-only guard under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-version-guard-hook.mjs',
    status: 'mapped',
    reason:
      'Known-issues documents this PreToolUse refuse-and-tell guard under Shipped Hooks, Guards & Monitors: it refuses a real git commit whose staged plugin root carries diverging version carriers (plugin.json, a versioned package.json, a matching marketplace entry), and stays silent on a single-carrier root.',
  },
  {
    script: 'plugin/bin/wt-merge-chain-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse merge-chain journal and subagent-reaching commit-chain warning guard under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-merge-target-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse two-ref merge warning guard under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-concurrent-test-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse concurrent-test journal-only warn paths and role-closed enumeration refusal under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-piped-gate-exit-code-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse piped control-gate exit-code warning guard under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-missing-package-script-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse missing-package-script journal-only guard under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-gate-evidence-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse gate-evidence guard under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-release-push-evidence-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse release-push gate-evidence guard under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-plugin-release-record-guard-hook.mjs',
    status: 'mapped',
    reason:
      'Known-issues documents this PreToolUse warn-only guard under Shipped Hooks, Guards & Monitors: it warns when a commit stages a change under plugin/ while staging neither the version nor the changelog.',
  },
  {
    script: 'plugin/bin/wt-pipestatus-bash-only-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse PIPESTATUS warn-only guard under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-find-newermt-format-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse find-newermt-format warn-only guard under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-git-commit-backtick-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse git-commit-backtick warn-only guard under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-stray-tool-markup-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents the warn-only file-write and stored-commit stray markup checks under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-guard-journal-scan.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this standalone read CLI, its exit codes, shared guard-journal.mjs write side, and plugin-data-dir.mjs state resolver under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-guard-recurrence-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this SessionStart recurrence surface (threshold, grouping, silence contract) under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-isolated-spawn-report-path-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse isolated-spawn out-of-tree-write warn-only guard under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-pgrep-env-dump-guard-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PreToolUse full-listing pgrep/ps env-dump warn-only guard under Shipped Hooks, Guards & Monitors.',
  },
  {
    script: 'plugin/bin/wt-prior-art-launch-guard-hook.mjs',
    status: 'missing-doc-surface',
    reason: 'PreToolUse warn-only guard printing related board-card titles before a launch command runs, paired with the title index wt-actionable-snapshot-producer-hook.mjs writes — not yet documented in known-issues; its own file header states scope, coverage gaps, and the two-silences contract.',
  },
  {
    script: 'plugin/bin/wt-propagation-reminder-hook.mjs',
    status: 'mapped',
    reason: 'Known-issues documents this PostToolUse tooling/plugin-edit propagation reminder under Shipped Hooks, Guards & Monitors.',
  },
]

export const DOCS_PROVENANCE: readonly ProvenanceEntry[] = [
  {
    sources: ['plugin/bin/wt-cache-keepalive.mjs', 'plugin/bin/lib/cache-keepalive-policy.mjs', 'plugin/bin/lib/host/cache-keepalive-settings.mjs', 'plugin/bin/lib/host/cache-keepalive-transcript.mjs'],
    docs: ['docs/public/known-issues.md', 'plugin/monitors/README.md'],
  },
  {
    // AgentType probing + the leaf fence + lean routing (availability gates,
    // probe prompts, graceful degradation semantics).
    sources: [
      'toolkit/packages/patterns/src/probe-agent-type.ts',
      'toolkit/packages/patterns/src/leaf-fence.ts',
      'toolkit/packages/patterns/src/lean-routing.ts',
      'plugin/agents/',
    ],
    docs: [
      'plugin/skills/workflow-composer/references/model-and-agent-routing.md',
      'plugin/skills/workflow-composer/SKILL.md',
      'plugin/skills/workflow-composer/references/raw-authoring-path.md',
    ],
  },
  {
    // The deterministic release-record writer is described by its invocation skill
    // and its public limitation/format contract.
    sources: ['plugin/bin/wt-changelog-entry.mjs', 'plugin/skills/changelog/'],
    docs: ['plugin/skills/changelog/SKILL.md', 'docs/public/known-issues.md'],
  },
  {
    sources: ['plugin/bin/wt-plugin-eval-gate.mjs', 'plugin/evals/'],
    docs: ['docs/public/known-issues.md'],
  },
  {
    // The thin opencode envelope script plus its registered agent definitions:
    // authoring docs teach when/how to route to it, debugger docs teach how to
    // read the manifest, answer files, and per-task logs after a run.
    sources: [
      'plugin/bin/wt-opencode-envelope.mjs',
      'plugin/agents/opencode-envelope.md',
      'plugin/launch-agents/agents/opencode-envelope.md',
    ],
    docs: [
      'plugin/skills/workflow-composer/references/model-and-agent-routing.md',
      'plugin/skills/workflow-debugger/SKILL.md',
      'plugin/skills/workflow-debugger/references/thin-envelope-runs.md',
    ],
  },
  {
    sources: ['plugin/bin/wt-opencode-verify.mjs', 'plugin/agents/opencode-verifier.md', 'plugin/launch-agents/agents/opencode-verifier.md'],
    docs: ['docs/public/known-issues.md'],
  },
  {
    sources: ['plugin/bin/wt-lane.mjs', 'plugin/bin/wt-lane-control.mjs', 'plugin/bin/wt-lane-orphan-watch.mjs', 'plugin/bin/lib/lane-opencode-attribution.mjs', 'plugin/bin/wt-lane-wait.mjs', 'plugin/bin/lib/lane-supervisor-core.mjs', 'plugin/bin/lib/lane-deadline-core.mjs', 'plugin/bin/lib/host/lane-deadline-worker.mjs', 'plugin/bin/lib/host/lane-idle-worker.mjs', 'plugin/bin/lib/host/lane-sandbox.mjs', 'plugin/bin/lib/host/hardened-git.mjs', 'plugin/bin/lib/host/pid-namespace.mjs', 'plugin/skills/external-lane/'],
    docs: ['README.md', 'docs/public/known-issues.md', 'PRIVACY.md', 'plugin/skills/external-lane/SKILL.md'],
  },
  {
    sources: ['plugin/bin/wt-suite-lock.mjs', 'plugin/bin/wt-suite-lock-run.mjs', 'plugin/bin/lib/suite-lock.mjs', 'plugin/bin/lib/host/suite-lock-queue.mjs'],
    docs: ['docs/public/known-issues.md'],
  },
  {
    // The concurrent-test guard decides lock coverage through these modules; its known-issues
    // entry states the coverage rules, the record fields and the cross-platform behaviour.
    sources: ['plugin/bin/wt-concurrent-test-guard-hook.mjs', 'plugin/bin/lib/test-run-lock-coverage.mjs', 'plugin/bin/lib/git-bash-path.mjs', 'plugin/bin/lib/host/test-run-lock-host.mjs'],
    docs: ['docs/public/known-issues.md'],
  },
  {
    sources: ['plugin/bin/wt-config.mjs', 'plugin/bin/wt-config-context-hook.mjs', 'plugin/bin/lib/plugin-options.mjs'],
    docs: ['README.md'],
  },
  {
    sources: ['plugin/bin/wt-agent-effort-hook.mjs', 'plugin/bin/lib/agent-effort.mjs'],
    docs: ['README.md'],
  },
  {
    sources: [
      'plugin/bin/wt-grounding-sources.mjs',
      'plugin/bin/wt-grounding-prompt-hook.mjs',
      'plugin/bin/wt-grounding-pre-send-hook.mjs',
      'plugin/bin/lib/grounding-sources.mjs',
      'plugin/bin/lib/host/grounding-sources.mjs',
      'plugin/config/grounding-sources.json',
      'plugin/skills/deep-grounding/',
    ],
    docs: [
      'plugin/skills/deep-grounding/SKILL.md',
      'plugin/skills/deep-grounding/references/source-registry.md',
    ],
  },
  {
    sources: ['plugin/bin/wt-jdtls.mjs', 'plugin/bin/lib/host/jdtls-java.mjs', 'plugin/packs/java/.lsp.json'],
    docs: ['plugin/packs/java/README.md'],
  },
  {
    sources: ['plugin/bin/wt-tsls.mjs', 'plugin/bin/lib/host/ts-language-server.mjs', 'plugin/packs/typescript/.lsp.json'],
    docs: ['plugin/packs/typescript/README.md'],
  },
  {
    sources: [
      'plugin/bin/wt-artifact-server.mjs',
      'plugin/bin/wt-artifact-server-ensure.mjs',
      'plugin/bin/wt-artifact-server-context-hook.mjs',
      'plugin/bin/lib/artifact-server.mjs',
      'plugin/skills/artifact-server/',
    ],
    docs: ['README.md', 'PRIVACY.md', 'plugin/skills/artifact-server/SKILL.md'],
  },
  {
    // Adopted owner-granted authorization format, its deterministic reader, and the
    // Stop-hook measurement that prevents authorized acts from being escalated again.
    sources: [
      'plugin/autonomy/AUTHORIZATIONS.md',
      'plugin/autonomy/PERMISSIONS.md',
      'plugin/bin/lib/standing-authorizations.mjs',
      'plugin/bin/wt-escalation-journal-hook.mjs',
    ],
    docs: ['plugin/autonomy/AUTHORIZATIONS.md', 'plugin/autonomy/PERMISSIONS.md', 'plugin/skills/adopt/SKILL.md'],
  },
  {
    sources: ['plugin/bin/wt-pilot-runner.mjs', 'plugin/bin/wt-pilot-fidelity.mjs', 'plugin/bin/wt-worktree-remove.mjs', 'plugin/bin/wt-run-cost.mjs', 'plugin/bin/wt-claude-executor.mjs', 'plugin/bin/wt-lane.mjs', 'plugin/bin/lib/pilot-runner-core.mjs', 'plugin/bin/lib/run-cost-core.mjs', 'plugin/bin/lib/knowledge-base-index.mjs', 'plugin/bin/lib/claude-executor-core.mjs', 'plugin/bin/lib/sdk-pilot-lifecycle-server.mjs', 'plugin/bin/lib/lifecycle-brief.mjs', 'plugin/bin/lib/lifecycle-launch.mjs', 'plugin/bin/lib/lifecycle-report-edge.mjs', 'plugin/bin/lib/lifecycle-state-machine.mjs', 'plugin/bin/lib/lifecycle-dod-dispute.mjs', 'plugin/bin/lib/rules-manifest.mjs', 'plugin/rules-manifest.json', 'plugin/rules-manifest.schema.json', 'plugin/bin/lib/orchestrator-judge.mjs', 'plugin/bin/lib/orchestrator-runner-core.mjs', 'plugin/bin/lib/route-from-card.mjs', 'plugin/autonomy/PILOT-CONTRACT.md', 'plugin/hooks-modules/pilot-guard/', 'plugin/skills/sdk-pilot/'],
    docs: ['plugin/autonomy/PILOT-RUNNER.md', 'plugin/skills/sdk-pilot/SKILL.md'],
  },
  {
    // The pilot delegation suite (dev-loop drivers) is DESCRIBED BY its composer
    // skill, which also documents the environment-brief contract. The whole
    // plugin/agents/ subtree is mapped above to the routing docs (accurate for
    // the leaf/lean/opencode-verifier agentTypes); this narrower entry adds the
    // pilot-wave surface for the three pilot definitions specifically. The pilot
    // suite lives in plugin/agent-templates/, not plugin/agents/ — Claude Code
    // silently ignores `observer:` on a plugin-registered agent, so the pilots stay
    // unregistered templates, adopted as project copies (see adopt).
    sources: [
      'plugin/agent-templates/pilot.md',
      'plugin/agent-templates/pilot-orchestrator.md',
      'plugin/agent-templates/pilot-watchdog.md',
      // The lane-consent CLI is documented by the same skill, because consent is
      // resolved there (Step 1) and the CLI is what a reader is pointed at to see
      // or change the switch. Its two siblings (the check CLI and its hook) stay
      // `missing-doc-surface`: they are DISAGREEMENT detectors with no user-facing
      // invocation contract, which is a different thing from being undocumented by
      // oversight.
      'plugin/bin/wt-lane-consent.mjs',
    ],
    docs: [
      'plugin/skills/pilot-wave/SKILL.md',
      'plugin/skills/pilot-wave/references/delegation-ladder.md',
      'plugin/skills/pilot-wave/references/resolve-the-environment-brief.md',
      'plugin/skills/pilot-wave/references/compose-the-spawn-prompt.md',
      'plugin/skills/pilot-wave/references/environment-brief-contract.md',
    ],
  },
  {
    // The adopt opt-in installer (writes editable, versioned rule copies of
    // the cross-cutting guardrails) is described by its own skill.
    sources: ['plugin/skills/adopt/scripts/'],
    docs: [
      'plugin/skills/adopt/SKILL.md',
      'plugin/skills/adopt/references/how-to-run-it.md',
      'plugin/skills/adopt/references/what-gets-installed.md',
      'plugin/skills/adopt/references/detecting-and-refreshing-stale-copies.md',
      'README.md',
    ],
  },
  {
    // The bundled cross-cutting rule files (the delegation ladder + companions)
    // that adopt installs; described by their own README and the repo README.
    sources: ['plugin/rules/'],
    docs: ['plugin/rules/README.md', 'README.md'],
  },
  {
    // The nine patterns + the result envelope (options, caps, envelope shape,
    // pattern count claims) plus their execution/tuning knobs (per-role
    // model/effort/agentType, cache-warm, stageKey), split across two files.
    sources: ['toolkit/packages/patterns/src/'],
    docs: [
      'plugin/skills/workflow-composer/references/patterns.md',
      'plugin/skills/workflow-composer/references/patterns-execution.md',
      'toolkit/README.md',
      'README.md',
    ],
  },
  {
    // Digest + prompt-tag wire protocols (what the observatory parses; the
    // reload-only semantics known-issues documents).
    sources: [
      'toolkit/packages/runtime/src/digest.ts',
      'toolkit/packages/runtime/src/prompt-tag.ts',
    ],
    docs: [
      'docs/public/known-issues.md',
      'plugin/skills/workflow-composer/references/observing-runs.md',
    ],
  },
  {
    // Observed-role wt-comm brief auto-injection: tolerant observer extraction,
    // prompt suffixing, defineWorkflow wiring, and scaffold/docs caveats.
    sources: [
      'toolkit/packages/runtime/src/observed-role-brief.ts',
      'toolkit/packages/runtime/src/prompt-tag.ts',
      'toolkit/packages/build/src/define-workflow.ts',
      'toolkit/packages/scaffold/src/scaffold.ts',
    ],
    docs: [
      'docs/public/known-issues.md',
      'plugin/skills/workflow-composer/references/api-reference.md',
      'plugin/skills/workflow-composer/references/observer-definitions.md',
      'toolkit/packages/comm/README.md',
    ],
  },
  {
    // Runtime contract: sandbox typings, model/effort aliases, BEST_MODEL.
    sources: [
      'toolkit/packages/runtime/src/types.ts',
      'toolkit/packages/runtime/src/constants.ts',
      'toolkit/packages/runtime/src/with-agent-defaults.ts',
    ],
    docs: [
      'plugin/skills/workflow-composer/references/model-and-agent-routing.md',
      'plugin/skills/workflow-composer/references/api-reference.md',
    ],
  },
  {
    // Workflow linter rules + size cap (what "compliant artifact" means).
    sources: ['toolkit/packages/build/src/lint.ts'],
    docs: [
      'plugin/skills/workflow-composer/references/api-reference.md',
      'CLAUDE.md',
    ],
  },
  {
    // defineWorkflow / bundler / CLI (the authoring pipeline and its contract).
    sources: [
      'toolkit/packages/build/src/define-workflow.ts',
      'toolkit/packages/build/src/bundle.ts',
      'toolkit/packages/build/src/cli.ts',
    ],
    docs: [
      'plugin/skills/workflow-composer/SKILL.md',
      'toolkit/README.md',
      'README.md',
      'plugin/skills/workflow-composer/references/toolkit-path.md',
    ],
  },
  {
    // Orchestrator pipelines (definePipeline / bundlePipeline / PipelineSpec).
    sources: [
      'toolkit/packages/build/src/define-pipeline.ts',
      'toolkit/packages/build/src/bundle-pipeline.ts',
      'toolkit/packages/pipeline-spec/',
    ],
    docs: ['plugin/skills/workflow-composer/references/orchestrator-pipelines.md'],
  },
  {
    // Scaffold emitter (what `wt:scaffold` generates: workflow / agent / observer /
    // capabilities-sidecar artifacts).
    sources: ['toolkit/packages/scaffold/src/'],
    docs: [
      'plugin/skills/toolkit-scaffold/SKILL.md',
      'plugin/skills/workflow-composer/SKILL.md',
      'plugin/skills/workflow-composer/references/capability-needs.md',
      'plugin/skills/workflow-composer/references/toolkit-path.md',
    ],
  },
  {
    // Run forensics (journal/transcript parsing, tool-denial detection).
    sources: ['toolkit/packages/debugger/src/'],
    docs: [
      'plugin/skills/workflow-debugger/SKILL.md',
      'docs/public/known-issues.md',
      'plugin/skills/workflow-debugger/references/observed-vs-inferred.md',
      'plugin/skills/workflow-debugger/references/thin-envelope-runs.md',
      'plugin/skills/workflow-debugger/references/wt-observe-launcher-cli.md',
      'plugin/skills/workflow-debugger/references/how-it-works.md',
    ],
  },
  {
    // Capability registry + sidecar resolver + launcher glue (machine registry
    // format/location/WT_CAPABILITY_REGISTRY, $cap: expansion, named degradations,
    // fail-loud launch refusal). The operator-facing registry doc + the author-facing
    // needs/sidecar doc together describe this surface.
    sources: [
      'toolkit/packages/debugger/src/capability-registry.ts',
      'toolkit/packages/debugger/src/launch-capabilities.ts',
    ],
    docs: [
      'docs/public/capability-registry.md',
      'plugin/skills/workflow-composer/references/capability-needs.md',
    ],
  },
  {
    // Smoke / canaries (the upgrade re-verification story).
    sources: ['toolkit/packages/smoke/src/'],
    docs: [
      'plugin/skills/upgrade-canary/SKILL.md',
      'plugin/skills/upgrade-canary/references/full-canary-family.md',
      'plugin/skills/upgrade-canary/references/observer-agent-pairing-probe.md',
      'plugin/skills/upgrade-canary/references/how-it-works.md',
    ],
  },
  {
    // The pr-review composition itself (its worked example + the shipped list).
    sources: ['toolkit/examples/pr-review.workflow.ts'],
    docs: [
      'plugin/skills/workflow-composer/references/worked-example-pr-review.md',
      'plugin/skills/workflow-composer/references/shipped-compositions.md',
    ],
  },
  {
    // Every other shipped composition (the catalog doc + the dev-workflow story
    // + the bundled examples README, which now names per-workflow usage intent).
    sources: ['toolkit/examples/'],
    docs: [
      'plugin/skills/workflow-composer/references/shipped-compositions.md',
      'docs/public/dev-workflow.md',
      'plugin/skills/workflow-composer/assets/examples/README.md',
    ],
  },
  {
    // wt-comm: the file-message protocol between escalating agents, the pilot, and
    // the observer/relay (hint producer since v0.2).
    sources: ['toolkit/packages/comm/src/'],
    docs: [
      'toolkit/packages/comm/README.md',
      'toolkit/packages/comm/teaching/wt-comm-participant.md',
      'toolkit/packages/comm/teaching/wt-comm-observer-consumer.md',
    ],
  },
  {
    // Public debugger/observability executables shipped under plugin/bin/.
    sources: [
      'plugin/bin/wt-debug.mjs',
      'plugin/bin/wt-observe.mjs',
      'plugin/bin/wt-stop-hook.mjs',
    ],
    docs: [
      'README.md',
      'toolkit/README.md',
      'docs/public/architecture.md',
      'plugin/skills/workflow-debugger/SKILL.md',
      'plugin/skills/workflow-composer/references/observing-runs.md',
      'plugin/skills/workflow-debugger/references/observed-vs-inferred.md',
      'plugin/skills/workflow-debugger/references/thin-envelope-runs.md',
      'plugin/skills/workflow-debugger/references/wt-observe-launcher-cli.md',
      'plugin/skills/workflow-debugger/references/how-it-works.md',
      'PRIVACY.md',
      'SECURITY.md',
    ],
  },
  {
    // Bundled quota monitor/probe pair.
    sources: ['plugin/bin/wt-quota-probe.mjs', 'plugin/bin/wt-quota-watch.mjs', 'plugin/bin/lib/quota-route.mjs'],
    docs: ['README.md', 'PRIVACY.md', 'SECURITY.md'],
  },
  {
    // Read-only facts collector the wave-preparer agent reads before an orchestrator wave.
    sources: ['plugin/bin/wt-wave-facts.mjs', 'plugin/bin/lib/wave-facts.mjs', 'plugin/bin/lib/wave-facts-checks.mjs', 'plugin/bin/lib/wave-facts-cli.mjs', 'plugin/bin/lib/wave-facts-git.mjs', 'plugin/bin/lib/wave-facts-output.mjs', 'plugin/bin/lib/wave-facts-paths.mjs', 'plugin/bin/lib/wave-facts-source.mjs', 'plugin/bin/lib/host/wave-facts.mjs'],
    docs: ['README.md', 'plugin/agents/wave-preparer.md'],
  },
  {
    // One-call read-only advisor and its automatic provider route.
    sources: ['plugin/bin/wt-second-opinion.mjs', 'plugin/bin/lib/second-opinion-core.mjs', 'plugin/skills/second-opinion/'],
    docs: ['plugin/skills/second-opinion/SKILL.md'],
  },
  {
    // Pilot operators are instructed to run these helper CLIs/guards directly.
    sources: [
      'plugin/bin/wt-run-gate.mjs',
      'plugin/bin/wt-report-findings-check.mjs',
      'plugin/bin/wt-push-scope-check.mjs',
      'plugin/bin/wt-push-guard-install.mjs',
      'plugin/bin/git-hooks/pre-push',
      'plugin/bin/lib/host/push-guard-identity.mjs',
      'plugin/bin/lib/host/push-guard-runtime.mjs',
      'plugin/bin/lib/host/push-guard-install.mjs',
      'plugin/bin/wt-pilot-guard-hook.mjs',
      'plugin/bin/wt-pilot-card-reconcile.mjs',
      'plugin/bin/wt-lane-probe.mjs',
      'plugin/bin/wt-lane-activity.mjs',
      'plugin/bin/wt-lane-postdiff-check.mjs',
      'plugin/bin/wt-pilot-models.mjs',
    ],
    docs: [
      'plugin/agent-templates/pilot.md',
      'plugin/agent-templates/pilot-orchestrator.md',
      'plugin/launch-agents/agents/pilot.md',
      'plugin/launch-agents/agents/pilot-orchestrator.md',
      'plugin/skills/lesson-harvest/SKILL.md',
      'docs/public/known-issues.md',
    ],
  },
  {
    // The Path-B verifier relay contract: the wrapper self-answer guard plus the spawn-time
    // envelope interception that keeps the Claude envelope blind to the real task.
    sources: ['plugin/bin/wt-verifier-cli-guard-hook.mjs', 'plugin/bin/wt-envelope-intercept-hook.mjs'],
    docs: [
      'plugin/agents/opencode-verifier.md',
      'plugin/launch-agents/agents/opencode-verifier.md',
      'plugin/skills/workflow-composer/references/model-and-agent-routing.md',
    ],
  },
  {
    // Routing facts the model-and-agent-routing reference quotes from these modules: the
    // verifier bridge default model and admission snapshot, the verify-wrapper model
    // precedence, the required probes of the bundled compositions, OPENCODE_WORKDIR
    // auto-injection, the user opencode config location, the scaffold fence wiring, and
    // the envelope agentType detection.
    sources: [
      'plugin/bin/wt-opencode-verify.mjs',
      'plugin/bin/lib/executor-defaults.mjs',
      'plugin/bin/lib/host/lane-sandbox.mjs',
      'toolkit/packages/std/src/resolve-effort.ts',
      'toolkit/packages/patterns/src/envelope-contract.ts',
      'toolkit/packages/scaffold/src/scaffold.ts',
      'toolkit/examples/opencode-routing.ts',
      'toolkit/examples/pr-review.workflow.ts',
      'toolkit/examples/docs-audit.workflow.ts',
      'toolkit/examples/coverage-audit.workflow.ts',
      'toolkit/examples/dev-ground.workflow.ts',
    ],
    docs: ['plugin/skills/workflow-composer/references/model-and-agent-routing.md'],
  },
  {
    // api-reference quotes the verifier bridge default model and the fenced agent
    // definitions that omit CLAUDE.md and restrict tools.
    sources: ['plugin/bin/wt-opencode-verify.mjs', 'plugin/bin/lib/executor-defaults.mjs', 'plugin/agents/lean.md', 'plugin/agents/leaf-readonly.md'],
    docs: ['plugin/skills/workflow-composer/references/api-reference.md'],
  },
  {
    // observer-definitions describes how the launcher resolves an observer definitionFile
    // under its local workflow roots.
    sources: ['toolkit/packages/debugger/src/observe-cli.ts', 'toolkit/packages/debugger/src/launch-capabilities.ts'],
    docs: ['plugin/skills/workflow-composer/references/observer-definitions.md'],
  },
  {
    // Knowledge-base/report verification helper CLIs used by fidelity checking.
    sources: ['plugin/bin/wt-memory-index-check.mjs', 'plugin/bin/wt-verdict-cap-check.mjs'],
    docs: ['plugin/agents/fidelity-checker.md', 'plugin/launch-agents/agents/fidelity-checker.md'],
  },
  {
    // Observer pairing verification CLI used by the wave fidelity checker.
    sources: ['plugin/bin/wt-check-observer-pairing.mjs'],
    docs: ['plugin/agents/wave-fidelity-checker.md', 'plugin/launch-agents/agents/wave-fidelity-checker.md'],
  },
  {
    // Shipped SessionStart delegation-ladder injection.
    sources: ['plugin/bin/wt-delegation-ladder-hook.mjs'],
    docs: ['README.md', 'plugin/skills/adopt/SKILL.md', 'plugin/skills/adopt/references/how-to-run-it.md'],
  },
  {
    // Shipped Stop hooks whose operator-facing semantics are documented as known issues/contracts.
    sources: [
      'plugin/bin/wt-actionable-gate-hook.mjs',
      'plugin/bin/wt-actionable-snapshot-producer-hook.mjs',
      'plugin/bin/wt-actionable-snapshot-refresh.mjs',
      // The shipped Depends-on convention the producer falls back to; its rules are documented there.
      'plugin/bin/lib/depends-on-parser.mjs',
      'plugin/bin/wt-registry-heartbeat-hook.mjs',
      'plugin/bin/wt-session-start-registry-hook.mjs',
      'plugin/bin/wt-spawn-registry-scan.mjs',
    ],
    docs: ['docs/public/known-issues.md'],
  },
  {
    // The shipped hooks/guards/monitors written up in the "Shipped Hooks, Guards &
    // Monitors" section — none had a doc surface before.
    sources: ['plugin/bin/wt-work-journal.mjs', 'plugin/bin/lib/work-journal.mjs', 'plugin/bin/lib/work-journal-paths.mjs', 'plugin/bin/lib/work-journal-commands.mjs', 'plugin/bin/lib/host/work-journal-io.mjs'],
    docs: ['docs/public/work-journal.md', 'docs/public/known-issues.md', 'README.md', 'plugin/hooks/README.md', 'plugin/skills/deep-grounding/SKILL.md', 'plugin/skills/planka-tracking/SKILL.md'],
  },
  {
    // The shipped hooks/guards/monitors written up in the "Shipped Hooks, Guards &
    // Monitors" section — none had a doc surface before.
    sources: [
      'plugin/bin/wt-adopt-check-hook.mjs',
      'plugin/bin/wt-label-intent-producer-hook.mjs',
      // Deprecated name kept as a shim so sessions already running when the rename landed do
      // not lose the hook. Same doc surface as the file it delegates to; delete both this line
      // and the shim one release after the rename.
      'plugin/bin/wt-adopt-rules-check-hook.mjs',
      'plugin/bin/wt-env-prerequisite-drift-hook.mjs',
      'plugin/bin/wt-session-env-dedup-hook.mjs',
      'plugin/bin/wt-guard-recurrence-hook.mjs',
      'plugin/bin/wt-lane-saturation-hook.mjs',
      'plugin/bin/wt-lane-consent-gate-hook.mjs',
      'plugin/bin/wt-lane-orphan-watch.mjs',
      'plugin/bin/wt-arc-watch.mjs',
       'plugin/bin/wt-delegate-wake-scan.mjs',
      'plugin/bin/wt-autonomy-arm.mjs',
       'plugin/bin/wt-autonomy-watch.mjs',
       'plugin/bin/lib/session-role.mjs',
       'plugin/bin/lib/queue-snapshot-contract.mjs',
      'plugin/bin/wt-wake-floor.mjs',
      'plugin/bin/wt-cache-keepalive.mjs',
      'plugin/bin/wt-observer.mjs',
      'plugin/bin/wt-check-commit-signatures-hook.mjs',
      'plugin/bin/wt-check-commit-signatures.mjs',
      'plugin/bin/wt-hook-registration-drift-hook.mjs',
      'plugin/bin/wt-lesson-harvest-hook.mjs',
      'plugin/bin/wt-memory-index-check-hook.mjs',
      'plugin/bin/wt-outbound-guard-hook.mjs',
      'plugin/bin/wt-model-fallback-check.mjs',
      'plugin/bin/wt-model-fallback-hook.mjs',
      'plugin/bin/wt-cancelled-call-relay-guard-hook.mjs',
      'plugin/bin/wt-duplicate-pilot-guard-hook.mjs',
      'plugin/bin/wt-probe-claim-guard-hook.mjs',
      'plugin/bin/wt-queue-not-empty-gate-hook.mjs',
      'plugin/bin/wt-observer-pairing-guard-hook.mjs',
      'plugin/bin/wt-rule-edit-horizon-hook.mjs',
      'plugin/bin/wt-rule-convention-guard-hook.mjs',
      'plugin/bin/wt-live-config-tree-guard-hook.mjs',
      'plugin/bin/wt-service-watch.mjs',
       'plugin/bin/wt-spawn-capability-guard-hook.mjs',
       'plugin/bin/wt-spawn-channel-guard-hook.mjs',
       'plugin/bin/wt-spawn-readonly-guard-hook.mjs',
       'plugin/bin/wt-right-sized-spawn-guard-hook.mjs',
       'plugin/bin/wt-workflow-model-guard-hook.mjs',
       'plugin/bin/wt-nested-spawn-guard-hook.mjs',
      'plugin/bin/wt-spawn-shape-guard-hook.mjs',
      'plugin/bin/wt-stale-date-guard-hook.mjs',
      'plugin/bin/wt-shipped-twin-check-hook.mjs',
      'plugin/bin/wt-stale-date-guard.mjs',
      'plugin/bin/wt-command-repeat-check.mjs',
      'plugin/bin/wt-unquoted-tool-glob-guard-hook.mjs',
      'plugin/bin/wt-rm-critical-path-guard-hook.mjs',
      'plugin/bin/wt-suite-lock-bypass-guard-hook.mjs',
      'plugin/bin/wt-zsh-word-split-guard-hook.mjs',
      'plugin/bin/wt-var-colon-modifier-guard-hook.mjs',
       'plugin/bin/wt-merge-chain-guard-hook.mjs',
       'plugin/bin/wt-merge-target-guard-hook.mjs',
       'plugin/bin/wt-concurrent-test-guard-hook.mjs',
       'plugin/bin/wt-piped-gate-exit-code-guard-hook.mjs',
       'plugin/bin/wt-missing-package-script-guard-hook.mjs',
      'plugin/bin/wt-main-guard-hook.mjs',
      'plugin/bin/wt-pipestatus-bash-only-guard-hook.mjs',
      'plugin/bin/wt-find-newermt-format-guard-hook.mjs',
       'plugin/bin/wt-git-commit-backtick-guard-hook.mjs',
       'plugin/bin/wt-stray-tool-markup-guard-hook.mjs',
      'plugin/bin/wt-guard-journal-scan.mjs',
      'plugin/bin/wt-isolated-spawn-report-path-hook.mjs',
      'plugin/bin/wt-pgrep-env-dump-guard-hook.mjs',
      'plugin/bin/wt-propagation-reminder-hook.mjs',
       'plugin/bin/wt-plugin-release-record-guard-hook.mjs',
        'plugin/bin/wt-version-guard-hook.mjs',
        'plugin/bin/wt-gate-evidence-guard-hook.mjs',
        'plugin/bin/wt-release-push-evidence-guard-hook.mjs',
    ],
    docs: ['docs/public/known-issues.md', 'plugin/monitors/README.md', 'README.md'],
  },
]

function mappedPluginBinScripts(manifest: readonly ProvenanceEntry[]): Set<string> {
  return new Set(
    manifest.flatMap((entry) =>
      entry.sources.filter(
        (source) => /^plugin\/bin\/[^/]+\.mjs$/.test(source),
      ),
    ),
  )
}

/** Audit whether shipped plugin/bin executables are all either manifest-mapped or explicitly
 *  recorded with a reason. `missing-doc-surface` is SILENT here on purpose: the gap is then
 *  explicit and reportable, not invisible by omission. */
export function auditPluginBinCoverage(
  shippedScripts: readonly string[],
  manifest: readonly ProvenanceEntry[] = DOCS_PROVENANCE,
  decisions: readonly PluginBinDocDecision[] = PLUGIN_BIN_DOC_DECISIONS,
): PluginBinCoverageAudit {
  const shipped = [...new Set(shippedScripts)].sort()
  const mapped = mappedPluginBinScripts(manifest)
  const decisionCounts = new Map<string, number>()
  const decisionByScript = new Map<string, PluginBinDocDecision>()
  for (const decision of decisions) {
    decisionCounts.set(decision.script, (decisionCounts.get(decision.script) ?? 0) + 1)
    if (!decisionByScript.has(decision.script)) decisionByScript.set(decision.script, decision)
  }

  const unclassified = shipped.filter(
    (script) => !mapped.has(script) && !decisionByScript.has(script),
  )
  const unknownRecordedScripts = [...decisionByScript.keys()]
    .filter((script) => !shipped.includes(script))
    .sort()
  const duplicateRecordedScripts = [...decisionCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([script]) => script)
    .sort()
  const mappedWithoutManifest = decisions
    .filter((decision) => decision.status === 'mapped' && !mapped.has(decision.script))
    .map((decision) => decision.script)
    .sort()
  const nonMappedDecisionsWithManifestEntry = decisions
    .filter((decision) => decision.status !== 'mapped' && mapped.has(decision.script))
    .map((decision) => decision.script)
    .sort()
  const manifestScriptsWithoutMappedDecision = [...mapped]
    .filter((script) => decisionByScript.get(script)?.status !== 'mapped')
    .sort()

  return {
    unclassified,
    unknownRecordedScripts,
    duplicateRecordedScripts,
    mappedWithoutManifest,
    nonMappedDecisionsWithManifestEntry,
    manifestScriptsWithoutMappedDecision,
  }
}

/** The doc surfaces mapped to any of `changedFiles` (repo-relative), deduped,
 *  in manifest order. Empty array = no mapped module touched → the caller
 *  skips the docs-alignment lens. Pure path matching — no fs access, safe
 *  inside the workflow sandbox. Matching semantics: an entry ending in '/'
 *  covers its whole subtree; any other entry is an EXACT file path — never a
 *  string prefix, so a same-stem sibling (`lint.tsx` vs the mapped `lint.ts`)
 *  cannot false-trigger the lens (review finding, run wf_0decbfe8-7e4).
 *  `manifest` defaults to the bundled DOCS_PROVENANCE (dwt paths); pr-review's
 *  launch-time `provenance` knob passes an external repo's manifest here — it
 *  REPLACES the bundled one for the whole match (never merged). */
export function docsForChangedFiles(
  changedFiles: readonly string[],
  manifest: readonly ProvenanceEntry[] = DOCS_PROVENANCE,
): string[] {
  const out: string[] = []
  for (const entry of manifest) {
    const touched = changedFiles.some((f) =>
      entry.sources.some((source) =>
        source.endsWith('/') ? f.startsWith(source) : f === source,
      ),
    )
    if (!touched) continue
    for (const doc of entry.docs) if (!out.includes(doc)) out.push(doc)
  }
  return out
}
