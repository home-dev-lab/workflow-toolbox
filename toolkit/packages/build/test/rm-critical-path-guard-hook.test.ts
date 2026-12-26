import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { hookSandbox } from './helpers/hook-sandbox.js'

it('denies a root target while the real journal warns fail-open about an unavailable store', () => {
  const host = hookSandbox()
  const result = host.run('wt-rm-critical-path-guard-hook.mjs', {
    hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf /' }, cwd: '/fixture',
  })
  expect(result.status).toBe(0)
  expect(result.stderr).toBe('wt-guard-journal: secret guard store unavailable; writing unmasked\n')
  expect(JSON.parse(result.stdout).hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' })
  const journal = host.fs.readdirSync('/fixture/journal') as string[]
  expect(journal).toHaveLength(1)
  expect(JSON.parse(host.fs.readFileSync(`/fixture/journal/${journal[0]}`, 'utf8'))).toMatchObject({ decision: 'blocked' })
})

const hook = vi.hoisted(() => ({ main: undefined as undefined | (() => void), input: {} as Record<string, unknown>, events: [] as unknown[] }))
vi.mock('../../../../plugin/bin/lib/fail-open-trace.mjs', () => ({
  runFailOpenHook: (guard: string, main: () => void) => {
    expect(guard).toBe('wt-rm-critical-path-guard-hook.mjs')
    hook.main = main
  },
}))
vi.mock('../../../../plugin/bin/lib/host/read-stdin-json.mjs', () => ({ readStdinJson: () => hook.input }))
vi.mock('../../../../plugin/bin/lib/host/home-directory.mjs', () => ({ homeDirectory: () => '/home/tester' }))
vi.mock('../../../../plugin/bin/lib/guard-journal.mjs', () => ({
  guardMode: () => 'enforce', recordGuardEvent: (event: unknown) => hook.events.push(event),
}))
// @ts-expect-error untyped hook entry
await import('../../../../plugin/bin/wt-rm-critical-path-guard-hook.mjs')

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const CORE = join(REPO_ROOT, 'plugin/bin/lib/rm-critical-path-core.mjs')
const { blankHeredocBodies, describeRemedy, scanRmCriticalPath } = await import(pathToFileURL(CORE).href) as {
  blankHeredocBodies: (command: string) => string
  describeRemedy: (command: string, hits: unknown[]) => { rewritten: string | null; lines: string[] }
  scanRmCriticalPath: (command: string, context: { cwd: string; home?: string }) => unknown[]
}
const PLUGIN_MANIFEST = join(REPO_ROOT, 'plugin/.claude-plugin/plugin.json')

interface RunOptions {
  event?: 'PreToolUse' | 'PermissionRequest'
  agentId?: string
  permissionMode?: string
  env?: Record<string, string>
  cwd?: string
  rawCwd?: unknown
}

function payloadFor(command: string, opts: RunOptions) {
  const payload: Record<string, unknown> = {
    hook_event_name: opts.event ?? 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command },
    cwd: 'rawCwd' in opts ? opts.rawCwd : (opts.cwd ?? '/work/project'),
    session_id: 'test-session',
  }
  if (opts.agentId) payload.agent_id = opts.agentId
  if (opts.permissionMode) payload.permission_mode = opts.permissionMode
  return payload
}

function run(command: string, opts: RunOptions = {}) {
  // A clean environment: whether a variable "may be unset" is read from the inherited environment,
  // so the machine running the suite must not decide a verdict.
  const env: Record<string, string> = {
    HOME: '/home/tester',
    ...opts.env,
  }
  const res = invokeHook(payloadFor(command, opts), env)
  return resultEnvelope(res)
}

function decisionReason(hso: { permissionDecisionReason?: unknown; decision?: { message?: unknown }; additionalContext?: unknown } | undefined) {
  return String(hso?.permissionDecisionReason ?? hso?.decision?.message ?? hso?.additionalContext ?? '')
}

function resultEnvelope(res: { stdout: string; stderr: string; status: number }) {
  const out = res.stdout.trim() === '' ? null : JSON.parse(res.stdout)
  const hso = out?.hookSpecificOutput
  return {
    status: res.status,
    stderr: res.stderr,
    out,
    denied: hso?.permissionDecision === 'deny' || hso?.decision?.behavior === 'deny',
    reason: decisionReason(hso),
  }
}

function invokeHook(payload: Record<string, unknown>, env: Record<string, string>) {
  let stdout = ''
  hook.input = payload
  hook.events.length = 0
  vi.stubGlobal('process', { env, cwd: () => '/work/project', stdout: { write: (text: string) => { stdout += text } } })
  try {
    expect(hook.main).toBeTypeOf('function')
    hook.main!()
    return { stdout, stderr: '', status: 0 }
  } finally { vi.unstubAllGlobals() }
}

function rewrite(command: string) {
  const result = describeRemedy(command, scanRmCriticalPath(command, { cwd: '/work/project', home: '/home/tester' })).rewritten
  return result
}

const HEREDOC_RM = 'rm -rf "$UNSET_DIR"/'
const AFTER_HEREDOC_RM = 'rm -rf "$UNSET_DIR"/*'

function expectBodyThenCommand(command: string) {
  const result = run(command)
  expect(result.status).toBe(0)
  expect(result.denied).toBe(false)
  const withCommand = `${command}\n${AFTER_HEREDOC_RM}`
  const hits = scanRmCriticalPath(withCommand, { cwd: '/work/project' }) as { target: string }[]
  expect(hits.map((hit) => hit.target)).toEqual(['"$UNSET_DIR"/*'])
  expect(run(withCommand).denied).toBe(true)
}

