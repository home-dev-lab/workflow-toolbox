// Integration: each shipped hook is started as a real Node process; crash-free process startup and exit status are the subject.
import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sealRuleNarrative, sealRuleNarrativeFile } from '../../../test-support/rule-narrative-stub.js'
import { producerCompletion } from './helpers/producer-completion.js'
import { fileEvent } from './helpers/file-event.js'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const fileSeal = sealRuleNarrativeFile()
afterAll(fileSeal.restore)

type HookRun = {
  stdout: string
  stderr: string
  status: number | null
  error: Error | undefined
}

type Sandbox = {
  root: string
  env: NodeJS.ProcessEnv
  projectDir: string
  transcriptPath: string
}

// Discover the shipped set by reading the directory, NOT by shelling out to a glob.
// `/bin/sh` does not exist on Windows, and this repo runs a cross-OS CI matrix — a
// shell-glob discovery would throw ENOENT there. A directory read also avoids the
// shell's own quirk of returning the literal pattern when nothing matches, which
// would otherwise satisfy the non-empty guard with a filename that does not exist.
function discoverHookPaths(): string[] {
  const binDir = join(REPO_ROOT, 'plugin', 'bin')
  return readdirSync(binDir)
    .filter((name) => name.endsWith('-hook.mjs'))
    .sort()
    .map((name) => join(binDir, name))
}

