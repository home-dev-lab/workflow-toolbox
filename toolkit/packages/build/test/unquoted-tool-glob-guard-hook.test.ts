import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { inProcessCli } from './helpers/in-process-cli.mjs'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const HOOK = join(REPO_ROOT, 'plugin/bin/wt-unquoted-tool-glob-guard-hook.mjs')
const PLUGIN_MANIFEST = join(REPO_ROOT, 'plugin/.claude-plugin/plugin.json')

function run(command: string) {
  const res = invoke(JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command },
    }))
  return {
    denied: res.stdout.includes('"deny"'),
    stdout: res.stdout,
    stderr: res.stderr,
    status: res.status,
  }
}

function invoke(input: string, journalWritten = true) {
  const journal: unknown[] = []
  const res = inProcessCli(new URL(`file://${HOOK}`), { modules: {
    'node:fs': { readFileSync: (fd: number, encoding: string) => { expect([fd, encoding]).toEqual([0, 'utf8']); return input } },
    './lib/fail-open-trace.mjs': { runFailOpenHook: (name: string, main: () => void) => { expect(name).toBe('wt-unquoted-tool-glob-guard-hook.mjs'); main() } },
    './lib/guard-journal.mjs': { recordGuardEvent: (event: unknown) => { journal.push(event); return journalWritten } },
  } })
  return { ...res, journal }
}

describe('unquoted glob guard: quoted and uncovered globs', () => {
  it('GREEN: stays silent on a single-quoted glob', () => {
    const r = run("grep -rn 'foo' --include='*.ts' .")
    expect(r.denied).toBe(false)
    expect(r.stdout).toBe('')
  })

  it('GREEN: stays silent on a double-quoted glob', () => {
    const r = run('find . -name "*.mjs"')
    expect(r.denied).toBe(false)
    expect(r.stdout).toBe('')
  })

  it('GREEN: stays silent on an ordinary shell-argument glob (not a covered flag)', () => {
    const r = run('ls path/prefix*')
    expect(r.denied).toBe(false)
    expect(r.stdout).toBe('')
  })
})

describe('unquoted glob guard: text that only describes the shape', () => {
  it('GREEN: stays silent when the glob shape sits inside an unrelated quoted span', () => {
    // The dangerous form is `--include=*.ts` with the glob directly unquoted. Here the WHOLE
    // flag=value pair is embedded inside a double-quoted echo argument, so nothing the shell
    // parses is actually unquoted — only the data-span stripping (not the per-flag negative
    // lookahead, which only rules out a quote immediately after `=`) can tell the two apart.
    const r = run('echo "example: --include=*.ts is the risky form"')
    expect(r.denied).toBe(false)
    expect(r.stdout).toBe('')
  })

  it('GREEN: stays silent on a heredoc body describing the shape', () => {
    const r = run(
      [
        "git commit -F - <<'MSG'",
        'fix: quote your globs, e.g. --include=*.ts is wrong',
        'MSG',
      ].join('\n'),
    )
    expect(r.denied).toBe(false)
    expect(r.stdout).toBe('')
  })

  it('GREEN: stays silent on prose in backticks describing the shape', () => {
    // Deliberately NOT wrapped in an outer quote — a quote-stripping mutation must not be
    // able to explain this one away; only the backtick-span stripping can.
    const r = run('echo see `--include=*.ts` in the docs')
    expect(r.denied).toBe(false)
    expect(r.stdout).toBe('')
  })
})

