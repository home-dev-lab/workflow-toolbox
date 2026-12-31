#!/usr/bin/env node
// session-start-registry — at session start, ANSWER the question instead of reminding someone
// to ask it.
//
// A periodic scan has to be armed, and anything that has to be armed eventually is not — that is
// discipline wearing a mechanism's clothes. This hook runs the scan itself, at the one moment
// that fires without anyone remembering: the start of a session.
//
// It covers the gap a session cannot see by definition — what happened while it was dead. An
// agent that froze, hit a quota wall, or died with the machine leaves an entry that nothing ever
// closed; the next session opens already knowing.
//
// It does NOT cover mid-session silence (an agent going quiet at 3am while the session runs).
// Only a periodic loop does, which is why the reminder to arm one is emitted alongside — and
// stated as what it is, not as coverage already obtained.
//
// Never blocks, never fails a session start: any internal error exits 0 but leaves one trace on
// stderr. A session-start hook that can break session start is not worth its output.
//
// SHIPPED (plugin/bin/): registered on SessionStart in plugin/.claude-plugin/plugin.json. Reads
// the registry written by wt-outbound-guard-hook.mjs, via its sibling scan script
// wt-spawn-registry-scan.mjs (resolved relative to THIS file, not a hardcoded project path).

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runFailOpenHook } from './lib/fail-open-trace.mjs';
import { pluginRootState } from './lib/plugin-root-state.mjs';
import { isCompactSource } from './lib/session-start-source.mjs';
import { naturalExit } from './lib/natural-exit.mjs';
import { readHookPayload } from './lib/host/read-hook-payload.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCAN = join(HERE, 'wt-spawn-registry-scan.mjs');
const OWN_ROOT = join(HERE, '..');

let payload;

function main() {
  if (typeof payload?.agent_id === 'string' && payload.agent_id) return;
  const state = pluginRootState({ ownRoot: OWN_ROOT, projectDir: payload?.cwd, event: 'SessionStart',
    invokedEvent: payload?.hook_event_name, invokedScript: fileURLToPath(import.meta.url) });
  writePluginRootNotice(state);
  if (!existsSync(SCAN)) return;

  const { sessionId, scanArgs } = sessionScanArgs();
  const res = spawnSync(process.execPath, scanArgs, {
    encoding: 'utf8',
    timeout: 10_000,
  });
  writeUnfinishedArcs(res);
  writeStandingCoverage(sessionId);
}

function writePluginRootNotice(state) {
  if (state.kind === 'stale') {
    process.stdout.write(`STALE PLUGIN VERSION: running ${state.name} v${state.runningVersion} from ${state.runningRoot}; `
      + `a different version is installed: v${state.installedVersion} at ${state.installedRoot}. `
      + 'Use /reload-plugins or restart to load the installed version; monitors keep the old root until a restart; '
      + 'non-interactive sessions keep MCP servers on the old path.\n');
  } else if (state.kind === 'ambiguous-installed') {
    process.stdout.write(`PLUGIN VERSION UNKNOWN: running ${state.name} from ${state.runningRoot}; `
      + 'cannot tell which installed copy the harness would load from the applicable registry entries. '
      + 'Check the installed plugin scopes before using /reload-plugins or restarting.\n');
  } else if (state.kind === 'settings-double') {
    process.stdout.write(`DUPLICATE HOOK REGISTRATION: settings-registered hooks at ${state.runningRoot} overlap `
      + `with enabled installed plugin ${state.key} at ${state.installedRoot}: ${state.duplicates.join(', ')}. `
      + `Remove those settings registrations or run claude plugin disable ${state.key}.\n`);
  }
}

function sessionScanArgs() {
  const sessionId = typeof payload?.session_id === 'string' && payload.session_id ? payload.session_id : null;
  const scanArgs = [SCAN];
  if (sessionId) scanArgs.push('--session', sessionId);
  scanArgs.push('--quiet-min', '20');
  return { sessionId, scanArgs };
}

function writeUnfinishedArcs(res) {
  // Exit 1 means the scan found open + silent agents. Anything else (0 = clean, 2 = no registry,
  // null = timeout/crash) is not worth spending a session's context on.
  if (res.status === 1 && res.stdout) {
    process.stdout.write(
      'UNFINISHED AGENT ARCS from a previous session — the spawn registry has entries that were '
      + 'never closed. Nothing fires when an agent freezes or is killed, so these are exactly the '
      + 'cases no notification could have reported:\n\n'
      + res.stdout.trim()
      + '\n\nBefore relying on any of these, ASK each one (SendMessage). A substantive reply means '
      + 'it was working; "resumed from transcript" means it had died and is now back with its '
      + 'context. Close the loop either way.\n'
    );
  }
}

function writeStandingCoverage(sessionId) {
  // The standing gap, stated once, plainly. This hook sees only what happened BEFORE now. Once is at
  // the session start: after a compaction only the defects above are worth re-reading.
  if (isCompactSource(payload)) return;
  process.stdout.write(
    'Agent-liveness coverage: the spawn registry is checked at session start (just done). '
    + 'Mid-session silence is NOT covered unless a periodic scan is running — arm one if agents '
    + `will be working unattended: node ${SCAN} --session ${sessionId || '<session-id>'} --quiet-min 20\n`
  );
}

readHookPayload(process.stdin, (input) => {
  payload = input || {};
  runFailOpenHook('wt-session-start-registry-hook.mjs', main);
  naturalExit(0, process.stdin);
});