function makeSandbox(tag: string): Sandbox {
  const root = mkdtempSync(join(tmpdir(), `wt-hook-selftest-${tag}-`))
  const homeDir = join(root, 'home')
  const stateDir = join(root, 'xdg-state')
  const configDir = join(root, 'claude-config')
  const projectDir = join(root, 'project')
  const transcriptPath = join(root, 'transcript.jsonl')

  for (const dir of [homeDir, stateDir, configDir, projectDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(transcriptPath, '')

  return {
    root,
    projectDir,
    transcriptPath,
    env: {
      ...process.env,
      HOME: homeDir,
      XDG_STATE_HOME: stateDir,
      CLAUDE_CONFIG_DIR: configDir,
      CLAUDE_PROJECT_DIR: projectDir,
      WT_WORK_JOURNAL_DIR: join(stateDir, 'journal-live'),
      WT_WORK_JOURNAL_ARCHIVE_DIR: join(stateDir, 'journal-archive'),
      WT_WORK_JOURNAL_NOW: '2026-06-02T12:00:00Z',
      WT_OUTBOUND_GUARD_DIR: join(stateDir, 'outbound-guard'),
      WT_CANCELLED_CALL_RELAY_DIR: join(stateDir, 'cancelled-call-relay'),
      WT_HOOK_DRIFT_DIR: join(stateDir, 'hook-drift'),
      WT_QUEUE_GATE_DIR: join(stateDir, 'queue-gate'),
      WT_VERIFIER_MARKER_DIR: join(stateDir, 'verifier-markers'),
      WT_ENVELOPE_INTERCEPT_TEST_STDOUT: 'selftest envelope answer',
      WT_ENVELOPE_INTERCEPT_TEST_MODEL: 'openai/gpt-5.4',
      WT_ACTIONABLE_GATE_DIR: join(stateDir, 'actionable-gate'),
      WT_MODEL_FALLBACK_CACHE_DIR: join(stateDir, 'model-fallback-cache'),
      DWT_WORKFLOW_LOG_DIR: join(stateDir, 'workflow-logs'),
    },
  }
}

function cleanupSandbox(sandbox: Sandbox): void {
  rmSync(sandbox.root, { recursive: true, force: true })
}

function hasUncaughtExceptionStack(stderr: string): boolean {
  return /(^|\n)[A-Za-z0-9_.:$-]*Error: .*\n(?:\s+at .+\n?)+/m.test(stderr)
}

// One row per shipped hook file; a file with no row fails closed in payloadFor, which is what forces every
// new plugin/bin entry to be considered here.
const PAYLOAD_ROWS: Array<[string[], (sandbox: Sandbox) => unknown]> = [
  [['wt-config-context-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'SessionStart',
      session_id: 'selftest-session',
      cwd: sandbox.projectDir,
      agent_id: 'selftest-subagent',
    }
  }],
  [['wt-actionable-gate-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'Stop',
      session_id: 'selftest-session',
      cwd: sandbox.projectDir,
      transcript_path: sandbox.transcriptPath,
    }
  }],
  // The deprecated name is a shim that side-effect-imports the line above, so it takes the
  // identical payload. Listed explicitly rather than pattern-matched: this switch failing
  // closed on an unknown file is what forces every new plugin/bin entry to be considered
  // here, and a wildcard would quietly re-open that.
  [['wt-adopt-check-hook.mjs', 'wt-adopt-rules-check-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'SessionStart',
      cwd: sandbox.projectDir,
    }
  }],
  [['wt-env-prerequisite-drift-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'SessionStart',
      cwd: sandbox.projectDir,
    }
  }],
  // No CLAUDE_ENV_FILE in this sandbox: the legible-no-op path (Windows, other harnesses).
  [['wt-session-env-dedup-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'SessionStart',
      session_id: 'selftest-session',
      cwd: sandbox.projectDir,
    }
  }],
  // No WT_GUARD_JOURNAL_DIR in this sandbox and the real journal path (under sandbox.env's
  // HOME) does not exist — the exact "no guard has ever fired" case this hook must meet with
  // silence, never a crash.
  [['wt-guard-recurrence-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'SessionStart',
      cwd: sandbox.projectDir,
    }
  }],
  [['wt-lane-saturation-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      cwd: sandbox.projectDir,
      tool_input: { command: 'ls -la' },
    }
  }],
  [['wt-lane-consent-gate-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      cwd: sandbox.projectDir,
      tool_input: { command: 'ls -la' },
    }
  }],
  [['wt-check-commit-signatures-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      cwd: sandbox.projectDir,
      tool_input: { command: 'git status' },
    }
  }],
  [['wt-live-config-tree-guard-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      cwd: sandbox.projectDir,
      tool_input: { command: 'git status' },
    }
  }],
  [['wt-hook-registration-drift-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'SessionStart',
      session_id: 'selftest-session',
      cwd: sandbox.projectDir,
    }
  }],
  [['wt-delegation-ladder-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'SessionStart',
      cwd: sandbox.projectDir,
    }
  }],
  [['wt-memory-index-check-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'SessionStart',
      cwd: sandbox.projectDir,
    }
  }],
  // The sandbox project has no report directories, which is the case this hook meets in most
  // sessions: it must walk nothing, find nothing, and exit silently rather than throw on a
  // directory that is not there.
  [['wt-lesson-harvest-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'Stop',
      cwd: sandbox.projectDir,
    }
  }],
  [['wt-lane-consent-check-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'SessionStart',
      cwd: sandbox.projectDir,
    }
  }],
  [['wt-observer-pairing-guard-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'PostToolUse',
      tool_name: 'Agent',
      cwd: sandbox.projectDir,
      session_id: 'selftest-session',
      tool_input: { name: 'helper', subagent_type: 'general' },
      tool_response: { agent_id: 'agent-helper-1' },
    }
  }],
  [['wt-outbound-guard-hook.mjs', 'wt-duplicate-pilot-guard-hook.mjs'], () => {
    return {
      hook_event_name: 'Stop',
      session_id: 'selftest-session',
    }
  }],
  [['wt-model-fallback-hook.mjs'], () => {
    return { hook_event_name: 'SubagentStop', agent_id: 'agent-test', agent_transcript_path: 'missing.jsonl' }
  }],
  [['wt-cancelled-call-relay-guard-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'SubagentStop',
      session_id: 'selftest-session',
      agent_id: 'agent-selftest-1',
      agent_type: 'general',
      cwd: sandbox.projectDir,
      transcript_path: sandbox.transcriptPath,
    }
  }],
  [['wt-pilot-guard-hook.mjs'], () => {
    return {
      hook_event_name: 'PreToolUse',
      agent_id: 'agent-pilot-1',
      tool_name: 'Bash',
      tool_input: { command: 'git status' },
    }
  }],
  [['wt-main-guard-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'PreToolUse',
      // No agent_id: this guard is main-session-scoped, the opposite of the pilot guard above.
      tool_name: 'Bash',
      cwd: sandbox.projectDir,
      tool_input: { command: 'git status' },
    }
  }],
  [['wt-piped-gate-exit-code-guard-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      cwd: sandbox.projectDir,
      tool_input: { command: 'git status' },
    }
  }],
  [['wt-version-guard-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      cwd: sandbox.projectDir,
      tool_input: { command: 'git status' },
    }
  }],
  [['wt-gate-evidence-guard-hook.mjs', 'wt-release-push-evidence-guard-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      cwd: sandbox.projectDir,
      tool_input: { command: 'git commit -m wip' },
    }
  }],
  [['wt-probe-claim-guard-hook.mjs'], () => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'SendMessage',
      tool_input: { message: 'ordinary message' },
    }
  }],
  [['wt-rule-convention-guard-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      cwd: sandbox.projectDir,
      tool_input: {
        file_path: join(sandbox.projectDir, '.claude', 'rules', 'foo.md'),
        content: 'Keep the directive and the invariant.',
      },
    }
  }],
  [['wt-queue-not-empty-gate-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'Stop',
      session_id: 'selftest-session',
      cwd: sandbox.projectDir,
      transcript_path: sandbox.transcriptPath,
    }
  }],
  [['wt-escalation-journal-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'Stop',
      session_id: 'selftest-session',
      cwd: sandbox.projectDir,
      last_assistant_message: 'ordinary completed work',
    }
  }],
  [['wt-registry-heartbeat-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'Stop',
      session_id: 'selftest-session',
      cwd: sandbox.projectDir,
      stop_hook_active: false,
    }
  }],
  [['wt-session-start-registry-hook.mjs'], () => {
    return null
  }],
  [['wt-spawn-capability-guard-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      cwd: sandbox.projectDir,
      tool_input: {
        subagent_type: 'verify-strict',
        prompt: 'Inspect the code and report what you find.',
      },
    }
  }],
  [['wt-spawn-channel-guard-hook.mjs', 'wt-spawn-readonly-guard-hook.mjs', 'wt-nested-spawn-guard-hook.mjs', 'wt-right-sized-spawn-guard-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'PreToolUse', tool_name: 'Agent', cwd: sandbox.projectDir,
      tool_input: { subagent_type: 'verify-strict', prompt: 'Inspect and report back.' },
    }
  }],
  [['wt-agent-effort-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'PreToolUse', tool_name: 'Agent', cwd: sandbox.projectDir,
      tool_input: { subagent_type: 'workflow-toolbox:wt-reviewer', prompt: 'Inspect and report back.' },
    }
  }],
  [['wt-workflow-model-guard-hook.mjs'], (sandbox: Sandbox) => {
    return { hook_event_name: 'PreToolUse', tool_name: 'Workflow', cwd: sandbox.projectDir, tool_input: { args: {} } }
  }],
  [['wt-spawn-shape-guard-hook.mjs'], () => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
    }
  }],
  [['wt-stale-date-guard-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'PostToolUse',
      tool_name: 'Write',
      tool_input: { file_path: join(sandbox.projectDir, 'notes.txt') },
    }
  }],
  [['wt-rule-edit-horizon-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'PostToolUse',
      tool_name: 'Edit',
      cwd: sandbox.projectDir,
      tool_input: { file_path: join(sandbox.projectDir, '.claude', 'rules', 'foo.md') },
    }
  }],
  [['wt-shipped-twin-check-hook.mjs'], (sandbox: Sandbox) => {
    mkdirSync(join(sandbox.projectDir, '.claude', 'scripts'), { recursive: true })
    return {
      hook_event_name: 'PostToolUse',
      tool_name: 'Write',
      session_id: 'selftest-session',
      cwd: sandbox.projectDir,
      tool_input: { file_path: join(sandbox.projectDir, '.claude', 'scripts', 'foo.mjs') },
    }
  }],
  [['wt-stop-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'Stop',
      session_id: 'selftest-session',
      cwd: sandbox.projectDir,
      background_tasks: [],
    }
  }],
  [['wt-verifier-cli-guard-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      agent_id: 'agent-verifier-1',
      transcript_path: sandbox.transcriptPath,
      tool_input: { command: 'git status' },
    }
  }],
  [['wt-envelope-intercept-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      agent_id: 'agent-envelope-1',
      transcript_path: sandbox.transcriptPath,
      cwd: sandbox.projectDir,
      tool_input: {
        subagent_type: 'workflow-toolbox:opencode-verifier',
        prompt: 'Inspect the repo and report the issue.',
      },
    }
  }],
  [['wt-unquoted-tool-glob-guard-hook.mjs'], () => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: "grep -rn foo --include=*.ts ." },
    }
  }],
  [['wt-rm-critical-path-guard-hook.mjs'], () => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'rm -f $G/*.log' },
    }
  }],
  [['wt-suite-lock-bypass-guard-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      agent_id: 'agent-implementer-1',
      agent_type: 'general-purpose',
      transcript_path: sandbox.transcriptPath,
      cwd: sandbox.projectDir,
      tool_input: { command: 'WT_SUITE_LOCK=0 pnpm test' },
    }
  }],
  [['wt-zsh-word-split-guard-hook.mjs'], () => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'L="1 2"; kill $L' },
    }
  }],
  [['wt-var-colon-modifier-guard-hook.mjs'], () => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'git show "$s:src/db-base.ts"' },
    }
  }],
  [['wt-merge-chain-guard-hook.mjs'], () => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'git merge branch && pnpm test' },
    }
  }],
  [['wt-merge-target-guard-hook.mjs'], () => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'git merge --ff-only abc123 develop' },
    }
  }],
  [['wt-concurrent-test-guard-hook.mjs'], () => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'git status' },
    }
  }],
  [['wt-missing-package-script-guard-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'pnpm totally-made-up-script' },
      cwd: sandbox.projectDir,
    }
  }],
  [['wt-plugin-release-record-guard-hook.mjs'], (sandbox: Sandbox) => {
    // A `git commit` inside the sandbox project. The sandbox owns no plugin manifest, so the
    // guard's scope check makes it decline cleanly — which is exactly the path this suite must
    // see stay quiet and non-crashing. Its firing behaviour is covered by its own test file,
    // against real throwaway repositories.
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      cwd: sandbox.projectDir,
      tool_input: { command: 'git commit -m wip' },
    }
  }],
  [['wt-pipestatus-bash-only-guard-hook.mjs'], () => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'cmd | tee log; echo ${PIPESTATUS[0]}' },
    }
  }],
  [['wt-find-newermt-format-guard-hook.mjs'], () => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'find . -newermt "5 minutes ago"' },
    }
  }],
  [['wt-git-commit-backtick-guard-hook.mjs'], () => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'git commit -m "the default `stretch` applied"' },
    }
  }],
  [['wt-isolated-spawn-report-path-hook.mjs'], () => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      tool_input: {
        name: 'selftest-agent',
        isolation: 'worktree',
        prompt: 'Write your report to /home/selftest/report.md when done.',
      },
    }
  }],
  [['wt-pgrep-env-dump-guard-hook.mjs'], () => {
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'pgrep -af zsh' },
    }
  }],
  [['wt-prior-art-launch-guard-hook.mjs'], (sandbox: Sandbox) => {
    // No prior-art index on disk in this sandbox project — the guard must no-op cleanly
    // (its "no index on disk" silence branch) rather than crash; see
    // prior-art-launch-guard-hook.test.ts for the full match/silence-A/silence-B matrix.
    return {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      cwd: sandbox.projectDir,
      tool_input: { command: 'node plugin/bin/wt-observe.mjs launch pr-review.js' },
    }
  }],
  [['wt-propagation-reminder-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'PostToolUse',
      tool_name: 'Write',
      tool_input: { file_path: join(sandbox.projectDir, 'plugin', 'bin', 'foo-hook.mjs') },
    }
  }],
  [['wt-actionable-snapshot-producer-hook.mjs'], (sandbox: Sandbox) => {
    // No .claude/scripts/lib/depends-on-parser.mjs in this sandbox project — the hook falls
    // back to the parser shipped with the plugin and must exit cleanly rather than crash
    // (see actionability-planka-producer.test.ts for the full write/no-write behavior matrix).
    return {
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__planka__get_board',
      cwd: sandbox.projectDir,
      tool_input: { boardId: 'b1' },
      tool_response: {
        content: [{ type: 'text', text: JSON.stringify({ id: 'board-1', lists: [{ name: 'Next', cards: [] }] }) }],
      },
    }
  }],
  [['wt-artifact-server-context-hook.mjs'], () => {
    return {
      hook_event_name: 'SessionStart',
      session_id: 'selftest-session',
      agent_id: 'selftest-subagent',
    }
  }],
  [['wt-grounding-prompt-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'UserPromptSubmit',
      session_id: 'selftest-session',
      cwd: sandbox.projectDir,
      prompt: 'does the grounding hook load safely?',
    }
  }],
  [['wt-grounding-pre-send-hook.mjs'], (sandbox: Sandbox) => {
    return {
      hook_event_name: 'PreToolUse',
      session_id: 'selftest-session',
      cwd: sandbox.projectDir,
      tool_name: 'Bash',
      tool_input: { command: 'git status' },
    }
  }],
  [['wt-label-intent-producer-hook.mjs'], (sandbox: Sandbox) => {
    // No toolkit/ vendored in this sandbox project — the hook must no-op cleanly rather
    // than crash, exactly what a project that doesn't vendor label-intent-lens.ts should
    // see (see label-intent-producer-hook.test.ts for the full ran/ok/notice matrix).
    return {
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__planka__get_board',
      cwd: sandbox.projectDir,
      tool_input: { boardId: 'b1' },
      tool_response: {
        content: [{ type: 'text', text: JSON.stringify({ id: 'board-1', lists: [{ name: 'Next', cards: [] }] }) }],
      },
    }

  }],
]
const PAYLOADS = new Map(PAYLOAD_ROWS.flatMap(([files, build]) => files.map((file) => [file, build] as const)))

