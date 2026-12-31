// The one declaration of which plugin hooks start behind `plugin/bin/wt-word-gate.sh`, on which words, and why.
// A new hook that a Bash call reaches is added here: in GATED with the words its own code requires, or in ALWAYS_STARTS
// with the reason no word can stand for its trigger. `word-gate.test.ts` holds plugin.json to this table both ways.

export interface GatedHook {
  event: 'PreToolUse' | 'PostToolUse'
  matcher: 'Bash' | 'Bash|Monitor'
  hook: string
  /** Any one of these starts the hook. Lower case when `ignoreCase` is set. */
  words: string[]
  ignoreCase?: true
  /** One command per word, in the order of `words`, each holding no other word of the entry. */
  samples: string[]
  /** Text of plugin/bin/<file> that makes the words necessary: a changed trigger must be judged again here. */
  proof: [file: string, text: string][]
}

export interface UngatedHook { event: string; matcher: string | undefined; hook: string; reason: string }

const pre = (hook: string, entry: Omit<GatedHook, 'event' | 'matcher' | 'hook'>): GatedHook =>
  ({ event: 'PreToolUse', matcher: 'Bash', hook, ...entry })
const post = (hook: string, entry: Omit<GatedHook, 'event' | 'matcher' | 'hook'>): GatedHook =>
  ({ event: 'PostToolUse', matcher: 'Bash', hook, ...entry })

const LANE = {
  words: ['opencode', 'codex', 'wt-lane.mjs'],
  samples: ['opencode run --model x review', 'codex exec review', 'node bin/wt-lane.mjs start'],
  proof: [['lib/wt-lane-saturation-core.mjs',
    String.raw`LANE_INVOCATIONS = [/\bopencode\s+run\b/, /\bcodex\s+exec\b/, /\bnode\s+\S*wt-lane\.mjs\b/]`]],
} satisfies Partial<GatedHook>

const PUSH = {
  words: ['push'],
  samples: ['git push public main'],
  proof: [['lib/git-push.mjs', "if (invocation?.action !== 'push') return null"]],
} satisfies Partial<GatedHook>