describe('unquoted glob guard: wiring', () => {
  it('stays out of the way for an ordinary command with no glob flags', () => {
    const r = run('git status')
    expect(r.denied).toBe(false)
    expect(r.stdout).toBe('')
  })

  // Under a plain `Bash` matcher the host also runs the hook for Monitor commands, hands it a
  // Bash call, and ignores the correction: the matcher must name Monitor for the guard to know.
  it('is registered as a PreToolUse hook on Bash and Monitor, and nowhere else, in the plugin manifest', () => {
    const manifest = JSON.parse(readFileSync(PLUGIN_MANIFEST, 'utf8'))
    const entries = manifest.hooks?.PreToolUse ?? []
    const matchers = entries
      .filter((e: { hooks?: { command?: string }[] }) => e.hooks?.some(h => h.command?.includes('wt-unquoted-tool-glob-guard-hook.mjs')))
      .map((e: { matcher?: string }) => e.matcher)
    expect(matchers).toEqual(['Bash|Monitor'])
  })
})

it.each([
  {}, { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'find . -name *.ts' } },
  { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { command: 'find . -name *.ts' } },
  { hook_event_name: 'PreToolUse', tool_name: 'Bash' },
  { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: '' } },
  { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 7 } },
])('silences non-command envelopes %#', input => {
  expect(invoke(JSON.stringify(input))).toMatchObject({ stdout: '', stderr: '', status: 0, journal: [] })
})

const EQUALS_FLAGS = ['--include', '--exclude', '--include-dir', '--exclude-dir']

function decide(command: string, extra: Record<string, unknown> = {}) {
  const result = invoke(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: 'session', agent_id: 'agent',
    tool_input: { command, ...extra } }))
  expect(result).toMatchObject({ status: 0, stderr: '' })
  return { output: result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null, journal: result.journal }
}

function expectRefused(command: string) {
  const { output, journal } = decide(command)
  expect(output).toEqual({ hookEventName: 'PreToolUse', permissionDecision: 'deny',
    permissionDecisionReason: expect.stringContaining('Refused: Unquoted glob passed to a tool flag') })
  expect(journal).toEqual([expect.objectContaining({ decision: 'blocked', class: 'unquoted-glob' })])
}

it.each(EQUALS_FLAGS)('records the complete deny envelope and journal for %s', flag => {
  const { output, journal } = decide(`grep ${flag}=*.$ext .`)
  expect(output).toEqual({ hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining(`Quote it: \`${flag}='*.$ext'\`.`) })
  expect(journal).toEqual([{ guard: 'wt-unquoted-tool-glob-guard-hook.mjs', decision: 'blocked', session: 'session', agent: 'agent', class: 'unquoted-glob', reason: `${flag}=*.$ext` }])
})