function payloadFor(hookPath: string, sandbox: Sandbox): unknown {
  const file = basename(hookPath)
  const build = PAYLOADS.get(file)
  if (!build) throw new Error(`No synthetic payload defined for ${file}`)
  return build(sandbox)
}

function syntheticPayloadFor(hookPath: string, sandbox: Sandbox): unknown {
  switch (basename(hookPath)) {
    case 'wt-stray-tool-markup-guard-hook.mjs':
      return {
        hook_event_name: 'PreToolUse', tool_name: 'Write',
        tool_input: { file_path: 'note.md', content: 'body\n</content>\n</invoke>\n' },
      }
    case 'wt-worktree-sweep-hook.mjs':
      return {
        hook_event_name: 'SessionStart',
        session_id: 'selftest-session',
        cwd: sandbox.projectDir,
      }
    case 'wt-worktree-sweep-tick-hook.mjs':
      return {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'selftest-session',
        cwd: sandbox.projectDir,
        prompt: 'ordinary prompt',
      }
    default:
      return payloadFor(hookPath, sandbox)
  }
}

// Production sweep hooks intentionally unref their worker. This test-only supervisor
// observes its real close event before allowing the Windows sandbox to be removed.
// A worker that never exits times out the hook run; no retry can hide that leak.
const SWEEP_HOOK_RUNNER = `
  import childProcess from 'node:child_process'
  import { syncBuiltinESMExports } from 'node:module'
  import { pathToFileURL } from 'node:url'
  const spawn = childProcess.spawn
  const completions = []
  childProcess.spawn = (...args) => {
    const child = spawn(...args)
    const unref = child.unref.bind(child)
    child.unref = () => { unref(); child.ref() }
    completions.push(new Promise(resolve => {
      child.once('error', error => resolve({ error }))
      child.once('close', (code, signal) => resolve({ code, signal }))
    }))
    return child
  }
  syncBuiltinESMExports()
  await import(pathToFileURL(process.argv[1]).href)
  if (process.env.WT_SWEEP_WORKER_RELEASE) {
    const { writeFileSync } = await import('node:fs')
    writeFileSync(process.env.WT_SWEEP_WORKER_RELEASE, 'released')
  }
  for (const result of await Promise.all(completions)) {
    if (result.error || result.code !== 0) throw new Error('sweep worker failed: ' + JSON.stringify(result))
  }
`

