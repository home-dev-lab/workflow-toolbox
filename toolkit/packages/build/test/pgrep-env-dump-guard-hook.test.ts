import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hookSandbox } from './helpers/hook-sandbox.js'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { safePs } from '../../../../plugin/bin/lib/process-listing-safe.mjs'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { simpleCommands } from '../../../../plugin/bin/lib/command-invocation.mjs'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const HOOK = join(REPO_ROOT, 'plugin/bin/wt-pgrep-env-dump-guard-hook.mjs')
const PLUGIN_MANIFEST = join(REPO_ROOT, 'plugin/.claude-plugin/plugin.json')

let journalDir: string

beforeEach(() => {
  journalDir = mkdtempSync(join(tmpdir(), 'wt-pgrep-journal-'))
})

afterEach(() => {
  rmSync(journalDir, { recursive: true, force: true })
})

function run(command: string, mode?: string, agent_id?: string) {
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command },
      agent_id,
    }),
    encoding: 'utf8',
    env: { ...process.env, WT_GUARD_MODE: undefined, WT_PGREP_GUARD_MODE: mode, WT_GUARD_JOURNAL_DIR: journalDir },
  })
  return {
    warned: res.stdout.includes('hookSpecificOutput'),
    stdout: res.stdout,
    status: res.status,
  }
}

describe('wt-pgrep-env-dump-guard-hook', () => {
  it('WARN: pgrep -af', () => {
    const r = run("pgrep -af zsh")
    expect(r.warned).toBe(true)
    expect(r.status).toBe(0)
  })

  it('WARN: pgrep -a', () => {
    const r = run('pgrep -a node')
    expect(r.warned).toBe(true)
  })

  it('WARN: ps -ef', () => {
    const r = run('ps -ef | grep node')
    expect(r.warned).toBe(true)
  })

  it('WARN: ps aux', () => {
    const r = run('ps aux')
    expect(r.warned).toBe(true)
  })

  it('WARN: ps -o args= with no -p PID filter', () => {
    const r = run('ps -o args=')
    expect(r.warned).toBe(true)
  })
})

describe('accepted PID-only process commands', () => {
  it('SILENT: pgrep -f pattern (PID only)', () => {
    const r = run('pgrep -f my-pattern')
    expect(r.warned).toBe(false)
    expect(r.stdout).toBe('')
  })

  it('SILENT: pgrep -c -f pattern (count only)', () => {
    const r = run('pgrep -c -f my-pattern')
    expect(r.warned).toBe(false)
  })

  it('SILENT: bare pgrep with no full-listing flag', () => {
    const r = run('pgrep my-pattern')
    expect(r.warned).toBe(false)
  })

  it('SILENT: ps -o args= -p <pid> (already-identified PID, sanctioned follow-up)', () => {
    const r = run("ps -o args= -p 1234 | cut -c1-120")
    expect(r.warned).toBe(false)
  })

  it('WARN: bare ps is outside the exact grammar', () => {
    const r = run('ps')
    expect(r.warned).toBe(true)
  })
})

describe('process guard registration and unrelated commands', () => {
  it('stays out of the way for a command with no pgrep/ps at all', () => {
    const r = run('echo hi')
    expect(r.warned).toBe(false)
    expect(r.stdout).toBe('')
  })

  it('is registered as a PreToolUse hook on Bash in the plugin manifest', () => {
    const manifest = JSON.parse(readFileSync(PLUGIN_MANIFEST, 'utf8'))
    const entries = manifest.hooks?.PreToolUse ?? []
    const wired = entries
      .filter((e: { matcher?: string }) => e.matcher === 'Bash')
      .flatMap((e: { hooks?: { command?: string }[] }) => e.hooks ?? [])
      .some((h: { command?: string }) =>
        h.command?.includes('wt-pgrep-env-dump-guard-hook.mjs'),
      )
    expect(wired).toBe(true)
  })
})

const FIRING_COMMANDS = [
  'pgrep -fa node', 'pgrep -f -a node', 'pgrep -af x | head', 'ls; pgrep -la x',
  "bash -c 'pgrep -fa x'", 'echo $(pgrep -fa x)', 'nice -n 19 pgrep -fa x',
  'ps -ef', 'ps aux', 'ps auxe', 'ps e', 'ps -f', 'ps -o args=',
  'true && pgrep -a x', 'false || ps e', 'true\nps aux', 'echo `pgrep -fa x`',
  'echo "$(pgrep -fa x)"', "sh -c 'ps aux'", "zsh -c 'ps -ef'",
  'X=value env -i sudo -u root timeout 5 command pgrep -f -a x',
  'env X=value nice -n 19 ps aux', 'pgrep -af x',
  'ps -o args= -p 123; ps -o args=', 'ps -e -f',
]

const SILENT_COMMANDS = [
  'pgrep -f node', 'pgrep -c -f node', 'ps -o args= -p 123 | cut -c1-120',
  'grep -n "pgrep -fa" file.md', 'git commit -m "explain pgrep -fa"',
  "cat > f <<'EOF'\npgrep -fa\nEOF", "echo 'ps -ef'", 'printf \'%s\\n\' "pgrep -fa"',
  'echo pgrep -fa', 'echo ps -ef', "echo '$(pgrep -fa x)'", 'echo \\`ps -ef\\`',
  'echo "pgrep -fa; ps aux"',
  '# pgrep -fa x\necho safe', 'env printf "%s" "pgrep -fa"',
  'echo "a \\"quoted\\""; printf "%s" "pgrep -fa"',
]

