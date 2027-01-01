import { describe, expect, it } from 'vitest'
import { hookSandbox } from './helpers/hook-sandbox.js'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { simpleCommands } from '../../../../plugin/bin/lib/command-invocation.mjs'

// Every command here is a string given to the guard; none is ever run.
function reported(command: string): boolean {
  const sandbox = hookSandbox()
  sandbox.fs.mkdirSync('/fixture/config/plugins/store', { recursive: true })
  sandbox.fs.writeFileSync('/fixture/config/plugins/store/wt-secret-guard.json',
    JSON.stringify({ salt: 'synthetic-fixture', detections: { entries: [] } }))
  const result = sandbox.run('wt-pgrep-env-dump-guard-hook.mjs', {
    hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command },
  }, { WT_PGREP_GUARD_MODE: 'enforce' })
  expect(result.status).toBe(0)
  expect(result.stderr).toBe('')
  return result.stdout !== '' && JSON.parse(result.stdout).hookSpecificOutput.permissionDecision === 'deny'
}

const PRINTS_ARGUMENTS = [
  'ps -ef', 'ps aux', 'ps auxe', 'ps eww', 'ps -eo pid,args', 'ps -e -o pid -o command', 'ps -eF',
  'pgrep -fa x', 'pgrep -a x', 'pgrep --list-full x',
]
const POSITIONS: [string, (command: string) => string][] = [
  ['alone', (command) => command],
  ['in a substitution', (command) => `out=$(${command})`],
  ['after a semicolon', (command) => `cd dir; ${command}`],
  ['after &&', (command) => `cd dir && ${command}`],
  ['before a pipe', (command) => `${command} | head`],
  ['after a pipe', (command) => `true | ${command}`],
  ['in bash -c', (command) => `bash -c '${command}'`],
  ['in bash <<E', (command) => `bash <<E\n${command}\nE`],
]

describe('a listing that prints arguments is reported wherever it runs', () => {
  it.each(PRINTS_ARGUMENTS.flatMap((command) => POSITIONS.map(([place, wrap]) => [place, wrap(command)])))(
    '%s: %s', (_place, command) => expect(reported(command!)).toBe(true))
})

const EXECUTED_INPUT = [
  'bash <<E', "bash <<'E'", 'bash -s arg <<E', 'bash -s -- -v arg <<E', 'sh -o pipefail <<E', 'sh -eo pipefail <<E',
  'bash +x <<E', 'bash +O extglob <<E', 'bash --rcfile file <<E', 'bash - <<E', 'bash -- <<E', 'bash /dev/stdin <<E', 'bash /dev/fd/0 <<E', 'bash /proc/self/fd/0 <<E',
  'env A=1 bash <<E', 'nice -n 5 bash -s arg <<E', 'sudo -u root sh <<E', 'bash <<E -s arg', '<<E bash', 'zsh -f <<-E',
  'cat <<E | bash', 'cat <<E | bash -s arg', 'cat <<E | sh -o pipefail',
]
const PROGRAM_INPUT = [
  "zsh notes.zsh <<'E'", 'zsh notes.zsh <<E', 'node x.mjs <<E', 'python3 - <<E', 'bash -x notes.sh --flag <<E',
  'bash -o pipefail notes.sh <<E', 'bash -- notes.sh <<E', 'env A=1 zsh notes.zsh <<E', 'nice -n 5 bash notes.sh <<E',
  'sudo -u root sh notes.sh <<E', 'bash <<E notes.sh', 'bash "$script" <<E', 'bash -n <<E', "bash -c 'cat > file' <<E",
  'cat <<E | bash notes.sh',
]

describe('a heredoc is code only for the shell that executes it', () => {
  it.each(EXECUTED_INPUT)('executed: %s', (line) => expect(reported(`${line}\nps aux\nE`)).toBe(true))
  it.each(PROGRAM_INPUT)('input of a program: %s', (line) => {
    expect(reported(`${line}\nps aux\nE`)).toBe(false)
    expect(reported(`${line}\nThe reader's note isn't shell code\nE`)).toBe(false)
  })
  it('still reads the substitutions the outer shell expands in an unquoted body', () => {
    expect(reported('zsh notes.zsh <<E\n$(ps aux)\nE')).toBe(true)
    expect(reported("zsh notes.zsh <<'E'\n$(ps aux)\nE")).toBe(false)
  })
  it('still reads the commands after the body', () =>
    expect(reported("zsh notes.zsh <<'E'\ndon't\nE\nps aux")).toBe(true))
  it('applies the same rule to a here-string', () => {
    expect(reported('bash -s arg <<< "ps aux"')).toBe(true)
    expect(reported('bash notes.sh <<< "ps aux"')).toBe(false)
  })
  it('keeps each body with its own command', () => {
    expect(simpleCommands("bash <<A; zsh notes.zsh <<'B'\npwd\nA\nit's text\nB"))
      .toEqual([['bash'], ['zsh', 'notes.zsh'], ['pwd']])
  })
})