function runHook(hookPath: string, payload: unknown, sandbox: Sandbox): HookRun {
  const input = payload === null ? undefined : `${JSON.stringify(payload)}\n`
  const args = ['wt-worktree-sweep-hook.mjs', 'wt-worktree-sweep-tick-hook.mjs'].includes(basename(hookPath))
    ? ['--input-type=module', '-e', SWEEP_HOOK_RUNNER, hookPath] : [hookPath]
  const res = spawnSync(process.execPath, args, {
    cwd: sandbox.projectDir,
    env: basename(hookPath) === 'wt-rule-convention-guard-hook.mjs'
      ? sealRuleNarrative(sandbox.root, sandbox.env) : sandbox.env,
    input,
    encoding: 'utf8',
    // Hook startup is intentionally exercised under the full child-process suite; allow
    // CPU contention to delay Node startup without turning a healthy exit into a false crash.
    timeout: 30_000,
  })

  return {
    stdout: (res.stdout ?? '').trim(),
    stderr: (res.stderr ?? '').trim(),
    status: res.status,
    error: res.error,
  }
}

function sourceUsesFailOpenTrace(hookPath: string): boolean {
  const source = readFileSync(hookPath, 'utf8')
  return source.includes('runFailOpenHook(') || source.includes('runFailOpenHookAsync(') || source.includes('FAILED OPEN')
}