function sandboxRun(command: string, mode?: string, agent_id?: string, modules = {}, extraEnv = {}) {
  const sandbox = hookSandbox()
  sandbox.fs.mkdirSync('/fixture/config/plugins/store', { recursive: true })
  sandbox.fs.writeFileSync('/fixture/config/plugins/store/wt-secret-guard.json',
    JSON.stringify({ salt: 'synthetic-fixture', detections: { entries: [] } }))
  const result = sandbox.run('wt-pgrep-env-dump-guard-hook.mjs', {
    hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command },
    session_id: 'test-session', agent_id,
  }, { WT_GUARD_MODE: mode === 'observe' ? mode : undefined,
    WT_PGREP_GUARD_MODE: mode, ...extraEnv }, [], modules)
  const entries = (sandbox.fs.readdirSync('/fixture/journal') as string[])
    .filter((name) => name.endsWith('.ndjson'))
    .flatMap((name) => String(sandbox.fs.readFileSync(`/fixture/journal/${name}`, 'utf8')).trim().split('\n'))
    .map((line) => JSON.parse(line))
  return { ...result, entries }
}

describe('parsed invocation warnings', () => {
  it.each(FIRING_COMMANDS)('warns by default for %s', (command) => {
    const result = sandboxRun(command)
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toContain('pgrep-env-dump guard')
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBeUndefined()
  })
  it.each(SILENT_COMMANDS)('stays silent for %s', (command) => {
    assertSilent(command)
  })
})

function assertRefusal(command: string, agent?: string) {
  const result = sandboxRun(command, 'enforce', agent)
  expect(result.status).toBe(0)
  const output = JSON.parse(result.stdout).hookSpecificOutput
  expect(output.permissionDecision).toBe('deny')
  for (const safe of ['pgrep -f <pattern>', 'pgrep -c -f <pattern>', 'ps -o comm= -p <pid>']) {
    expect(output.permissionDecisionReason).toContain(safe)
  }
}

describe('explicit enforcement for main sessions and subagents', () => {
  it.each(FIRING_COMMANDS)('refuses %s for both callers', (command) => {
    assertRefusal(command)
    assertRefusal(command, 'worker')
  })
  it.each(SILENT_COMMANDS)('keeps %s silent for both callers', (command) => {
    assertSilent(command, 'enforce')
    assertSilent(command, 'enforce', 'worker')
  })
  it('refuses unresolved input when the matcher throws in enforce mode', () => {
    const result = sandboxRun('pgrep -fa node', 'enforce', 'worker', {
      './lib/command-invocation.mjs': { simpleCommands: () => { throw new Error('matcher failure') } },
    }, { WT_SDK_ROLE_GUARD_FAILURE: 'closed' })
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.entries[0].evidence.unparsed).toBe('yes')
  })
})

describe('precision journal decisions', () => {
  it.each([
    ['pgrep -fa x', undefined, 'warned', 'fired'],
    ['echo "pgrep -fa"', undefined, 'silent', 'silent-on-mention'],
    ["cat <<'EOF'\npgrep -fa x\nEOF", 'enforce', 'silent', 'silent-on-mention'],
    ['pgrep -fa x', 'enforce', 'blocked', 'refused'],
    ['pgrep -fa x', 'observe', 'silent', 'fired'],
  ])('journals exactly one decision for %s in %s', (command, mode, decision, outcome) => {
    const result = sandboxRun(command!, mode)
    expect(result.entries).toEqual([expect.objectContaining({ decision, evidence: expect.objectContaining({ outcome }) })])
    expect(JSON.stringify(result.entries)).not.toContain(command)
    if (mode === 'observe') expect(result.stdout).toBe('')
  })
})

function assertSilent(command: string, mode?: string, agent?: string) {
  const result = sandboxRun(command, mode, agent)
  expect(result.status).toBe(0)
  expect(result.stdout).toBe('')
  expect(result.stderr).toBe('')
  expect(result.entries).toEqual(/\b(?:pgrep|ps)\b/.test(command)
    ? [expect.objectContaining({ class: 'mention', evidence: expect.objectContaining({ outcome: 'silent-on-mention' }) })] : [])
}