export const GATED: GatedHook[] = [
  pre('wt-check-commit-signatures-hook.mjs', PUSH),
  pre('wt-lane-saturation-hook.mjs', LANE),
  pre('wt-lane-consent-gate-hook.mjs', LANE),
  {
    ...pre('wt-unquoted-tool-glob-guard-hook.mjs', {
      words: ['--include', '--exclude', '-name', '-iname', '-path', '-ipath', '-wholename'],
      samples: ['grep -rn foo --include=*.ts .', 'grep -rn foo --exclude=*.ts .', 'find . -name *.ts', 'find . -iname *.ts',
        'find . -path *.ts', 'find . -ipath *.ts', 'find . -wholename *.ts'],
      proof: [
        ['wt-unquoted-tool-glob-guard-hook.mjs', 'const FLAG_EQ_GLOB = /(--(?:include|exclude|include-dir|exclude-dir)=)'],
        ['wt-unquoted-tool-glob-guard-hook.mjs', String.raw`const FLAG_SP_GLOB = /(^|\s)(-(?:name|iname|path|ipath|wholename)\s+)`],
      ],
    }),
    matcher: 'Bash|Monitor',
  },
  pre('wt-suite-lock-bypass-guard-hook.mjs', {
    words: ['wt_suite_l', 'wt-suite-lock', 'gate-chain', 'xdg_state_home', 'localappdata'],
    ignoreCase: true,
    samples: ['WT_SUITE_LOCK=0 pnpm test', 'node wt-suite-lock.mjs status', 'sh gate-chain.sh', 'XDG_STATE_HOME=/x pnpm test',
      'LOCALAPPDATA=/x pnpm test'],
    proof: [['wt-suite-lock-bypass-guard-hook.mjs',
      String.raw`PREFILTER = /WT_SUITE_L|wt-suite-lock|gate-chain\.sh|XDG_STATE_HOME|LOCALAPPDATA/i`]],
  }),
  pre('wt-zsh-word-split-guard-hook.mjs', {
    words: ['$'],
    samples: ['FILES=$(git diff --name-only); for f in $FILES; do wc -l "$f"; done'],
    proof: [['wt-zsh-word-split-guard-hook.mjs', "!command.includes('$')"]],
  }),
  pre('wt-pipestatus-bash-only-guard-hook.mjs', {
    words: ['PIPESTATUS'],
    samples: ['cmd | tee log; echo "${PIPESTATUS[0]}"'],
    proof: [['wt-pipestatus-bash-only-guard-hook.mjs', String.raw`PIPESTATUS_REF = /(?<![\w])PIPESTATUS(?![\w])/`]],
  }),
  pre('wt-find-newermt-format-guard-hook.mjs', {
    words: ['newermt'],
    samples: ['find . -newermt "5 minutes ago"'],
    proof: [['wt-find-newermt-format-guard-hook.mjs', String.raw`if (!/-newermt\b/.test(cmd)) return`]],
  }),
  pre('wt-git-commit-backtick-guard-hook.mjs', {
    words: ['commit', 'tag', 'notes'],
    samples: ['git commit -m "the default `stretch` applied"', 'git tag -m "cuts `release` branch" v1', 'git notes add -m "see `x`"'],
    proof: [['wt-git-commit-backtick-guard-hook.mjs', String.raw`\bgit\s+(commit|tag|notes)\b`]],
  }),
  pre('wt-var-colon-modifier-guard-hook.mjs', {
    words: ['$'],
    samples: ['git show "$s:src/file.ts"'],
    proof: [['wt-var-colon-modifier-guard-hook.mjs', String.raw`"[^"]*\\$([A-Za-z_][A-Za-z0-9_]*):(`]],
  }),
  pre('wt-merge-chain-guard-hook.mjs', {
    words: ['merge', 'commit'],
    samples: ['git merge branch; pnpm test', 'pnpm test; git commit -m x'],
    proof: [
      ['wt-merge-chain-guard-hook.mjs', "words[i] === 'commit'"],
      ['wt-merge-chain-guard-hook.mjs', String.raw`MERGE_ANCHOR = /^git(?:\s+-C\s+(?:"[^"]+"|'[^']+'|\S+))?\s+merge(?:\s|$)/`],
    ],
  }),
  pre('wt-merge-target-guard-hook.mjs', {
    words: ['merge'],
    samples: ['git merge source target'],
    proof: [['wt-merge-target-guard-hook.mjs', "if (command[subcommand] !== 'merge') return false"]],
  }),
  pre('wt-concurrent-test-guard-hook.mjs', {
    words: ['vitest', 'pnpm'],
    ignoreCase: true,
    samples: ['npx vitest run', 'pnpm test'],
    proof: [
      ['lib/test-run-lock-coverage.mjs', "if (executable === 'vitest') return"],
      ['lib/test-run-lock-coverage.mjs', "if (executable !== 'pnpm') return null"],
    ],
  }),
  pre('wt-piped-gate-exit-code-guard-hook.mjs', {
    words: ['$?'],
    samples: ['pnpm test | tail -5; echo $?'],
    proof: [['wt-piped-gate-exit-code-guard-hook.mjs', String.raw`STATUS_READ = /\$\?/`]],
  }),
  pre('wt-missing-package-script-guard-hook.mjs', {
    words: ['npm', 'yarn'],
    samples: ['pnpm nosuch', 'yarn nosuch'],
    proof: [['wt-missing-package-script-guard-hook.mjs', "const PACKAGE_MANAGERS = new Set(['pnpm', 'npm', 'yarn'])"]],
  }),
  pre('wt-prior-art-launch-guard-hook.mjs', {
    words: ['wt-observe', 'api/pipeline', 'api/scripted-run'],
    samples: ['wt-observe launch x.js', 'curl -X POST http://localhost:1/api/pipeline', 'curl -X POST http://localhost:1/api/scripted-run'],
    proof: [
      ['lib/prior-art-launch-guard-core.mjs', "const OBSERVE_PROGRAMS = new Set(['wt-observe', 'wt-observe.mjs'])"],
      ['lib/prior-art-launch-guard-core.mjs', String.raw`API_ADDRESS = /^(?:https?:\/\/[^/\s]+)?(?:\/[^?#\s]*)?\/api\/(pipeline|scripted-run)(?:[?#][^\s]*)?$/`],
    ],
  }),
  pre('wt-plugin-release-record-guard-hook.mjs', {
    words: ['commit'],
    samples: ['git commit -m x'],
    proof: [['wt-plugin-release-record-guard-hook.mjs', String.raw`GIT_COMMIT = /\bgit\b[^\n;&|]*\bcommit\b(?!-)/`]],
  }),
  pre('wt-version-guard-hook.mjs', {
    words: ['commit'],
    samples: ['git commit -m x'],
    proof: [['wt-version-guard-hook.mjs', String.raw`GIT_COMMIT = /^git\s+(?:-C\s+\S+\s+)?commit\b(?!-)/`]],
  }),
  pre('wt-gate-evidence-guard-hook.mjs', {
    words: ['commit'],
    samples: ['git commit -m x'],
    proof: [['wt-gate-evidence-guard-hook.mjs', String.raw`GIT_COMMIT = /^git\s+(?:-C\s+\S+\s+)?commit\b/`]],
  }),
  pre('wt-release-push-evidence-guard-hook.mjs', PUSH),
  post('wt-stray-tool-markup-guard-hook.mjs', {
    words: ['commit'],
    samples: ['git commit -m x'],
    proof: [['lib/stray-tool-markup-command.mjs', "words[state.next].value !== 'commit'"]],
  }),
  post('wt-verifier-cli-guard-hook.mjs', {
    words: ['opencode', 'codex'],
    ignoreCase: true,
    samples: ['opencode run --model x review', 'codex exec review'],
    proof: [['wt-verifier-cli-guard-hook.mjs', 'if (sig === null && !isEnvelopeBatch) return']],
  }),
  post('wt-adopt-check-hook.mjs', {
    words: ['push'],
    samples: ['git push public main'],
    proof: [['wt-adopt-check-hook.mjs', String.raw`return invokes(command, /^git\s+(?:-C\s+\S+\s+)?push\b/)`]],
  }),
  post('wt-check-commit-signatures-hook.mjs', {
    words: ['commit'],
    samples: ['git commit -m x'],
    proof: [['wt-check-commit-signatures-hook.mjs', String.raw`GIT_COMMIT = /\bgit(?:\s+-C\s+(?:"[^"]+"|'[^']+'|\S+))?\s+commit\b/`]],
  }),
]