function expectCheckedThenCommand(command: string) {
  expect(blankHeredocBodies(command)).toBe(command)
  const result = run(command)
  expect(result.status).toBe(0)
  expect(result.denied).toBe(true)
  const withCommand = `${command}\n${AFTER_HEREDOC_RM}`
  const hits = scanRmCriticalPath(withCommand, { cwd: '/work/project' }) as { target: string }[]
  expect(hits.map((hit) => hit.target)).toEqual(['"$UNSET_DIR"/', '"$UNSET_DIR"/*'])
  expect(run(withCommand).denied).toBe(true)
}

describe('review regression locks — rewrite', () => {
  it('F1 declines nested defaults, escapes, single quotes and second expansions', () => {
    for (const target of ['${D:-${E}}/*.log', '"${D:-${E}}"/*.log', '${D-foo}/*.log', "'$D'/*.log", '$D/$X', '$D/\\*.log']) {
      expect(rewrite(`rm -f ${target}`)).toBeNull()
    }
  })

  it('F2 changes only the operand offset, not printf or heredoc data', () => {
    expect(rewrite("printf '%s\\n' '$D/*.log'; rm -f $D/*.log"))
      .toBe("printf '%s\\n' '$D/*.log'; rm -f \"${D:?}\"/*.log")
    // A command carrying a heredoc gets per-target advice but no full rewrite: a delimiter the
    // parser misreads would put the edit inside the written data (round-2 review, case A).
    const command = "cat <<'EOF'\n$D/*.log\nEOF\nrm -f $D/*.log"
    expect(rewrite(command)).toBeNull()
  })

  it('R2-A offers no full rewrite when the command carries a heredoc or a parameter expansion', () => {
    expect(rewrite("cat <<'END TEXT'\nEND\nrm -f $D/*.log\nEND TEXT")).toBeNull()
    expect(rewrite('printf "%s\\n" ${X:-; rm -f $D/*.log;}')).toBeNull()
    const hits = scanRmCriticalPath("cat <<'EOF'\nx\nEOF\nrm -f $D/*.log", { cwd: '/work/project', home: '/home/tester' })
    expect(describeRemedy("cat <<'EOF'\nx\nEOF\nrm -f $D/*.log", hits).lines.join('\n')).toContain('"${D:?}"/*.log')
    // an ordinary command keeps its paste-ready rewrite, braced target included
    expect(rewrite('rm -f ${D}/*.log')).toBe('rm -f "${D:?}"/*.log')
  })

  it('F3 balances fully quoted and concatenated quotes and shell-validates every rewrite', () => {
    expect(rewrite('rm -rf "$D/"')).toBe('rm -rf "${D:?}/"')
    expect(rewrite('rm -f "$D"/*.log')).toBe('rm -f "${D:?}"/*.log')
    expect(rewrite('rm -f "${D}/*.log"')).toBe('rm -f "${D:?}/*.log"')
    expect(rewrite('rm -f ${D}/*.log')).toBe('rm -f "${D:?}"/*.log')
  })
  it('F1 keeps nested removals advice-only rather than rewriting the enclosing word', () => {
    expect(rewrite('echo $(rm -f $D/*.log)')).toBeNull()
    expect(rewrite('bash -c "rm -f $D/*.log"')).toBeNull()
    expect(rewrite("trap 'rm -f $D/*.log' EXIT")).toBeNull()
  })
})

describe('heredoc scan — here-strings and arithmetic shifts open no heredoc', () => {
  describe.each(["'data'", '"a b"', '$x', '"a <<FAKE b"'])('here-string word %s', (word) => {
    const refused = 'rm -rf "$UNSET_DIR"/'
    it('keeps a refused rm visible on the next line', () => {
      expect(run(refused).denied).toBe(true)
      expect(run(`cat <<<${word}\n${refused}`).denied).toBe(true)
    })
    it('keeps a refused rm visible after an inline semicolon and checks the out-of-subset body', () => {
      expect(run(`cat <<<${word}; ${refused}`).denied).toBe(true)
      // Also exercise the newline boundary: inline-only detection predates this fix.
      expectCheckedThenCommand(`cat <<<${word}; cat <<EOF\n${refused}\nEOF`)
    })
    it('checks a real heredoc body after an out-of-subset here-string', () => {
      expectCheckedThenCommand(`cat <<<${word} <<EOF\n${refused}\nEOF`)
    })
    it('keeps a refused rm visible after the real heredoc terminator', () => {
      expectCheckedThenCommand(`cat <<<${word} <<EOF\n${refused}\nEOF`)
    })
  })
  it.each(['echo $((1<<2))', '((x<<=2))', 'echo $[1<<2]', 'echo $(( (1<<2) + 1 ))'])(
    'an arithmetic shift in %s opens no heredoc, so a refused rm on the next line stays visible',
    (arith) => {
      expect(run(`${arith}\nrm -rf "$UNSET_DIR"/`).denied).toBe(true)
    },
  )
  it('a real heredoc after an out-of-subset arithmetic shift checks its body', () => {
    expectCheckedThenCommand(`cat $((1<<2)) <<EOF\n${HEREDOC_RM}\nEOF`)
  })
})