const REVIEW_HITS = [
  ['F-H2', 'if pgrep -af vite; then true; fi'], ['F-H2', 'for i in 1 2; do ps aux; done'],
  ['F-H2', 'while pgrep -fa x; do true; done'], ['F-H2', '! pgrep -a x'],
  ['F-H2', '{ ps -ef; }'], ['F-H2', 'time ps aux'], ['F-H2', 'noglob builtin command ps -ef'],
  ['F-H3', 'cd /r && \\\n  ps aux'],
  ...['ax', 'axu', 'faux', 'axjf', 'x', '-eF', '-F', '-eo pid,cmd', '-eo pid,args',
    '-e -o pid,command', '-e --format=args', '-e -oargs='].map((args) => ['F-H4', `ps ${args}`]),
  ...['xargs -I {} ps -fp {}', "watch -n1 'ps aux'", 'exec ps -ef', 'nohup ps -ef',
    'eval "ps -ef"', "su -c 'ps -ef'", 'sudo -iu root ps -ef',
    "bash -o pipefail -c 'ps -ef'", "bash -euo pipefail -c 'ps -ef'", "dash -c 'ps -ef'",
    "bash <<'EOF'\nps -ef\nEOF", 'bash <<< "ps -ef"', "echo 'ps -ef' | sh",
    'cat <<EOF\n$(ps aux)\nEOF', 'cat <<EOF\n`ps aux`\nEOF'].map((cmd) => ['F-M2', cmd]),
  ['F-M4', "ps -ef; printf $'it\\'s'"], ['F-M5', 'pgrep --list-full node'],
  ['F-M5', 'pgrep --list-full --full node'], ['F-M6', 'ps -o pid,args -p $(pgrep -d, -f node)'],
  ['F-M6', 'ps -e -o args= -p 1'], ['F-M6', 'ps -f -p 1,2'], ['F-M6', 'ps ax -p 1'],
  ['F-M8', 'echo "$(echo $((1+2)); ps -ef)"'], ['F-L4', 'env -S "ps -ef"'],
  ['F-L4', '((x << 4))\nps -ef'], ['F-M6', 'ps -o pid,args -p $PID'],
]

const REVIEW_SILENCE = [
  ['F-M1/Astra-1', 'ps -p 123 -o user'],
  ['Astra-2', 'pgrep -ualice node'], ['Astra-3', 'command -p -v ps -f'],
  ['Astra-4', 'echo $((ps -foo))'], ['F-L4', '((x << 4))'], ['F-L4', 'cmd=(ps -ef)'],
  ['F-M7', 'grep -n "pgrep -fa x" f.md'], ['F-M7', 'git commit -m "explain pgrep -a usage"'],
]

describe('review regression locks', () => {
  it.each([undefined, 'observe'])('F-M7/Astra default subagent and observe contract: %s', (mode) => {
    const result = sandboxRun('ps aux', mode, 'worker')
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.entries[0].decision).toBe(mode === 'observe' ? 'silent' : 'warned')
    if (mode === 'observe') expect(result.stdout).toBe('')
    else expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBeUndefined()
  })
  it.each(REVIEW_HITS)('%s warns and enforces: %s', (_id, command) => {
    const result = sandboxRun(command)
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain('additionalContext')
    assertRefusal(command)
  })
  it.each(REVIEW_SILENCE)('%s stays silent: %s', (_id, command) => assertSilent(command, 'enforce'))
  it('F-M9 shared enforce mode cannot enable denial; journal records dedicated mode', () => {
    const result = sandboxRun('ps aux', undefined, 'worker', {}, { WT_GUARD_MODE: 'enforce' })
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBeUndefined()
    expect(result.entries[0].evidence.mode).toBe('warn')
    expect(sandboxRun('ps aux', 'enforce').entries[0].evidence.mode).toBe('enforce')
  })
  it('F-M4 malformed input is a journaled finding', () => {
    const result = sandboxRun('ps -ef; echo "', 'enforce', 'worker', {}, { WT_SDK_ROLE_GUARD_FAILURE: 'closed' })
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.entries[0].evidence.unparsed).toBe('yes')
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
  })
})

describe('ordinary traffic journal accounting', () => {
  it('F-H1 bare process words produce mentions, never full-listing journal-reader firings', () => {
    const sandbox = hookSandbox()
    for (let day = 0; day < 24; day++) {
      for (const command of ['pwd', 'git status --short', 'node --version', 'echo safe', 'grep ps notes.txt', 'ls pgrep']) {
        sandbox.run('wt-pgrep-env-dump-guard-hook.mjs', {
          hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command },
        })
      }
    }
    const reader = sandbox.run('wt-pgrep-env-dump-guard-hook.mjs', {}).load(
      join(REPO_ROOT, 'plugin/bin/lib/guard-journal-read.mjs')) as {
        readGuardJournal: (options: { baseDir: string }) => {
          totalEvents: number; rows: { classes: Record<string, number>; warned: number; blocked: number }[]
        }
      }
    const summary = reader.readGuardJournal({ baseDir: '/fixture/journal' })
    expect(summary.totalEvents).toBe(48)
    expect(summary.rows).toEqual([expect.objectContaining({ classes: { mention: 48 }, warned: 0, blocked: 0 })])
  })
})

const ENVIRONMENT_COMMANDS = ['ps e -p 1234', 'ps eww -p 1234', 'ps -p 1234 e']
const FULL_FORMATS = ['-f', '-F', '-o args', '-o cmd', '--format=command', 'ww', '-o args:80', '-O args', '--Format=cmd']
const UNLISTED_FORMATS = ['-f', '-F', 'ww', '-o args:80', '-O args', '--Format=cmd']
const WIDENING_SELECTORS = ['-u root', '-U root', '-C node', '-g 1', '-G 1', '-t tty1',
  '-q 2', '-s 1', '--ppid 1', '--sid 1', '--user=root', '-uroot', '-Cnode', '-e', '-A', 'ax',
  'U root', 'Uroot', 't tty1', 'ttty1', '--group=1', '-a', '-d', '-N']