export const ALWAYS_STARTS: UngatedHook[] = [
  { event: 'PreToolUse', matcher: 'mcp__.*|Bash', hook: 'wt-grounding-pre-send-hook.mjs',
    reason: 'its patterns are configured by the user, and it also runs on MCP tools, where Windows without Git Bash uses PowerShell' },
  { event: 'PreToolUse', matcher: 'Bash', hook: 'wt-live-config-tree-guard-hook.mjs',
    reason: 'it refuses discarding changes in a live configuration tree: a data-loss guard never waits on a word' },
  { event: 'PreToolUse', matcher: 'Bash', hook: 'wt-rm-critical-path-guard-hook.mjs',
    reason: 'it refuses removing critical paths: a data-loss guard never waits on a word' },
  { event: 'PermissionRequest', matcher: 'Bash', hook: 'wt-rm-critical-path-guard-hook.mjs',
    reason: 'it refuses removing critical paths: a data-loss guard never waits on a word' },
  { event: 'PreToolUse', matcher: 'Bash', hook: 'wt-main-guard-hook.mjs',
    reason: 'it refuses removals, git discards and publishing: a data-loss guard never waits on a word' },
  { event: 'PreToolUse', matcher: undefined, hook: 'wt-pilot-guard-hook.mjs',
    reason: 'it runs on every tool and refuses by who is calling, not by what the command says' },
  { event: 'PreToolUse', matcher: 'Bash', hook: 'wt-pgrep-env-dump-guard-hook.mjs',
    reason: 'it keeps secrets out of the transcript, and also refuses commands it cannot parse' },
]