describe('heredoc scan — round-2 span regressions', () => {
  it.each([
    ['F1 quoted closing parentheses in nested arithmetic substitution', "echo $(( $(: ')))<<FAKE'; echo 1) ))"],
    ['F2-a legacy arithmetic here-string word', 'cat <<<$[1<<2]'],
    ['F2-b parameter expansion here-string word', 'cat <<<${x:-<<FAKE}'],
    ['F2-c nested quotes in a here-string substitution', 'cat <<<"$(printf \'%s\' "<<FAKE")"'],
    ['F3-a multiline arithmetic', 'echo $((\n1<<2\n))'],
    ['F3-b multiline here-string quote', 'cat <<<"data\n<<FAKE\n"'],
  ])('%s keeps the following command visible', (_name, opener) => {
    expect(run(`${opener}\n${HEREDOC_RM}`).denied).toBe(true)
  })

  it.each([
    ['F4 quoted opening parenthesis in nested arithmetic substitution', "echo $(( $(: '('; echo 1) )) <<EOF", ''],
    ['F5-a adjacent nested subshells', '((cat) <<EOF', '\n)'],
    ['F5-b adjacent nested subshells in command substitution', 'echo $((cat) <<EOF', '\n)'],
    ['I4 spaced nested subshells', '( (cat) <<EOF', '\n)'],
    ['I4 matched double parentheses are arithmetic', '((1<<2)) <<EOF', ''],
    ['I4 matched double parentheses in expansion are arithmetic', 'echo $((1<<2)) <<EOF', ''],
    ['I4 matched variable double parentheses are arithmetic', '((cat)) <<EOF', ''],
  ])('%s checks the out-of-subset heredoc body', (_name, opener, close) => {
    expectCheckedThenCommand(`${opener}\n${HEREDOC_RM}\nEOF${close}`)
  })

  it('I2 concatenated here-string segments check the out-of-subset heredoc body', () => {
    expectCheckedThenCommand(`cat <<<pre"\${x:-<<FAKE}"$[1<<2]'suffix' <<EOF\n${HEREDOC_RM}\nEOF`)
  })
})

describe('heredoc scan — multiline and conservative boundaries', () => {
  it.each([
    ['single quote', ": 'data\n<<FAKE\n'"],
    ['double quote', ': "data\n<<FAKE\n"'],
    ['ANSI-C quote', ": $'data\n<<FAKE\n'"],
    ['backtick', ': `printf \'%s\' "\n<<FAKE\n"`'],
    ['command substitution', ': $(printf \'%s\' "\n<<FAKE\n")'],
    ['parameter expansion', ': ${x:-\n<<FAKE\n}'],
    ['legacy arithmetic', ': $[\n1<<2\n]'],
    ['arithmetic command', '((\n1<<2\n))'],
  ])('multiline %s keeps commands and out-of-subset bodies checked', (_name, span) => {
    expect(run(`${span}\n${HEREDOC_RM}`).denied).toBe(true)
    expectCheckedThenCommand(`${span} <<EOF\n${HEREDOC_RM}\nEOF`)
  })

  it.each([
    ['quote', ": '\n<<FAKE"],
    ['arithmetic', ': $((\n1<<2'],
    ['parameter', ': ${x:-\n<<FAKE'],
    ['substitution', ': $(printf x\n<<FAKE'],
  ])('I5 unclosed %s never blanks later lines', (_name, span) => {
    // Public blanking entry point exposes the conservative fallback even on invalid shell input.
    expect(blankHeredocBodies(`${span}\n${HEREDOC_RM}`)).toBe(`${span}\n${HEREDOC_RM}`)
  })

})

describe('heredoc scan — unclassified spans retain source', () => {
  it.each([
    ['pending delimiter before an unclosed span', 'cat <<EOF "unterminated\n<<FAKE'],
    ['heredoc inside command substitution', ': $(cat <<EOF\nx\nEOF\n) <<LATER'],
    ['case inside command substitution', ': $(case x in x) :;; esac) <<LATER'],
    ['expanded delimiter', 'cat <<${x:-EOF}'],
  ])('I5 %s cannot authorise later blanking', (_name, opener) => {
    const command = `${opener}\n${HEREDOC_RM}\nLATER\n${AFTER_HEREDOC_RM}`
    expect(blankHeredocBodies(command)).toBe(command)
  })
})

describe('heredoc scan — round-3 Astra r2b fail-closed inputs', () => {
  it.each([
    ['A01 continued arithmetic closing', `echo $((1<<2)\\\n)\n${HEREDOC_RM}`],
    ['A02 comment after operator', `:;# <<FAKE\n${HEREDOC_RM}`],
    ['A03 comment in substitution', `: $(# ) <<FAKE\n:)\n${HEREDOC_RM}`],
    ['A04 escaped space before hash', `: \\ # <<EOF\n${HEREDOC_RM}\nEOF`],
    ['A05 continued here-string operator', `cat <<\\\n<"<<FAKE"\n${HEREDOC_RM}`],
    ['A06 continued heredoc operator', `cat <\\\n<EOF\n${HEREDOC_RM}\nEOF`],
    ['A07 continued command after opener', `cat <<EOF \\\n; ${HEREDOC_RM}\nbody\nEOF`],
    ['A08 continued delimiter word', `cat <<E\\\nOF\nbody\nEOF\n${HEREDOC_RM}`],
    ['A09 continued terminator', `cat <<EOF\nEO\\\nF\n${HEREDOC_RM}`],
    ['A10 continued body before delimiter', `cat <<EOF\nx\\\nEOF\n${HEREDOC_RM}\nEOF`],
    ['A11 double-quoted delimiter escape', `cat <<"E\\OF"\nbody\nE\\OF\n${HEREDOC_RM}`],
    ['A12 premature unescaped terminator', `cat <<"E\\OF"\nEOF\n${HEREDOC_RM}\nE\\OF`],
    ['A13 dollar-double-quoted delimiter', `cat <<$"EOF"\nbody\nEOF\n${HEREDOC_RM}`],
    ['A14 tab-bearing quoted delimiter', `cat <<-'\tEOF'\nbody\n\tEOF\n${HEREDOC_RM}`],
    ['A15 carriage return in delimiter', `cat <<EOF\r\nbody\nEOF\r\n${HEREDOC_RM}`],
    ['A16 arithmetic array subscript', `a[1<<2]=x\n${HEREDOC_RM}`],
  ])('%s retains every source line', (_name, command) => {
    expect(blankHeredocBodies(command)).toBe(command)
    expect(run(command).denied).toBe(true)
  })
})