function monitor(tool_input: Record<string, unknown>) {
  const result = invoke(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Monitor', session_id: 'session', agent_id: 'agent', tool_input }))
  expect(result).toMatchObject({ status: 0, stderr: '' })
  return { output: result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null, journal: result.journal }
}

describe('unquoted glob guard: Monitor commands', () => {
  it('refuses a glob it would correct under Bash, with the same text as an uncertain one', () => {
    const command = 'grep -rn foo --include=*.ts .'
    expect(decide(command).output).toHaveProperty('updatedInput')
    const { output, journal } = monitor({ command, description: 'watch', timeout_ms: 1000 })
    const uncertain = decide('grep -rn foo --include=*.$ext .').output.permissionDecisionReason
    expect(output).toEqual({ hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: uncertain.replaceAll('*.$ext', '*.ts') })
    expect(output.permissionDecisionReason).toContain("Quote it: `--include='*.ts'`.")
    expect(journal).toEqual([{ guard: 'wt-unquoted-tool-glob-guard-hook.mjs', decision: 'blocked', session: 'session', agent: 'agent', class: 'unquoted-glob', reason: '--include=*.ts' }])
  })

  it.each([
    ['a separate option value', 'find . -name *.ts'],
    ['an uncertain word', 'grep --include=*.$ext foo .'],
  ])('refuses %s without a rewrite', (_name, command) => {
    const { output } = monitor({ command })
    expect(output.permissionDecision).toBe('deny')
    expect(output).not.toHaveProperty('updatedInput')
  })

  it.each([
    ['a quoted glob', { command: "grep -rn foo --include='*.ts' ." }],
    ['a WebSocket watch, which has no command', { ws: { url: 'wss://example.test/?--include=*.ts' } }],
  ])('stays silent on %s', (_name, input) => {
    expect(monitor(input)).toEqual({ output: null, journal: [] })
  })
})

const REFUSED: [string, string][] = [
  ['a variable', 'grep --include=*.$ext foo .'],
  ['a braced variable', 'grep --include=*.${ext} foo .'],
  ['a brace expansion', 'grep --include=*.{js,ts} foo .'],
  ['a backslash', 'find . -name \\*.ts*'],
  ['a home prefix', 'find . -path ~/src/*'],
  ['a quote inside the word', "grep --include=*.t's' foo ."],
  ['a backtick inside the word', 'grep --include=*.`echo ts` foo .'],
  ['a glob qualifier', 'find . -name *.ts(.)'],
  ['a numeric glob', 'find . -name *<1-9>'],
  ['a newline inside the word', 'grep --include=*.t\\\ns foo .'],
  ['a command substitution', 'x=$(grep -rn foo --include=*.ts .)'],
  ['a nested subshell in a substitution', 'x=$( (find . -name *.ts) )'],
  ['a process substitution', 'cat <(find . -name *.ts)'],
  ['a comment', 'ls # find . -name *.ts'],
  ['an array', 'args=(--include=*.ts)'],
  ['a second evaluation', 'eval find . -name *.ts'],
  ['a remote shell that expands it again', 'ssh host find . -name *.ts'],
  ['a pattern test', '[[ $x == --include=*.ts ]]'],
  ['an assignment', 'flag=--include=*.ts'],
  ['an unterminated heredoc', 'find . -name *.ts; cat <<EOF\nopen'],
  ['a second word the detector does not see', 'grep --include=*.ts foo . <<E\nx\nE\nfind . -name *.js'],
  ['an unterminated quote', "find . -name *.ts; echo 'open"],
  ['an unterminated substitution', 'find . -name *.ts; echo $(ls'],
  ['a stray closing parenthesis', 'find . -name *.ts) x'],
  ['one certain word beside an uncertain one', 'grep --include=*.ts --include=*.$ext foo .'],
  ['one certain word beside a substituted one', 'x=$(find . -name *.js); find . -name *.ts'],
  ['a certain word that would hide an uncertain one', "x=$(grep don\\'t --include=*.js) --include=*.ts"],
  ['an apostrophe that defeats the second judgement', 'grep "don\'t" --include=*.ts'],
]

it.each(REFUSED)('refuses as before when the correction is not certain: %s', (_name, command) => { expectRefused(command) })

/** Each command with the exact text it must become. */
const CORRECTED: [string, string][] = [
  ['grep -rn foo src --include=*.mjs', "grep -rn foo src '--include=*.mjs'"],
  ['cd x && grep -rn foo src --include=*.mjs', "cd x && grep -rn foo src '--include=*.mjs'"],
  ['grep -rn foo src --include=*.mjs --include=*.ts', "grep -rn foo src '--include=*.mjs' '--include=*.ts'"],
  ['grep -rn foo src --include=*.mjs | head -5', "grep -rn foo src '--include=*.mjs' | head -5"],
  ['grep -rn foo src --include=*.mjs|head -5', "grep -rn foo src '--include=*.mjs'|head -5"],
  ["grep -rn 'foo' --include=*.ts .", "grep -rn 'foo' '--include=*.ts' ."],
  ['grep -rn foo --include=*.ts . 2>/dev/null', "grep -rn foo '--include=*.ts' . 2>/dev/null"],
  ['grep -rn foo --include=*.ts . 2>&1 | tail -3', "grep -rn foo '--include=*.ts' . 2>&1 | tail -3"],
  ['grep -rn "a b" --include=*.ts . > out.txt', "grep -rn \"a b\" '--include=*.ts' . > out.txt"],
  ['grep -rn foo --exclude=*.log .', "grep -rn foo '--exclude=*.log' ."],
  ['grep -rn foo --exclude-dir=node_* .', "grep -rn foo '--exclude-dir=node_*' ."],
  ['grep -rn foo --include=*.[ch] .', "grep -rn foo '--include=*.[ch]' ."],
  ['grep -rn foo --include=*.ts; echo done', "grep -rn foo '--include=*.ts'; echo done"],
  ['grep -rn foo --include=*.ts;echo done', "grep -rn foo '--include=*.ts';echo done"],
  ['grep -q foo --include=*.ts -r . || echo none', "grep -q foo '--include=*.ts' -r . || echo none"],
  ['(cd x && grep -rn foo --include=*.ts)', "(cd x && grep -rn foo '--include=*.ts')"],
  ['cd "$(pwd)" && grep -rn foo --include=*.ts .', "cd \"$(pwd)\" && grep -rn foo '--include=*.ts' ."],
  ['cd $(pwd) && grep -rn foo --include=*.ts .', "cd $(pwd) && grep -rn foo '--include=*.ts' ."],
  ['grep -rn "$HOME/${x}" --include=*.ts .', "grep -rn \"$HOME/${x}\" '--include=*.ts' ."],
  ['find . -name *.mjs', "find . -name '*.mjs'"],
  ['find . -iname *.MD -print', "find . -iname '*.MD' -print"],
  ['find . -path */node_modules/* -prune', "find . -path '*/node_modules/*' -prune"],
  ['find . -ipath */SRC/*', "find . -ipath '*/SRC/*'"],
  ['find . -wholename ./src/*', "find . -wholename './src/*'"],
  ['find . -name *.ts -o -name *.js', "find . -name '*.ts' -o -name '*.js'"],
  ['find . -not -name a?b | wc -l', "find . -not -name 'a?b' | wc -l"],
  ['true; find . -name [ab]*', "true; find . -name '[ab]*'"],
]

it.each(CORRECTED)('quotes only the flagged word of %j', (before, after) => {
  const { output, journal } = decide(before)
  expect(output).toEqual({ hookEventName: 'PreToolUse', updatedInput: { command: after }, additionalContext: expect.any(String) })
  expect(journal).toEqual([expect.objectContaining({ decision: 'corrected', class: 'unquoted-glob' })])
  expect(decide(after)).toEqual({ output: null, journal: [] })
})

it('keeps every other field of the tool input and never approves the command', () => {
  const { output } = decide('find . -name *.ts', { description: 'List', timeout: 5000, run_in_background: true })
  expect(output.updatedInput).toEqual({ command: "find . -name '*.ts'", description: 'List', timeout: 5000, run_in_background: true })
  expect(output).not.toHaveProperty('permissionDecision')
})

it('names what was quoted, on one line, and journals the original words', () => {
  const { output, journal } = decide('grep -r x --include=*.a --include=*.b .')
  expect(output.additionalContext).toBe("[workflow-toolbox glob guard] Quoted before running: `'--include=*.a'` `'--include=*.b'`. Quote it yourself next time: unquoted, zsh aborts the command when no file matches.")
  expect(journal).toEqual([{ guard: 'wt-unquoted-tool-glob-guard-hook.mjs', decision: 'corrected', session: 'session', agent: 'agent', class: 'unquoted-glob', reason: '--include=*.a --include=*.b' }])
})

it.each(['name', 'iname', 'path', 'ipath', 'wholename'])('corrects the %s alternative after a separator', flag => {
  expect(decide(`true; find . -${flag} a?b`).output.updatedInput?.command).toBe(`true; find . -${flag} 'a?b'`)
  expect(run(`find . -${flag} '[ab]'`).stdout).toBe('')
})

it.each([
  'grep -n -- -name *.diff',
  'for f in -name *.diff; do print -r -- "$f"; done',
  'select f in -name *.diff; do echo "$f"; done',
  'case x in -name *.diff) echo yes;; esac',
  'cat <<123\nfind . -name *.md\n123',
  "grep -rn foo --include=*.ts . && cat <<'EOF'\nit's --include=*.js\nEOF",
  'find . -- -name *.md',
  'find . "--" -name *.md',
  'find . --include=*.md',
  'grep -name *.md',
  'sh -c \'printf "%s\\n" "$@"\' _ -name *.diff',
  ...['sh -c \'printf "%s\\n" "$@"\' _', 'bash -c true _', 'zsh -c true _',
    'xargs', 'env', 'eval', 'ssh example.test', 'sudo', 'time', 'watch'].map(head => `${head} find . -name *.diff`),
])('refuses a spelling without a positively identified option role: %j', command => {
  expectRefused(command)
})

it.each([
  ['find . -name *.md', "find . -name '*.md'"],
  ['grep -r --include=*.mjs x src', "grep -r '--include=*.mjs' x src"],
  ['cd /tmp && find . -name *.md | head', "cd /tmp && find . -name '*.md' | head"],
  ['MODE=plain find . -name *.md', "MODE=plain find . -name '*.md'"],
])('preserves all input fields for a positively identified option: %j', (command, corrected) => {
  const extra = { description: 'list', timeout: 5000, run_in_background: true }
  const { output } = decide(command, extra)
  expect(output.updatedInput).toEqual({ command: corrected, ...extra })
  expect(output).not.toHaveProperty('permissionDecision')
})

it('refuses correction when its journal append fails', () => {
  const result = invoke(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash',
    tool_input: { command: 'find . -name *.md' } }), false)
  const output = JSON.parse(result.stdout).hookSpecificOutput
  expect(output.permissionDecision).toBe('deny')
  expect(output).not.toHaveProperty('updatedInput')
  expect(result.journal).toEqual([expect.objectContaining({ decision: 'corrected' }), expect.objectContaining({ decision: 'blocked' })])
})