const SINGLE_PIDS = ['-p 1234', '--pid 1234', '--pid=1234', '-p $$', '-p $PPID', '-p $!']

function assertClassification(command: string, fires: boolean) {
  for (const mode of ['warn', 'enforce', 'observe']) {
    const result = sandboxRun(command, mode)
    expect(result.status, command).toBe(0)
    expect(result.stderr, command).toBe('')
    const outcome = fires ? mode === 'enforce' ? 'refused' : 'fired' : 'silent-on-mention'
    expect(result.entries, command).toEqual([expect.objectContaining({
      class: fires ? 'full-listing-pgrep-ps' : 'mention', evidence: expect.objectContaining({ outcome }),
    })])
    if (!fires || mode === 'observe') expect(result.stdout, command).toBe('')
    else expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, command)
      .toBe(mode === 'enforce' ? 'deny' : undefined)
  }
}

describe('process listing selector and format invariant', () => {
  it.each(ENVIRONMENT_COMMANDS)('BSD environment always fires: %s', (command) => assertClassification(command, true))
  it.each(['ps -p 1 -u root -f', 'ps -p 1 -C node -o args'])(
    'widened one-PID reproduction fires: %s', (command) => assertClassification(command, true))
  it.each(['ps -fp 1234'])('unlisted full flag fires even for one PID: %s', (command) => assertClassification(command, true))
  it.each(UNLISTED_FORMATS)('unlisted format always fires: %s',
    (format) => assertClassification(`ps -p 1234 ${format}`, true))
  it.each(FULL_FORMATS)('only one literal PID permits full format %s', (format) => {
    for (const pid of SINGLE_PIDS) {
      assertClassification(`ps ${pid} ${format}`, UNLISTED_FORMATS.includes(format))
    }
    for (const pid of ['-p 1,2', '-p 1 -p 2', '-p1234', '-q 1234', '-p $(pgrep node)', '']) {
      assertClassification(`ps ${pid} ${format}`, true)
    }
  })
  it.each(WIDENING_SELECTORS)('additional selector removes the one-PID exception: %s', (selector) => {
    for (const format of FULL_FORMATS) {
      assertClassification(`ps -p 1 ${selector} ${format}`, true)
      assertClassification(`ps ${format} ${selector} -p 1`, true)
    }
  })
  it.each(['grep ps notes.txt', 'ls ps', 'pgrep -ualice node',
    'command -p -v ps -f'])('precision remains silent: %s', (command) => assertClassification(command, false))
})

const MODEL_HITS = [
  ...['-aux', '-aux | grep node', '-auxww', '-auxf', '-ax', '-x', '-auxe', '-axe']
    .map((args) => ['H1', `ps ${args}`]),
  ...['u', 'l', 'j', 's', 'v', 'r', 'T', 't', 'h', 'U $USER', 'U root',
    '-U root -u root u', '-C node u', 'p 1,2,3'].map((args) => ['H2', `ps ${args}`]),
  ...['pgrep -f zsh | xargs ps', 'ps $(pgrep -f zsh)', 'ps $$', 'ps $PPID', 'ps 1234 5678',
   'pgrep node | xargs ps -p', 'ps -p $(pgrep -f node)'].map((cmd) => ['H3', cmd]),
  ...['-e -O user', '-A -O pcpu', '-O ppid', 'O %cpu'].map((args) => ['H4', `ps ${args}`]),
  ...['for p in $(pgrep -f zsh); do ps -o args= -p $p; done',
    'pgrep -f zsh | while read p; do ps -fp $p; done', 'p=$(pgrep -f zsh); ps -fp $p',
    'ps -fp $PPID', 'ps -o args= -p $BASHPID'].map((cmd) => ['M1', cmd]),
  ...['time -p ps -ef', '/usr/bin/time ps aux', 'setsid ps aux', 'stdbuf -oL ps -ef',
    'ionice -c3 ps aux', 'strace -f ps aux', 'doas ps aux', 'busybox ps -ef',
    "script -qc 'ps aux' /dev/null", 'find . -maxdepth 0 -exec ps aux \\;',
    'coproc ps aux', "trap 'ps aux' EXIT"].map((cmd) => ['M2', cmd]),
  ['M3', 'sudo -uroot ps -ef'],
  ...["cat <<'EOF' | bash\nps -ef\nEOF", "printf 'ps -ef\\n' | sh", "echo 'ps -ef' | bash -s",
    "echo 'ps -ef' | bash -", "echo -e 'ps -ef' | sh"].map((cmd) => ['M4', cmd]),
  ...['-E -p 1234', '-Ef'].map((args) => ['M5', `ps ${args}`]),
]

const MODEL_SILENCE = ['ps -o args= -p 1234',
  'pgrep -c -f x', 'grep ps notes.txt', 'cmds+=(ps -ef)']