describe('heredoc scan — round-3 Astra nested boundaries', () => {
  it.each([
    ['A17 backtick quote nesting', `: \`# '\n:\` <<EOF\n${HEREDOC_RM}\nEOF`],
    ['A18 substitution with here-string', `: $(cat <<<data) <<EOF\n${HEREDOC_RM}\nEOF`],
    ['A19 showcase suffix', `: $(printf showcase) <<EOF\n${HEREDOC_RM}\nEOF`],
    ['A20 nested arithmetic disproof', `: "$((:) <<EOF\n${HEREDOC_RM}\nEOF\n)" <<LATER\n${HEREDOC_RM}\nLATER`],
    ['A21 expansion-shaped delimiter', `cat <<\${x:-EOF}\n${HEREDOC_RM}\n\${x:-EOF}`],
    ['A22 ANSI-C delimiter', `cat <<$'EOF'\n${HEREDOC_RM}\nEOF`],
    ['A23 single-quoted expansion-shaped delimiter', `cat <<'\${x:-EOF}'\n${HEREDOC_RM}\n\${x:-EOF}`],
    ['A24 single-quoted substitution in expanding body', `cat <<EOF\n'\$(${HEREDOC_RM})'\nEOF`],
    ['A25 multiline substitution in expanding body', `cat <<EOF\n$(\n${HEREDOC_RM}\n)\nEOF`],
  ])('%s retains every source line', (_name, command) => {
    expect(blankHeredocBodies(command)).toBe(command)
  })
})

describe('heredoc scan — round-3 certain subset', () => {
  it.each([
    ['plain', 'cat <<EOF', 'EOF'],
    ['single quoted', "cat <<'EOF'", 'EOF'],
    ['double quoted', 'cat <<"EOF"', 'EOF'],
    ['numeric', 'cat <<123', '123'],
    ['tab stripped', 'cat <<-EOF', '\tEOF'],
    ['quoted tab stripped', "cat <<-'EOF'", '\tEOF'],
    ['literal output', "cat > /tmp/notes.md <<'EOF'", 'EOF'],
    ['commit message', "git commit -F - <<'EOF'", 'EOF'],
  ])('%s skips only the certain body', (_name, opener, terminator) => {
    const command = `${opener}\n${HEREDOC_RM}\n${terminator}`
    expect(blankHeredocBodies(command).split('\n')[1]).toBe(' '.repeat(HEREDOC_RM.length))
    expectBodyThenCommand(command)
  })
})

describe('heredoc scan — round-3 whole-input uncertainty', () => {
  it.each([
    ['unterminated body', `cat <<EOF\n${HEREDOC_RM}`],
    ['late unbalanced quote', `cat <<EOF\n${HEREDOC_RM}\nEOF\n: "`],
    ['late unknown compound', `cat <<EOF\n${HEREDOC_RM}\nEOF\nif true; then :; fi`],
    ['late unterminated heredoc', `cat <<EOF\n${HEREDOC_RM}\nEOF\ncat <<LATER`],
    ['late here-string', `cat <<EOF\n${HEREDOC_RM}\nEOF\ncat <<<data`],
    ['late CR', `cat <<EOF\n${HEREDOC_RM}\nEOF\ntrue\r`],
    ['late continuation', `cat <<EOF\n${HEREDOC_RM}\nEOF\ntrue \\\n`],
    ['multiple redirects', `cat <<EOF <<LATER\n${HEREDOC_RM}\nEOF\nx\nLATER`],
    ['delimiter concatenation', `cat <<E"OF"\n${HEREDOC_RM}\nEOF`],
    ['operator in quoted word', `: "<<EOF"\n${HEREDOC_RM}\nEOF`],
    ['unsupported interpreter', `bash <<EOF\n${HEREDOC_RM}\nEOF`],
    ['later reserved word', `cat <<EOF\n${HEREDOC_RM}\nEOF\nwhile true`],
  ])('%s retains the entire input', (_name, command) => {
    expect(blankHeredocBodies(command)).toBe(command)
  })
})