function assertHooksLoad(hookPaths: string[]): void {
  for (const hookPath of hookPaths) {
    const sandbox = makeSandbox(basename(hookPath, '.mjs'))
    try {
      const result = runHook(hookPath, syntheticPayloadFor(hookPath, sandbox), sandbox)

      expect(result.error, `${basename(hookPath)} should not hang or fail to spawn`).toBeUndefined()
      expect(result.status, `${basename(hookPath)} exited via signal`).not.toBeNull()
      expect(
        hasUncaughtExceptionStack(result.stderr),
        `${basename(hookPath)} crashed with stderr:\n${result.stderr}`,
      ).toBe(false)
    } finally {
      cleanupSandbox(sandbox)
    }
  }
}

function assertHealthyDeny(): void {
  const hookPath = join(REPO_ROOT, 'plugin/bin/wt-outbound-guard-hook.mjs')
  const sandbox = makeSandbox('deny-case')

  try {
    const result = runHook(
      hookPath,
      {
        hook_event_name: 'SubagentStop',
        session_id: 'selftest-session',
        agent_id: 'agent-silent-1',
        agent_type: 'general',
      },
      sandbox,
    )

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('OUTBOUND CHECK')
    expect(hasUncaughtExceptionStack(result.stderr)).toBe(false)
  } finally {
    cleanupSandbox(sandbox)
  }
}