const UNLISTED_MODEL_FORMS = ['ps -fp 1234', 'ps -C node', 'ps axo pid,comm',
  'ps ax -o pid,ppid,comm', 'ps x -o pid,etime,comm', 'ps -ew', 'ps -eo pid,comm -ww',
  'ps axc', 'ps -q 1234 -o args=', 'ps -eo pid,comm k etime', 'ps --help all']

const EXTRA_HITS = ['pgrep --list-f node', "ps -eo '%p %a'", 'ps -eo %a',
  "su - alice -c 'ps -ef'", "bash --rcfile f -c 'ps -ef'", 'env -i -S "ps -ef"',
  'env --split-string="ps -ef"', 'watch --interval 1 ps aux', 'sudo -D /tmp ps -ef',
  'xargs -a pids.txt ps -fp', 'function f { ps aux; }; f', 'o=-ef; ps $o', 'ps ${F:--ef}',
  'ps -o args= -p 1234 T', 'ps -fp 1 2 3', 'ps p 1234 -o args=', 'ps -f -p $PID', 'ps -f -p ${PID}',
   'ps -f -p $$', 'ps -o environ', 'ps -o args= -p $1', 'ps -o args= -p ${pids[0]}']

const FORMAT_OVERRIDES = ['ps axo pid,comm e', 'ps -o pid,comm -E']

const ATTACHED_SELECTORS = [
  ['-uroot', '-u root'], ['-Uroot', '-U root'], ['-Groot', '-G root'],
  ['-ttty1', '-t tty1'], ['-Cexample', '-C example'],
] as const

describe('attached selector values preserve the selection and format invariant', () => {
  it.each(ATTACHED_SELECTORS)('%s widens exactly like %s', (attached, separated) => {
    for (const format of FULL_FORMATS) {
      assertClassification(`ps -p 1 ${format}`, UNLISTED_FORMATS.includes(format))
      for (const selector of [attached, separated]) {
        assertClassification(`ps -p 1 ${selector} ${format}`, true)
        assertClassification(`ps ${format} ${selector} -p 1`, true)
      }
    }
  })
  it.each(ATTACHED_SELECTORS)('%s is unlisted even with narrow output like %s', (attached, separated) => {
    for (const selector of [attached, separated]) {
         assertClassification(`ps ${selector}`, true)
         assertClassification(`ps -p 1 ${selector}`, true)
         assertClassification(`ps -p 1 ${selector} -o pid,comm`, true)
         assertClassification(`ps -o pid,comm ${selector} -p 1`, true)
    }
  })
})

describe('one fullness decision per ps invocation', () => {
  it.each(MODEL_HITS)('%s warns and enforces: %s', (_id, command) => assertClassification(command, true))
  it.each(MODEL_SILENCE)('explicit names-only and identified PID stay silent: %s',
    (command) => assertClassification(command, false))
  it.each(UNLISTED_MODEL_FORMS)('formerly modelled form is outside the allow-list: %s',
    (command) => assertClassification(command, true))
  it.each(EXTRA_HITS)('additional bounded parser coverage: %s', (command) => assertClassification(command, true))
  it.each(FORMAT_OVERRIDES)('environment flags override names-only format: %s',
    (command) => assertClassification(command, true))
  it.each(['then', 'elif', 'else', 'until'])('recognises control prefix %s',
    (prefix) => assertClassification(`${prefix} ps -ef`, true))
  it.each(['--User root', '--Group 1', '--tty tty1', '--everyone', '--all', '--deselect'])
    ('selector %s invalidates a literal PID exemption', (selector) => assertClassification(`ps -fp 1 ${selector}`, true))
  it.each(['ps aux', 'ps -o args=', 'ps -aux'])('parser failure refuses unresolved form %s', (command) => {
    const result = sandboxRun(command, 'enforce', undefined, {
      './lib/command-invocation.mjs': { simpleCommands: () => { throw new Error('synthetic parse failure') } },
    })
    expect(result.stdout).toContain('additionalContext')
    expect(result.entries[0].evidence.unparsed).toBe('yes')
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
  })
  it('observe plus dedicated enforce never journals a denial', () => {
    const result = sandboxRun('ps aux', 'enforce', undefined, {}, { WT_GUARD_MODE: 'observe' })
    expect(result.stdout).toBe('')
    expect(result.entries[0]).toMatchObject({ decision: 'silent', evidence: { outcome: 'fired', mode: 'enforce' } })
  })
})

const NARROW_REVIEW_COMMANDS = [
  'ps -p $$', 'ps -p "$PID"', 'ps -p 123,456', 'ps -eopid,uid', 'ps -eopid,comm,user',
  'ps -q 123,456', 'ps --pid=123,456',
  'ps -e -o "comm=process command"',
]