describe('review regression locks — parser', () => {
  it('F4 recognizes heredocs only outside quotes/comments, with complete delimiters', () => {
    for (const cmd of ['# <<EOF\nrm -f $UNSET/*.log', ': "<<EOF"\nrm -f $UNSET/*.log', 'cat <<EOF-X\nhello\nEOF-X\nrm -f $UNSET/*.log']) {
      expect(run(cmd).denied).toBe(true)
    }
  })
  it('F5 treats quoted heredocs and exact terminators as inert, scans expanding substitutions', () => {
    expect(run("cat <<'123'\nrm -rf /\n123").denied).toBe(false)
    expect(run("cat <<'EOF'\n EOF\nrm -rf /\nEOF").denied).toBe(false)
    expect(run('cat <<EOF\n$(rm -rf /)\nEOF').denied).toBe(true)
  })
  it('F6 does not strip braces from target words', () => {
    expect(run('M=$(pwd); rm -rf ${M:?}').denied).toBe(true)
    expect(run('rm -rf /work/project}').denied).toBe(false)
  })
  it('F7 recognizes fd redirects and attached output redirects', () => {
    expect(run('2>&1 rm -rf /work/project').denied).toBe(true)
    expect(run('rm -rf /work/project>out').denied).toBe(true)
  })
  it('F8 removes quotes and escapes and joins continued lines', () => {
    for (const cmd of ["rm -rf '/work'/'project'", 'rm -rf /work/proj\\ect', "rm -rf ''$UNSET/*", 'rm -rf \\\n$UNSET/*.log']) {
      expect(run(cmd).denied).toBe(true)
    }
  })
  it('F9 skips escaped backticks and scans eight nested substitutions', () => {
    expect(run('echo `printf "\\`"; rm -rf /`').denied).toBe(true)
    expect(run('echo $(echo $(echo $(echo $(rm -rf /))))').denied).toBe(true)
  })
  it('F10 tracks declarations after options and bare names', () => {
    expect(run('export -n M=$(pwd); rm -rf "$M"').denied).toBe(true)
    expect(run('export A M=$(pwd); rm -rf "$M"').denied).toBe(true)
    expect(run('export -n X=/tmp/safe; rm -rf $X/usr').denied).toBe(false)
  })
  it('F11 confines subshell and conditional assignments and inherits nested variables', () => {
    expect(run('(X=/tmp/foo); rm -rf $X/usr').denied).toBe(true)
    expect(run('D=/tmp/foo; echo $(rm -rf $D/usr)').denied).toBe(false)
    expect(run('false || X=/tmp/foo; rm -rf $X/usr').denied).toBe(true)
    expect(run('false && X=/tmp/foo; rm -rf $X/usr').denied).toBe(false)
  })
  it('F12 ignores empty targets and does not expand quoted tilde', () => {
    expect(run("rm -f ''").denied).toBe(false)
    expect(run("rm -rf '~'").denied).toBe(false)
    expect(run('rm -rf ~').denied).toBe(true)
  })
  it('W1 reads a Windows-form home and working directory the way Git Bash spells them', () => {
    // On win32 the hook receives `C:\...` from the host's home lookup and the payload cwd, while
    // the Bash commands it judges spell the same directories `/c/...`. Both are injected here.
    const ctx = { cwd: 'C:\\work\\project', home: 'C:\\Users\\tester' }
    expect(scanRmCriticalPath('rm -rf ~', ctx)).not.toEqual([])
    expect(scanRmCriticalPath('rm -rf /c/Users/tester', ctx)).not.toEqual([])
    expect(scanRmCriticalPath('rm -rf .', ctx)).not.toEqual([])
    expect(scanRmCriticalPath('rm -rf ..', ctx)).not.toEqual([])
    expect(scanRmCriticalPath('rm -rf build', ctx)).toEqual([])
    expect(scanRmCriticalPath('rm -rf /c/work/project/build', ctx)).toEqual([])
    expect(scanRmCriticalPath('rm -rf ~/scratch', ctx)).toEqual([])
  })
  it('W2 treats a bare tilde as the home directory even when the home path is unknown', () => {
    expect(scanRmCriticalPath('rm -rf ~', { cwd: '/work/project' })).not.toEqual([])
    expect(scanRmCriticalPath('rm -rf ~/', { cwd: '/work/project' })).not.toEqual([])
    expect(scanRmCriticalPath('rm -rf ~/scratch', { cwd: '/work/project' })).toEqual([])
  })
  it('F13 judges the working directory at call time and reads built-in critical variables', () => {
    // The check compares literal targets with the directory the Bash call starts in; a `cd` inside
    // the command does not move it (replay of real sessions: six `cd X … rm -rf X` commands, no prompt).
    expect(run('cd /tmp/p && rm -rf /tmp/p').denied).toBe(false)
    expect(run('cd /tmp/p && rm -rf /work/project').denied).toBe(true)
    expect(run('rm -rf "$PWD"').denied).toBe(true)
    expect(run('rm -rf "$HOME"').denied).toBe(true)
    expect(run('cd "$UNKNOWN" && rm -rf /tmp').denied).toBe(true)
  })
  it('R2-C reads an empty single-quoted assignment as empty', () => {
    expect(run("X=''; rm -rf $X/usr").denied).toBe(true)
    expect(run("X='/tmp/safe'; rm -rf $X/usr").denied).toBe(false)
  })
  it('R2-F leaves a guarded derived child alone', () => {
    expect(run('M=$(pwd); rm -rf "${M:?}"/*.log').denied).toBe(false)
    expect(run('M=/tmp/safe; rm -rf "${M:?}"/*.log').denied).toBe(false)
  })
  it('F14a treats single-quoted assignment as literal', () => {
    expect(run("M='$PWD'; rm -rf \"$M\"").denied).toBe(false)
  })
  it('F15 advises changing directories before removing the current directory', () => {
    expect(run('M=$(pwd); rm -rf "$M"').reason).toContain('change to its parent directory first')
  })
  it('F16 skips wrapper option operands', () => {
    expect(run('sudo -u root rm -rf /').denied).toBe(true)
    expect(run('timeout 5 rm -rf /').denied).toBe(true)
    expect(run('xargs -0 rm -rf').denied).toBe(false)
  })
  it('F17 scans a large glob in linear time', () => {
    // Measured in CPU time (the thread's where Node exposes it), never wall clock: a wall-clock bound
    // reads machine load. One scan of 160k stars is compared with eight scans of 20k, the same number
    // of characters: a linear scan costs about the same on both sides, a quadratic one about 8x more
    // on the single long scan. The 3x margin plus 25 ms absorbs timer granularity (about 16 ms on
    // Windows) and noise; the 1 s ceiling catches a slow scan whose growth looks linear. A linear
    // scan of 160k stars costs a few ms.
    const cpuMs = (): number => {
      const usage = typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage() : process.cpuUsage()
      return (usage.user + usage.system) / 1000
    }
    const scanCost = (stars: number, times: number): number => {
      const command = `rm -f /${'*'.repeat(stars)}/file`
      const before = cpuMs()
      for (let i = 0; i < times; i++) scanRmCriticalPath(command, { cwd: '/work/project' })
      return cpuMs() - before
    }
    const ceilingMs = 1000
    scanCost(1000, 1) // warm-up
    const longRuns: number[] = []
    const shortRuns: number[] = []
    for (let round = 0; round < 3; round++) {
      longRuns.push(scanCost(160_000, 1))
      expect(longRuns[round], `one scan of 160k stars took ${longRuns[round]} CPU ms`).toBeLessThan(ceilingMs)
      shortRuns.push(scanCost(20_000, 8))
    }
    const long = Math.min(...longRuns)
    const short = Math.min(...shortRuns)
    expect(long, `1 x 160k: ${long} CPU ms, 8 x 20k: ${short} CPU ms`).toBeLessThanOrEqual(3 * short + 25)
  })
  it('F18 scans trap strings but ignores incidental rm text on PermissionRequest', () => {
    expect(run("trap 'rm -f $X/*.log' EXIT").denied).toBe(true)
    expect(run("trap 'rm -f $X/*.log' EXIT", { event: 'PermissionRequest', permissionMode: 'bypassPermissions' }).denied).toBe(true)
    expect(run('printf "%s\\n" "rm -rf /"', { event: 'PermissionRequest', permissionMode: 'bypassPermissions' }).out).toBeNull()
  })
  it('F19 defaults malformed cwd without failing open', () => {
    const r = run('rm -rf /tmp', { rawCwd: 42 })
    expect(r.denied).toBe(true)
    expect(r.stderr).not.toContain('FAILED OPEN')
    const relative = run('rm -rf ..', { rawCwd: 42 })
    expect(relative.denied).toBe(true)
    expect(relative.stderr).not.toContain('FAILED OPEN')
  })
})