const WITHOUT_ARGUMENTS = [
  'ps -eo pid,comm', 'ps -eo pcpu=,pgid=,comm=', 'ps -eo stat=,pid=', 'ps -eopid,uid', 'ps -e -o pid -o comm',
  'ps -eo pid,comm:30 -ww', 'ps -eo pid=PID,comm=NAME', 'ps -eo pid,pcpu,comm --sort=-pcpu | head',
  'ps -eo pid,rss --sort -rss --no-headers', 'ps -A -o pid,ppid,comm', 'ps -o pid=', 'ps --format=pid,comm --ppid 1',
  'ps -u alice -o pid,comm', 'ps -C node -o pid=', 'ps -o pid,comm -LCfirefox',
  'ps -o etime=,ppid= -p $p', 'ps -o etime= -p "$p"', 'ps -o pid=,etime= -p $(cat app.pid)',
  'ps -p "$(cat app.pid)" -o pid=', 'ps -o pid= -p $a,$b', 'ps -o pid= -p 12,34', 'ps -o pid= -p 1 -p 2', 'ps -o pid=,etime= -p 12 34 56',
  'ps -o pid= -p1',
  'ps -o pid= -p"$p"', 'ps --format=stat= --pid=$p', 'ps -o ppid= -p ${pids[0]}', 'pgrep node | xargs ps -o pid,comm -p',
  'for p in 1 2; do ps -o etime=,ppid= -p $p; done',
]
const FIELDS_NOT_KNOWN = [
  'ps -o "$F"', 'ps -o $F', 'ps -eo pid,$F', 'ps -eo "pid,$F"', 'ps -eo"$F"', 'ps --format=$F', 'ps -o $(cat fields)',
  'ps -o pid -o "$F" -p 1', 'ps -eo pid,madeup', 'ps -eo environ', "ps -eo '%p %a'",
]
const FULL_OR_BSD_FLAG = [
  'ps -ef -o pid,comm', 'ps -efo pid,comm', 'ps -eo pid,comm -F', 'ps -eo pid,comm -l', 'ps axo pid,comm',
  'ps -eo pid,comm e', 'ps -E -o pid,comm', 'ps -axo pid,comm', 'ps -O comm -o pid', 'ps -eo pid,comm $OPTS',
  'ps $OPTS -o pid', 'ps -$f -o pid', 'ps -o pid,comm -p {1,-oargs}', 'ps -o pid -p 12 "$X"', 'ps -o pid -p 12 34 e',
]
const ONE_FIELD_PRINTS_ARGUMENTS = [
  'ps -eo args', 'ps -eocmd', 'ps -eo pid,args:80', 'ps -eo pid=,command=', 'ps -o pid -o args -p $p',
  'ps -o args= -p 1,2', 'ps -e -o "comm=process command"', 'ps --format pid,cmd --ppid 1',
]

describe('ps with a literal field list and no arguments', () => {
  it.each(WITHOUT_ARGUMENTS)('passes: %s', (command) => expect(reported(command)).toBe(false))
  it.each(FIELDS_NOT_KNOWN)('is reported when the fields are not known: %s',
    (command) => expect(reported(command)).toBe(true))
  it.each(FULL_OR_BSD_FLAG)('is reported with a full-format, BSD or unknown flag: %s',
    (command) => expect(reported(command)).toBe(true))
  it.each(ONE_FIELD_PRINTS_ARGUMENTS)('is reported when one field prints arguments: %s',
    (command) => expect(reported(command)).toBe(true))
  it('keeps the one-PID form with arguments', () => {
    expect(reported('ps -o args= -p 123')).toBe(false)
    expect(reported('ps -o args= -p "$pid"')).toBe(false)
    expect(reported('ps -o args= -p $pid')).toBe(true)
  })
  it.each(['-d,', '-d ,', '--delimiter=,', '-fd,'])('sees PIDs joined into one variable by pgrep %s', (delimiter) => {
    expect(reported(`pids=$(pgrep ${delimiter} node); ps -o pid=,args= -p "$pids"`)).toBe(true)
    expect(reported(`pids=$(pgrep ${delimiter} node); ps -o pid=,comm= -p "$pids"`)).toBe(false)
  })
})

const NUMBERS_ONLY = [
  'pgrep -f $V', 'pgrep -P $V', 'pgrep -f "$(cat pattern)"', 'pgrep -f n*', 'pgrep -f ~user', 'pgrep --full node',
  'pgrep -u $USER -fc', 'pgrep -d, -f node', 'pgrep -F app.pid', 'pgrep node extra', 'pgrep -- -fa', 'pgrep -f -- -a',
  'pgrep --newest --exact node', 'pgrep -f node | wc -l', 'pgrep -fu alice node', 'pgrep -f "literal -a"',
]
const NAMES_OR_ARGUMENTS = [
  'pgrep -f x -a', 'pgrep -f x --list-full', 'pgrep --list-f x', 'pgrep -u alice -a x', 'pgrep "-a" x', "pgrep '-fa' x",
  'pgrep $OPTS node', 'pgrep node $OPTS', 'pgrep -$f node', 'pgrep -l x', 'pgrep -fl x', 'pgrep --list-name x',
  'pgrep --delim -- -a x', 'pgrep -d -- -a x', 'pgrep -f {-a,node}',
]

describe('pgrep without -a or --list-full prints numbers only', () => {
  it.each(NUMBERS_ONLY)('passes: %s', (command) => expect(reported(command)).toBe(false))
  it.each(NAMES_OR_ARGUMENTS)('is reported: %s', (command) => expect(reported(command)).toBe(true))
})