const REPAIRED_PS_VALUES = [
  '-p $$', '-p "$PID"', '-p 123,456', '-q 123,456', '--pid=123,456',
  '-eopid,uid', '-eopid,comm,user', '-e -o "comm=process command"', '-q "$PIDS"',
  '-G root -g daemon -U root -u daemon -s 1 -t tty1',
]
const UNLISTED_REVIEW_FORMS = ['ps -o pid,comm -LCfirefox', 'ps -o pid,comm -Ludaemon',
  'ps -e --width 120', 'pgrep -l node', 'pgrep --list-name node', 'ps --rows 30', 'ps -e -D %F',
  'ps --quick-pid=$(pgrep node)', 'ps -LC$(pgrep node)', 'ps -Lu"$USER"', 'ps -auroot',
  'ps -e --cols 120', 'ps -e --columns 120', 'ps --lines 30', 'ps --width=120', 'ps --rows=30',
  'ps -D%F', 'ps -D "$DATE_FORMAT"', 'ps -C example -G root -g daemon -U root -u daemon -s 1 -t tty1',
  'ps -C node -o pid=', 'ps -f -p 1234', 'ps -Cexample', 'ps -C example',
  'ps -p $(pgrep -d, node)']

describe('option values never choose the output format', () => {
  it.each(NARROW_REVIEW_COMMANDS)('formerly narrow review form now fires: %s',
    (command) => assertClassification(command, true))
  it.each(REPAIRED_PS_VALUES)('selector/display without exact format now fires: %s',
    (args) => assertClassification(`ps ${args}`, true))
  it.each(REPAIRED_PS_VALUES)('full flag respects an explicit format after consuming %s', (args) => {
    assertClassification(`ps ${args} -f`, true)
    assertClassification(`ps -f ${args}`, true)
  })
  it.each(UNLISTED_REVIEW_FORMS)('formerly narrow form is outside the allow-list: %s',
    (command) => assertClassification(command, true))
  it.each(['-eopid,args', '-eopid,command', '-eoargs=heading', '-e --width 120 -o args',
    '-o "$FORMAT"', '-o $(printf args)', '-o ""'])('full or unknown output format fires: %s',
    (args) => assertClassification(`ps ${args}`, true))
  it.each(['-a'])
    ('pgrep full command output still fires: %s', (args) => assertClassification(`pgrep ${args} node`, true))
})

describe('discriminating review assertions', () => {
  it('substitution provenance is required for the literal-PID exception', () => {
    assertClassification('ps -fp 1$(printf 2)', true)
  })
  it('xargs appended input invalidates a literal-PID exception', () => {
    assertClassification('pgrep node | xargs ps -fp 1234', true)
  })
  it.each(['--Format=comm', '--Format comm', '-O comm'])('preloaded non-args format fires: %s',
    (format) => assertClassification(`ps ${format}`, true))
  it.each(['ps aux --help all', 'ps -ef --help=all', 'ps e --help all'])
    ('unlisted help is still a finding: %s', (command) => assertClassification(command, true))
  it.each(['-ufox', '-Uexample', '-Gexample', '-texample'])
    ('unlisted selector text fires: %s', (selector) => assertClassification(`ps ${selector}`, true))
  it.each(['ps -p ${PID}', 'ps -p $PID'])
    ('unquoted variable selector is a finding: %s', (command) => assertClassification(command, true))
  it('literal shell PID still requires a format', () => assertClassification('ps -p $$', true))
  it.each(['-Cexample', '-LCfirefox', '-Ludaemon'])
    ('unlisted selector is a finding: %s', (selector) => assertClassification(`ps ${selector}`, true))
  it('environment overrides narrow output without a second full flag', () => {
    assertClassification('ps -E -o pid,comm -p 1234', true)
  })
  it.each(['axo pid,comm e'])
    ('format overrides fire independently: %s', (args) => assertClassification(`ps ${args}`, true))
})

const SPLIT_PID_COMMANDS = [
  'ps -p $(pgrep node)', 'ps -p $(pgrep -f zsh)', 'ps -p $(pidof nginx)',
  'pgrep node | xargs ps -p', 'pgrep node | xargs ps -p 1',
  'ps -p 123 456', 'ps --pid 123 456', 'ps -p 1 $OPTS', 'ps -p $(pgrep -x node)',
]
const COMPATIBILITY_BSD_COMMANDS = [
  'ps -wwaux', 'ps -waux', 'ps -eaux', 'ps -eux', 'ps -auxH', 'ps -auxZ', 'ps -auxg',
]

describe('PID operand and compatibility BSD regressions', () => {
  it.each(SPLIT_PID_COMMANDS)('split or trailing PID operands fire: %s',
    (command) => assertClassification(command, true))
  it.each(COMPATIBILITY_BSD_COMMANDS)('compatibility BSD clusters fire: %s',
    (command) => assertClassification(command, true))
  it.each(['ps -p "$PID"', 'ps -p 123,456', 'ps -p $$'])
     ('single-argument PID neighbours require a format: %s', (command) => assertClassification(command, true))
})

const NARROW_PID_SOURCES = [
  'ps -p $(pgrep -n -x node)', 'ps -p $(pgrep -o node)',
  'pgrep -x node | xargs -r -n 1 ps -p', 'ps --pid=$(pgrep -d , -x node)',
  'ps -p $(pgrep --delimiter=, node)', 'ps -p $(pgrep -d, -u 1000 node)',
  'ps -p $(printf "%s" "$$")',
]
const EXPLICIT_NARROW_FORMATS = [
  'ps -e -f -o pid,comm', 'ps -f -o pid,comm', 'ps -o pid,comm -F',
  'ps -O user -o pid,comm', 'ps -o pid,comm O user',
  'ps -p $(pgrep node) -o pid,comm', 'pgrep node | xargs ps -o pid,comm -p',
]