describe('wt-rm-critical-path-guard-hook — PreToolUse', () => {
  it('never invents a slash-containing token in new-rule refusal advice', () => {
    const commands = [
      'R=missing; A=$PWD/$R/../doublefx; rm -rf "$A"',
      "R=r; A=$PWD/'$R'/x; rm -rf \"$A\"",
      'HOME=/tmp; A=$HOME/; rm -rf "$A"',
      'cd /missing; R=r; A=$PWD/$R/x; rm -rf "$A"',
      'R=old; false && R=new; A=$PWD/$R/x; rm -rf "$A"',
      'R=r; A=$PWD/$R/x; rm -rf "$A"',
      'R=r; A=$PWD/$R/x; rm -rf $A/*',
      'A=$(pwd); rm -rf "${A:?}"',
      'rm -rf $1/*',
      'rm -rf $(cat /t/cfg.txt)',
    ]
    const rules = new Set<string>()
    for (const command of commands) {
      const hits = scanRmCriticalPath(command, { cwd: '/tmp/rmbv-e2e', home: '/home/tester' }) as { rule: string }[]
      expect(hits.length, command).toBeGreaterThan(0)
      for (const hit of hits) rules.add(hit.rule)
      const remedy = describeRemedy(command, hits)
      for (const text of [...remedy.lines, ...(remedy.rewritten === null ? [] : [remedy.rewritten])]) {
        for (const raw of text.match(/\S*\/\S*/g) ?? []) {
          const token = raw.replace(/^[`(']+|[`'),.;:]+$/g, '')
          expect(command, `${command}: invented ${token} in ${text}`).toContain(token)
        }
      }
    }
    expect(rules).toEqual(new Set(['derived-directory', 'glob-under-variable', 'positional-glob', 'substitution-target']))
  })

  it('matches the seven measured derived-target shapes', () => {
    const prefix = 'R=r; A=$PWD/$R/gN; mkdir -p $A; rm -rf '
    const cases: [string, string | null][] = [
      ['"${A:?}"/*.log', null],
      ['$A*', null],
      ['"${A:?}"/child', null],
      ['"$A/."', 'derived-directory'],
      ['"${A?}/*"', 'derived-directory'],
      ['"${A:?}"/', 'derived-directory'],
      ['$A', 'derived-directory'],
      ['"$A"', 'derived-directory'],
      ['${A:?}', 'derived-directory'],
    ]
    for (const [target, rule] of cases) {
      const hits = scanRmCriticalPath(prefix + target, { cwd: '/tmp/rmbv-e2e' }) as { rule: string }[]
      expect(hits.map((hit) => hit.rule), target).toEqual(rule === null ? [] : [rule])
    }
  })

  it('distinguishes a literal marker from substitutions and sees positionals after them', () => {
    expect(scanRmCriticalPath('rm -rf __CMDSUB__', { cwd: '/tmp/rmbv-e2e' })).toEqual([])
    expect(scanRmCriticalPath('rm -rf __CMDSUB__$(printf x)', { cwd: '/tmp/rmbv-e2e' })).toEqual([])
    const hits = scanRmCriticalPath('rm -rf $(printf x)$1/*', { cwd: '/tmp/rmbv-e2e' }) as { rule: string }[]
    expect(hits.map((hit) => hit.rule)).toEqual(['positional-glob'])
  })

  it('refuses the derived archive removal without guessing its path after cd', () => {
    const cmd = 'cd /x/.claude && F=/x/f.sh; R=reports/r; E=/x/e; A=$PWD/$R/e2e-archive-r2; L=$R/out.txt; rm -rf $A'
    const hits = scanRmCriticalPath(cmd, { cwd: '/work/project', home: '/home/tester' }) as { rule: string }[]
    expect(hits.map((h) => h.rule)).toContain('derived-directory')
    expect(run(cmd, { agentId: 'sub-agent' }).reason).toContain('use a literal absolute path')
  })

  it('refuses the archive through a sub-agent PreToolUse denial envelope', () => {
    const r = run('cd /t && R=r; A=$PWD/$R/arch; rm -rf $A', { agentId: 'sub-agent' })
    expect(r.status).toBe(0)
    expect(r.out.hookSpecificOutput.hookEventName).toBe('PreToolUse')
    expect(r.denied).toBe(true)
    expect(r.reason).toContain('use a literal absolute path')
  })

  it('keeps a derived assignment through a whole-variable copy', () => {
    const r = run('cd /t && R=r; A=$PWD/$R/arch; B=$A; rm -rf $B')
    expect(r.denied).toBe(true)
    expect(r.reason).toContain('use a literal absolute path')
  })

  it('refuses a guarded derived target and never proposes the guard as its escape', () => {
    const r = run('cd /t && R=r; A=$PWD/$R/arch; rm -rf "${A:?}"')
    expect(r.denied).toBe(true)
    expect(r.reason).toContain('use a literal absolute path')
    expect(r.reason).not.toContain('Run this instead')
  })

  it('recognises whole derived variables with slashes and stars but not a plain child', () => {
    for (const target of ['$A', '"$A"', '${A}', '"${A:?}"', '$A/', '$A/*']) {
      expect(run(`R=r; A=$PWD/$R/arch; rm -rf ${target}`).denied).toBe(true)
    }
    expect(run('R=r; A=$PWD/$R/arch; rm -rf $A/x').denied).toBe(false)
  })

  it('does not need the interpolated variable to be unset to derive the root', () => {
    expect(run('A=$PWD/$UNSET; rm -rf $A').denied).toBe(true)
    expect(run('R=r; A=$PWD/$R/x; rm -rf $A', { env: { R: 'r' } }).denied).toBe(true)
  })

  it('refuses a recursive rm whose target is only a command substitution', () => {
    for (const cmd of ['rm -rf $(cat /t/cfg.txt)', 'rm -rf "$(cat /t/cfg.txt)"', 'rm -rf `cat /t/f`', 'rm -rf $(cat /t/f)/',
      'rm -r -f -- "$(cat /t/f)"', 'rm --recursive $(cat /t/f)', 'bash -c \'rm -rf $(cat /t/f)\'', 'echo $(rm -rf $(cat /t/f))']) {
      const r = run(cmd)
      expect(r.denied, cmd).toBe(true)
      expect(r.reason, cmd).toContain('run the substitution on its own first')
      expect(r.reason, cmd).not.toContain('Run this instead')
    }
  })

  it('fires only when no other expansion is left in the rm statement once substitutions are removed', () => {
    for (const cmd of ['T=/t; rm -rf $(cat $T/cfg.txt)', 'rm -rf $(cat /t/cfg.txt) /t/dn']) {
      expect(run(cmd).denied, cmd).toBe(true)
    }
    for (const cmd of ['T=/t; rm -rf $(cat $T/cfg.txt) $T/dn', 'T=/t; rm -rf $(cat $T/cfg.txt) $T/dn && echo x',
      'rm -rf "$(cat $F)" "$G"']) {
      expect(run(cmd).reason ?? '', cmd).not.toContain('run the substitution on its own first')
    }
  })

  it('leaves non-recursive, prefixed, rmdir and assigned substitutions alone', () => {
    for (const cmd of ['rm -f $(cat /t/f)', 'rm -rf /t/$(cat /t/f)', 'rmdir $(cat /t/f)', 'D=$(mktemp -d); rm -rf "$D"',
      "rm -rf '$(cat /t/f)'", 'rm -rf $(cat /t/f).bak']) {
      expect(run(cmd).denied, cmd).toBe(false)
    }
  })

  it('refuses a trailing-slash prefix assignment', () => {
    expect(run('A=$W/; rm -rf $A').denied).toBe(true)
    expect(run('A=$PWD/; rm -rf $A').denied).toBe(true)
    expect(run('A=$W; rm -rf $A').denied).toBe(false)
  })

  it('leaves harmless assigned and bare variable targets silent', () => {
    for (const cmd of ['A=/t/r/lit; rm -rf $A', 'rm -rf $UNSET', 'A=$PWD/r/plain; rm -rf $A',
      'A=/tmp/x; rm -rf $A', 'A=$W/.lane; rm -rf "$A"', 'A="$W"/x; rm -rf $A',
      'A=$(mktemp -d); rm -rf "$A"', 'rm -rf "${A:?}"/x']) {
      expect(run(cmd).denied, cmd).toBe(false)
    }
  })

  it('refuses positional globs with non-mechanical literal or bound-parameter advice', () => {
    const r = run('rm -rf $1/*nothing')
    expect(r.denied).toBe(true)
    expect(r.reason).toContain('bind $1 and write `${1:?}`')
    expect(r.reason).not.toContain('Run this instead')
    for (const target of ['$1/*', '${1}/', '"$@"/', '$2/$f']) {
      expect(run(`rm -rf ${target}`).denied).toBe(true)
    }
  })

  it('refuses a quoted positional glob and allows the guarded form it asks for', () => {
    expect(run('rm -rf "$1"/*').denied).toBe(true)
    expect(run('rm -rf "${1:?}"/*').denied).toBe(false)
  })

  it('leaves an escaped dollar alone: `\\$1` is a literal directory name, never a positional parameter', () => {
    expect(run('rm -rf "\\$1"/*').denied).toBe(false)
    expect(run('rm -rf \\$1/*').denied).toBe(false)
    expect(run('rm -rf $(printf x)$1/*').denied).toBe(true)
  })

  it('does not apply the positional check to function bodies or set -- arguments', () => {
    expect(run('f() { rm -rf $1/*; }').denied).toBe(false)
    expect(run('set -- a; rm -rf $1/*').denied).toBe(false)
    expect(run("bash -c 'rm -rf $1/*'").denied).toBe(false)
  })

  it('denies a glob under a variable for a SUB-AGENT and hands back the guarded command', () => {
    const cmd = 'W=/abs/wt; G=$W/.lane/gates; rm -f $G/*.log $G/done; git -C $W diff'
    const r = run(cmd, { agentId: 'a0123' })
    expect(r.status).toBe(0)
    expect(r.denied).toBe(true)
    expect(r.reason).toContain('W=/abs/wt; G=$W/.lane/gates; rm -f "${G:?}"/*.log $G/done; git -C $W diff')
  })

  it('lets the guarded form through', () => {
    expect(run('rm -f "${G:?}"/*.log', { agentId: 'a0123' }).denied).toBe(false)
  })

  it('denies a trailing slash and a second variable directly under a variable', () => {
    expect(run('rm -rf "$D"/').denied).toBe(true)
    expect(run('M=/abs/m; rm -rf $M/$m/.git').denied).toBe(true)
  })

  it('denies $VAR/<top-level name> when VAR is neither assigned in the command nor in the environment', () => {
    const r = run('rm -rf $S/usr; echo done')
    expect(r.denied).toBe(true)
    expect(r.reason).toContain('rm -rf "${S:?}"/usr; echo done')
    // a name that is not a known top-level directory is not a critical path for the harness
    expect(run('rm -rf $S/mut').denied).toBe(false)
  })

  it('lets $VAR/name through when VAR is set in the inherited environment or assigned in the command', () => {
    expect(run('rm -rf $S/usr', { env: { S: '/tmp/s' } }).denied).toBe(false)
    expect(run('S=/tmp/s; rm -rf $S/usr').denied).toBe(false)
  })

  it('denies a variable derived from the working directory and asks for a literal path, not a guard', () => {
    const r = run('M=$(pwd); rm -rf "${M:?}"')
    expect(r.denied).toBe(true)
    expect(r.reason).toContain('literal absolute path')
    expect(r.reason).not.toContain('Run this instead')
    expect(run('R=$(git rev-parse --show-toplevel); rm -rf $R').denied).toBe(true)
  })

  it('denies literal critical paths and passes ordinary literal paths', () => {
    expect(run('rm -rf /tmp').denied).toBe(true)
    expect(run('rm -rf ~').denied).toBe(true)
    expect(run('rm -rf ..', { cwd: '/work/project' }).denied).toBe(true)
    expect(run('rm -rf /tmp/abc/def').denied).toBe(false)
    expect(run('rm -f /work/project/build/out.log').denied).toBe(false)
  })

  it('does not fire on rm that is not a command, or on a temporary directory from mktemp', () => {
    expect(run('git rm -r $X/*').denied).toBe(false)
    expect(run('grep "rm -rf $x/*" file').denied).toBe(false)
    expect(run("git commit -F - <<'EOF'\nrm -rf $X/*\nEOF").denied).toBe(false)
    expect(run('T=$(mktemp -d); rm -rf "$T"').denied).toBe(false)
    expect(run('D=/tmp/x; rm -rf $D').denied).toBe(false)
  })

  it('reads nested scripts: command substitution and bash -c', () => {
    expect(run('echo $(rm -rf $Q/*)').denied).toBe(true)
    const r = run('bash -c "rm -rf $Q/*"')
    expect(r.denied).toBe(true)
    expect(r.reason).toContain('parses a second time')
  })

  it('only warns when switched to warn mode', () => {
    const r = run('rm -f $G/*.log', { env: { WT_RM_CRITICAL_PATH_GUARD: 'warn' } })
    expect(r.denied).toBe(false)
    expect(r.out?.hookSpecificOutput?.additionalContext).toContain('"${G:?}"/*.log')
  })
})

describe('wt-rm-critical-path-guard-hook — PermissionRequest backstop', () => {
  it('answers a bypass-mode rm prompt with a refusal, even when the prediction saw nothing', () => {
    const r = run('eval "rm -f \\$X/*.log"', { event: 'PermissionRequest', permissionMode: 'bypassPermissions', agentId: 'a1' })
    expect(r.denied).toBe(true)
    expect(r.out.hookSpecificOutput.hookEventName).toBe('PermissionRequest')
    expect(r.reason).toContain('literal absolute path')
    // nothing to rewrite mechanically: the refusal must not hand back the same command as a fix
    expect(r.reason).not.toContain('Run this instead')
  })

  it('R2-J leaves a prompt alone when every rm target is a plain literal path', () => {
    // Only a non-literal target (variable, glob, substitution) can be what the critical-path check
    // stopped on; a prompt on this command was raised for something else.
    const bypass = { event: 'PermissionRequest' as const, permissionMode: 'bypassPermissions' }
    expect(run('curl https://example.com/data; rm -f /tmp/build.log', bypass).out).toBeNull()
    expect(run('curl https://example.com/data; rm -f $T', bypass).denied).toBe(true)
  })

  it('stays out of the way outside bypassPermissions and for commands without rm', () => {
    expect(run('rm -f $G/*.log', { event: 'PermissionRequest', permissionMode: 'default' }).out).toBeNull()
    expect(run('curl http://x', { event: 'PermissionRequest', permissionMode: 'bypassPermissions' }).out).toBeNull()
  })
})

describe('wt-rm-critical-path-guard-hook — registration', () => {
  it('is registered on PreToolUse and PermissionRequest for Bash', () => {
    const manifest = JSON.parse(readFileSync(PLUGIN_MANIFEST, 'utf8'))
    for (const event of ['PreToolUse', 'PermissionRequest']) {
      const commands = (manifest.hooks[event] ?? [])
        .filter((b: { matcher?: string }) => b.matcher === 'Bash')
        .flatMap((b: { hooks: { command: string }[] }) => b.hooks.map((h) => h.command))
      expect(commands.some((c: string) => c.includes('wt-rm-critical-path-guard-hook.mjs'))).toBe(true)
    }
  })
})
