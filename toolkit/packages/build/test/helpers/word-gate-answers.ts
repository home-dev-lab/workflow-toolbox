// One call on which each gated hook gives its own answer in the world of word-gate-world.ts: a refusal wherever the
// hook refuses, its warning or its written trace otherwise. `says` is matched against that answer.
export interface JudgedCall {
  command: string
  says: RegExp
  /** What the host adds beside the command. */
  payload?: Record<string, unknown>
  /** The hook only warns until it has fired this many times. */
  earlierFirings?: number
  /** The answer needs what Windows does not have (a `ps` or `pgrep` script node can start, a zsh in SHELL): there, only equality is asserted. */
  posixOnly?: true
}

const DENY = /"permissionDecision":"deny"/

export const ANSWERS: Record<string, JudgedCall> = {
  'PreToolUse wt-check-commit-signatures-hook.mjs': { command: 'git push public main', says: DENY },
  'PreToolUse wt-lane-saturation-hook.mjs': { command: 'opencode run -m x < /dev/null', says: DENY, posixOnly: true },
  'PreToolUse wt-lane-consent-gate-hook.mjs': { command: 'opencode run --model openai/any-model review < /dev/null', says: DENY },
  'PreToolUse wt-unquoted-tool-glob-guard-hook.mjs': { command: 'grep -rn foo --include=*.ts .', says: /glob/ },
  'PreToolUse wt-suite-lock-bypass-guard-hook.mjs': { command: 'WT_SUITE_LOCK=0 pnpm test', says: /suite/, payload: { agent_id: 'delegate-1' } },
  'PreToolUse wt-zsh-word-split-guard-hook.mjs': { command: 'FILES=$(git diff --name-only); for f in $FILES; do wc -l "$f"; done', says: /zsh/, posixOnly: true },
  'PreToolUse wt-pipestatus-bash-only-guard-hook.mjs': { command: 'cmd | tee log; echo "${PIPESTATUS[0]}"', says: /BASH-ONLY/ },
  'PreToolUse wt-find-newermt-format-guard-hook.mjs': { command: 'find . -newermt "5 minutes ago"', says: /newermt/ },
  'PreToolUse wt-git-commit-backtick-guard-hook.mjs': { command: 'git commit -m "the default `stretch` applied"', says: /backtick/i },
  'PreToolUse wt-var-colon-modifier-guard-hook.mjs': { command: 'git show "$s:src/file.ts"', says: /modifier/ },
  'PreToolUse wt-merge-chain-guard-hook.mjs': { command: 'pnpm test; git commit -m x', says: /commit-chain guard/ },
  'PreToolUse wt-merge-target-guard-hook.mjs': { command: 'git merge source target', says: /merge/ },
  'PreToolUse wt-concurrent-test-guard-hook.mjs': { command: 'pnpm vitest run', says: /blocked|warned|deny/, posixOnly: true },
  'PreToolUse wt-piped-gate-exit-code-guard-hook.mjs': { command: 'pnpm test | tail -5; echo $?', says: /exit/ },
  'PreToolUse wt-missing-package-script-guard-hook.mjs': { command: 'pnpm nosuch', says: /nosuch/ },
  'PreToolUse wt-prior-art-launch-guard-hook.mjs': { command: 'node wt-observe.mjs launch foo.js', says: /prior-art/ },
  'PreToolUse wt-plugin-release-record-guard-hook.mjs': { command: 'git commit -m "release: 2.0.0"', says: DENY },
  'PreToolUse wt-version-guard-hook.mjs': { command: 'git commit -m x', says: DENY },
  'PreToolUse wt-gate-evidence-guard-hook.mjs': { command: 'git commit -m x', says: DENY, earlierFirings: 19 },
  'PreToolUse wt-release-push-evidence-guard-hook.mjs': { command: 'git push public main', says: DENY },
  'PostToolUse wt-stray-tool-markup-guard-hook.mjs': { command: 'git commit -m x', says: /markup/ },
  'PostToolUse wt-verifier-cli-guard-hook.mjs': {
    command: 'opencode run --model openai/any-model review', says: /marker/, payload: { agent_id: 'delegate-1', transcript_path: '/nonexistent/t.jsonl' },
  },
  'PostToolUse wt-adopt-check-hook.mjs': { command: 'git push public main', says: /adopt/ },
  'PostToolUse wt-check-commit-signatures-hook.mjs': { command: 'git commit -m x', says: /sign/i },
}