const ALLOW_LIST_HITS = [
  'pgrep -- -fa', 'ps -p 123; ps -e', 'ps -o pid=', 'ps -e',
  'ps -u testuser -o pid,comm', 'ps -U root', 'ps -eo etime', 'ps -u alice', 'ps -eo pid,comm',
  'pgrep -F allow-list.pid', 'ps -p "$(cat app.pid)" -o pid=',
  'ps -o pid= -o "comm=process command" --no-headers --sort pid',
  'ps --format=pid,comm --ppid 1', 'ps -u alice -o pid,comm',
  './scripts/ps aux', '/usr/bin/ps aux', '/usr/bin/pgrep -af x',
  'pgrep -fl node', 'pgrep -lf node', 'busybox pgrep -fl node',
  'ps -au', 'ps -u', 'ps -eu', 'ps -auww', 'ps -ef -o pid,comm',
  'ps -e -f -o pid,comm', 'ps -efo pid,comm', 'ps -eo pid,comm -f',
  'ps -e -x -o pid,comm', 'ps -fp 1234', 'ps -ww -o command -p 1234',
  'pids=$(pgrep -f node); ps -p $pids', 'ps -p $(pgrep node)',
  'PS_FORMAT=pid,args ps -e', 'COLUMNS=200 ps -o comm=',
  'env PS_FORMAT=pid,args ps -e', 'ps -eo DefBSD', 'ps -eo Std_f',
  'sudo ps aux', 'timeout 5 ps -ef', "bash -c 'ps aux'", 'echo x; ps aux',
  'ps -p $(pgrep -n node)', 'ps -p $(pgrep -d, node)', 'ps -p $pid -o comm=',
  'ps -p "$@"', 'ps -p "${pids[@]}"', 'ps -o madeup', 'ps --unknown',
  'ps -o args= -q 1234', 'ps -o args= -p 1,2', 'ps -o args= -p "$(cat app.pid)"',
  'ps -p \'$pid\'', 'ps -o pid=; echo "',
  'busybox ps -e', 'busybox ps -A',
]
const ALLOW_LIST_SILENCE = [
  'pgrep -P 1234', 'pgrep -f -u alice node', 'pgrep -u alice node',
  'pgrep -P 1234 -g 1 -G 1 -s 1 -t tty1 -U 1 node',
  'ps -o pid=,etime=,comm= -p 1234', 'ps -o pid=,etime=,comm= -p "$pid"',
  'ps -o args= -p "$pid"', 'ps -p $$ -o comm=',
  "echo 'ps aux'", "cat <<'EOF'\nps aux\nEOF", 'docker ps',
  'git log --grep ps', 'grep -n ps notes.txt',
]

describe('closed safe-form acceptance', () => {
  it.each(ALLOW_LIST_HITS)('warns and refuses unresolved or unlisted form: %s', (command) => {
    expect(sandboxRun(command).stdout, command).toContain('additionalContext')
    assertRefusal(command)
    assertRefusal(command, 'worker')
  })
  it.each(ALLOW_LIST_SILENCE)('permits safe forms and mentions: %s', (command) => {
    assertSilent(command)
    assertSilent(command, 'enforce', 'worker')
  })
})

describe('platform default-output seam', () => {
  it.each(['linux', 'darwin', 'win32'])('requires the same exact grammar on every host: %s', (platform) => {
    for (const command of ['ps -e', 'ps -A', 'ps']) {
      expect(safePs(simpleCommands(command, 0, 'guard')[0], platform)).toBe(false)
    }
    expect(safePs(simpleCommands('ps -eo pid,comm', 0, 'guard')[0], platform)).toBe(false)
    expect(safePs(simpleCommands('ps -h -o pid', 0, 'guard')[0], platform)).toBe(false)
    expect(safePs(simpleCommands('ps -o pid,comm -p $$', 0, 'guard')[0], platform)).toBe(true)
  })
})

describe('narrow process output precision regressions', () => {
  it.each(NARROW_PID_SOURCES)('unquoted PID sources are outside the allow-list: %s',
    (command) => assertClassification(command, true))
  it.each(EXPLICIT_NARROW_FORMATS)('explicit format cannot permit unlisted flags or split PIDs: %s',
    (command) => assertClassification(command, true))
  it.each(['-lf', '-l -f', '-f -l', '-fl', '--list-name --full', '--full --list-name'])
    ('pgrep name output is outside the allow-list: %s', (args) => assertClassification(`pgrep ${args} node`, true))
  it.each(['ps -p $(pgrep node) -o args', 'pgrep node | xargs ps -fp', 'ps -fp $(pgrep -d, node)'])
    ('full command-line output still fires: %s', (command) => assertClassification(command, true))
})