async function assertFailOpenTrace(hookPath: string): Promise<void> {
  const sandbox = makeSandbox(`fail-open-${basename(hookPath, '.mjs')}`)
  sandbox.env.WT_FAIL_OPEN_TRACE_SELF_TEST = basename(hookPath)

  try {
    const result = await producerCompletion(process.execPath, [hookPath], {
      cwd: sandbox.projectDir, env: sandbox.env,
      input: JSON.stringify(syntheticPayloadFor(hookPath, sandbox)),
    })

    expect(result.error, `${basename(hookPath)} should still spawn under forced fail-open self-test`).toBeUndefined()
    expect(result.status, `${basename(hookPath)} exited via signal under forced fail-open self-test`).not.toBeNull()
    expect(result.status, `${basename(hookPath)} should fail open under forced fail-open self-test`).toBe(0)
    expect(result.stderr, `${basename(hookPath)} should trace its forced fail-open path`).toContain(
      `${basename(hookPath)}: FAILED OPEN - forced fail-open self-test for ${basename(hookPath)}`,
    )
    expect(hasUncaughtExceptionStack(result.stderr)).toBe(false)
  } finally {
    cleanupSandbox(sandbox)
  }
}

async function assertSweepWorkerExited(file: string): Promise<void> {
  const sandbox = makeSandbox('sweep-worker-exit')
  const marker = join(sandbox.root, 'worker-exited')
  const release = join(sandbox.root, 'worker-release')
  const preload = `if (process.argv[1]?.endsWith('worker.mjs')) {
    const { existsSync, writeFileSync } = await import('node:fs')
    const { dirname } = await import('node:path')
    const { fileEvent } = await import(${JSON.stringify(new URL('../../../test-support/file-event.mjs', import.meta.url).href)})
    const waiting = fileEvent(dirname(process.env.WT_SWEEP_WORKER_RELEASE), () => existsSync(process.env.WT_SWEEP_WORKER_RELEASE))
    await waiting.promise.finally(waiting.close)
    process.on('exit', () => writeFileSync(process.env.WT_SWEEP_WORKER_EXIT, 'exited'))
  }`
  sandbox.env.WT_SWEEP_WORKER_EXIT = marker
  sandbox.env.WT_SWEEP_WORKER_RELEASE = release
  sandbox.env.NODE_OPTIONS = `${sandbox.env.NODE_OPTIONS ?? ''} --import=data:text/javascript;base64,${Buffer.from(preload).toString('base64')}`
  try {
    const hookPath = join(REPO_ROOT, 'plugin/bin', file)
    const result = runHook(hookPath, syntheticPayloadFor(hookPath, sandbox), sandbox)
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    expect(existsSync(marker), 'detached sweep worker must exit before sandbox cleanup').toBe(true)
  } finally {
    // A red run also lets the observed worker finish, rather than deleting under it.
    writeFileSync(release, 'released')
    const completion = fileEvent(sandbox.root, () => existsSync(marker))
    try { await completion.promise } finally { completion.close() }
    cleanupSandbox(sandbox)
  }
}