it.each([
  "find . -maxdepth 0 -exec printf '%s\\n' -name *.diff \\;",
  'find . -exec sh -c \'printf "%s\\n" "$@"\' _ -name *.diff \\;',
  ...['-execdir', '-ok', '-okdir'].map(flag => `find . ${flag} printf x -name *.diff`),
  ...['>', '<', '>>', '2>', '&>'].map(operator => `grep x ${operator} --include=*.diff change.diff`),
  ...['-e', '-f', '-m', '-A', '-rnA', '-Q', '--unknown'].map(flag => `grep ${flag} --include=*.diff change.diff`),
  'grep \\-- x --include=*.diff',
  'grep -r --include-dir=src* foo .',
  'grep -rn foo --include-dir=sr? .',
  'grep --include-dir=src --include=*.diff x .',
  'grep -rn foo \\\n  --include=*.ts \\\n  .',
])('refuses correction after an unrecognized prefix: %j', command => {
  expectRefused(command)
})

it.each([
  ['find . -type f -not -path *node_modules* -name *.mjs', "find . -type f -not -path '*node_modules*' -name '*.mjs'"],
  ['find . -name *.md 2>/dev/null', "find . -name '*.md' 2>/dev/null"],
  ['grep -rn --include=*.mjs x src', "grep -rn '--include=*.mjs' x src"],
  ['grep -rln x --include=*.mjs src', "grep -rln x '--include=*.mjs' src"],
  ['MODE=plain LC_ALL=C grep --recursive --ignore-case --line-number --files-with-matches --include=*.mjs x src',
    "MODE=plain LC_ALL=C grep --recursive --ignore-case --line-number --files-with-matches '--include=*.mjs' x src"],
  ['grep --color=never --include=*.mjs x src', "grep --color=never '--include=*.mjs' x src"],
  ['grep "\\--" --include=*.mjs src', 'grep "\\--" \'--include=*.mjs\' src'],
])('corrects an understood prefix and preserves input fields: %j', (command, corrected) => {
  const extra = { description: 'list', timeout: 5000, run_in_background: true }
  expect(decide(command, extra).output.updatedInput).toEqual({ command: corrected, ...extra })
})