const EXACT_GRAMMAR_HITS = [
  "ps -o 'pid= args=' -p $$", 'ps -o "comm=process command" -p $$', 'ps -h -p $$', 'ps -ux',
  'pids=$(pgrep -d, -f node); ps -o pid=,args= -p "$pids"',
  'export PS_FORMAT=args; ps -o pid= -p $$',
  "bash -c 'export PS_FORMAT=args; ps -o pid= -p $$'",
  'env -S "PS_FORMAT=args ps -o pid= -p 1"', 'busybox ps',
  'PS_PERSONALITY=bsd ps -o pid= -p $$', 'CMD_ENV=bsd ps -o pid= -p $$',
  'I_WANT_A_BROKEN_PS=1 ps -o pid= -p $$', 'pgrep --delim -- -a node',
  'pgrep $OPTS node', "pgrep $'-\\x61' node", 'sudo /bin/ps aux',
  'ps aux', 'ps -ef', 'ps -eo args', 'ps -e', 'ps', 'pgrep -a x', 'pgrep -fl x', 'pgrep -lf x',
  ...['PS_FORMAT', 'PS_PERSONALITY', 'CMD_ENV', 'I_WANT_A_BROKEN_PS', 'COLUMNS']
    .flatMap((name) => [`${name}=x pgrep -f node`, `export ${name}=x; pgrep -f node`,
      `env ${name}=x ps -o pid= -p $$`, `${name}=x; ps -o pid= -p $$`]),
  'ps -o pid= -p 1 -p 2', 'ps -o pid= -p1', 'ps -o pid= -p=1',
  'pgrep --full node', 'pgrep -D node', 'pgrep node extra', 'pgrep "${OPTS}" node',
  'pgrep -f n*', 'pgrep -f ~user', 'pgrep -f {node,bash}', 'pgrep -f "$(echo node)"',
]

const EXACT_GRAMMAR_SILENCE = [
  'ps -o pid= -o comm= -p 1',
  'pgrep -f pattern', 'pgrep -P 1234', 'pgrep -fx node',
  'ps -o pid=,etime=,comm= -p 1234', 'ps -o args= -p "$pid"',
  'ps -p $$ -o comm=', 'ps -o args= -p $$', 'ps -o args= -p $PPID', 'ps -o args= -p $!',
  'ps -o=pid= --pid 1', 'ps --format pid= --pid=1', 'ps -o pid= -p "${pid}"',
  'pgrep -P "$parent" -u "${user}" -fx node', 'pgrep -f "${pattern}"',
  '"$HOME/bin/tool" --version', '$PYTHON -m pytest', 'eval "$(ssh-agent -s)"',
  'bash -c "$cmd"', 'out+="$line"', 'arr[0]=$v', 'tool=ps; "$tool" -o pid',
  'echo "use ps aux to list"', "cat <<'EOF'\nps aux\nEOF",
  "pgrep -f 'literal$pattern'", 'ps -o pid= -p 1; export PS_FORMAT=args',
  'echo PS_FORMAT=args; ps -o pid= -p 1',
]

describe('exact accepted process invocation grammar', () => {
  it.each(EXACT_GRAMMAR_HITS)('warns and refuses every unlisted invocation: %s', (command) => {
    expect(sandboxRun(command).stdout, command).toContain('additionalContext')
    assertRefusal(command)
    assertRefusal(command, 'worker')
  })
  it.each(EXACT_GRAMMAR_SILENCE)('permits only accepted forms or non-invocations: %s', (command) => {
    assertSilent(command)
    assertSilent(command, 'enforce', 'worker')
  })
  it.each(['PS_FORMAT', 'PS_PERSONALITY'])('ambient %s invalidates accepted forms', (name) => {
    for (const command of ['ps -o pid= -p 1', 'pgrep -f node']) {
      const result = sandboxRun(command, 'enforce', 'worker', {}, { [name]: 'args' })
      expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
    }
  })
})

describe('real hook process enforce boundary', () => {
  it('denies a subagent invocation and stays silent on its quoted mention', () => {
    const denied = run('pgrep -fa synthetic-fixture', 'enforce', 'worker')
    expect(denied.status).toBe(0)
    expect(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
    expect(run('echo "pgrep -fa synthetic-fixture"', 'enforce', 'worker').stdout).toBe('')
  })
})

describe('safe process-listing precision corrections', () => {
  it.each([
    ['percentage fields', 'ps -p $$ -o %cpu,%mem'],
    ['repeated safe output options', 'ps -p $$ -o pid= -o comm='],
    ['space-separated safe fields', 'ps -p $$ -o "pid comm"'],
    ['attached parent selector', 'pgrep -P1234'],
    ['explicit end of options', 'pgrep -f -- node'],
    ['help-only env wrapper', 'env --help ps'],
  ])('SILENT: %s', (_item, command) => {
    assertClassification(command, false)
    assertSilent(command, 'enforce', 'worker')
  })
  it.each(['pgrep -f -a -- node', 'pgrep -fa node', 'pgrep -f -- node extra',
    'ps -p $$ -o pid= -o environ=', 'ps -p $$ -o "pid environ"'])
    ('retains refusal for %s', (command) => assertClassification(command, true))
  it('recommends comm identification without argument truncation', () => {
    const result = sandboxRun('pgrep -fa node', 'enforce', 'worker')
    const notice = JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason
    expect(notice).toContain('ps -o comm= -p <pid>')
    expect(notice).not.toMatch(/args=|cut -c|truncat/)
  })
})