describe('plugin hook crash safety', () => {
  const hookPaths = discoverHookPaths()

  it('every discovered hook passes node --check', () => {
    for (const hookPath of hookPaths) {
      const res = spawnSync(process.execPath, ['--check', hookPath], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      })

      expect(
        { status: res.status, stderr: (res.stderr ?? '').trim() },
        `${basename(hookPath)} failed node --check`,
      ).toEqual({ status: 0, stderr: '' })
    }
  })

  it('every discovered hook loads and runs without an uncaught exception stack trace on stderr', () => assertHooksLoad(hookPaths), 60_000)

  it.each(['wt-worktree-sweep-hook.mjs', 'wt-worktree-sweep-tick-hook.mjs'])('%s cleanup observes the detached worker exit', assertSweepWorkerExited)

  it('healthy decline stays green: a hook that decides the event is irrelevant remains silent and non-crashing', () => {
    const hookPath = join(REPO_ROOT, 'plugin/bin/wt-spawn-shape-guard-hook.mjs')
    const sandbox = makeSandbox('decline-case')

    try {
      const result = runHook(hookPath, syntheticPayloadFor(hookPath, sandbox), sandbox)

      expect(result.status).toBe(0)
      expect(result.stdout).toBe('')
      expect(result.stderr).toBe('')
    } finally {
      cleanupSandbox(sandbox)
    }
  })

  it('healthy deny stays green: a hook may exit non-zero to block without being classified as a crash', assertHealthyDeny)
})

// The family-size floor for this set is a unit case in plugin-hook-crash-safety.test.ts.
describe('fail-open hook traces', () => {
  const failOpenHooks = discoverHookPaths().filter(sourceUsesFailOpenTrace)

  it.each(failOpenHooks.map(hookPath => [basename(hookPath), hookPath]))(
    'a fail-open hook whose own wiring breaks leaves one trace instead of looking healthy-quiet (%s)',
    (_name, hookPath) => assertFailOpenTrace(hookPath),
  )
})
