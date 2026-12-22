import { describe, expect, it } from 'vitest'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { simpleCommands } from '../../../../plugin/bin/lib/command-invocation.mjs'

describe('simpleCommands shell tokenizer', () => {
  it.each([
    ['ls; ps -ef && pgrep -fa x || echo done | head\ntrue',
      [['ls'], ['ps', '-ef'], ['pgrep', '-fa', 'x'], ['echo', 'done'], ['head'], ['true']]],
    ['grep -n "pgrep -fa" file.md', [['grep', '-n', 'pgrep -fa', 'file.md']]],
    ["cat > f <<'EOF'\npgrep -fa x\nEOF\nps -ef", [['cat'], ['ps', '-ef']]],
    ['echo "$(pgrep -fa x)"', [['pgrep', '-fa', 'x'], ['echo', '$()']]],
    ['echo `ps -ef`', [['ps', '-ef'], ['echo', '$()']]],
    ["echo '$(pgrep -fa x)'", [['echo', '$(pgrep -fa x)']]],
    ['echo $(printf "%s" "$(ps aux)")', [['ps', 'aux'], ['printf', '%s', '$()'], ['echo', '$()']]],
    ['X=value env -i sudo -u root nice -n 19 timeout 5 command ps -ef', [['ps', '-ef']]],
    ["bash -c 'sh -c \"ps -ef\"'", [['bash', '-c', 'sh -c "ps -ef"'], ['sh', '-c', 'ps -ef'], ['ps', '-ef']]],
    ['echo "not <<EOF"; ps -ef', [['echo', 'not <<EOF'], ['ps', '-ef']]],
    ['cat <<A <<-"B"\none\nA\n\tpgrep -fa x\n\tB\nps e', [['cat'], ['ps', 'e']]],
    ['echo hi # ps -ef\npgrep -f x', [['echo', 'hi'], ['pgrep', '-f', 'x']]],
    ['ps -o "args=" -p 123 > output', [['ps', '-o', 'args=', '-p', '123']]],
    ['echo \\$(ps -ef)', [['echo', '$'], ['ps', '-ef']]],
    ['printf "escaped \\\"; ps aux"', [['printf', 'escaped "; ps aux']]],
  ])('parses command words without executing %s', (command, expected) => {
    expect(simpleCommands(command)).toEqual(expected)
  })
})

describe('command provenance and executable input', () => {
  it.each([
    ['ps $(pgrep node)', ['ps', '$()']], ['ps -p `pgrep node`', ['ps', '-p', '$()']],
    ['pgrep node | xargs ps', ['ps', '$@']], ['xargs ps -p', ['ps', '-p', '$@']],
    ['sudo -uroot ps -ef', ['ps', '-ef']], ['sudo -iu root ps -ef', ['ps', '-ef']],
    ['time -p ps -ef', ['ps', '-ef']], ['/usr/bin/time ps aux', ['ps', 'aux']],
    ['setsid ps aux', ['ps', 'aux']], ['stdbuf -oL ps -ef', ['ps', '-ef']],
    ['ionice -c3 ps aux', ['ps', 'aux']], ['strace -f ps aux', ['ps', 'aux']],
    ['doas ps aux', ['ps', 'aux']], ['busybox ps -ef', ['ps', '-ef']],
    ["script -qc 'ps aux' /dev/null", ['ps', 'aux']],
    ['find . -maxdepth 0 -exec ps aux \\;', ['ps', 'aux']],
    ['coproc ps aux', ['ps', 'aux']], ["trap 'ps aux' EXIT", ['ps', 'aux']],
    ["cat <<'EOF' | bash\nps -ef\nEOF", ['ps', '-ef']],
    ["printf 'ps -ef\\n' | sh", ['ps', '-ef']], ["echo -e 'ps -ef' | sh", ['ps', '-ef']],
    ["echo 'ps -ef' | bash -s", ['ps', '-ef']], ["echo 'ps -ef' | bash -", ['ps', '-ef']],
    ['((x << 4))\nps -ef', ['ps', '-ef']], ['ps -U root', ['ps', '-U', 'root']],
  ])('preserves executable meaning of %s', (command, words) => expect(simpleCommands(command)).toContainEqual(words))
  it.each(["printf 'ps -ef\\n' | cat", "cat <<'EOF' | cat\nps -ef\nEOF", 'cmds+=(ps -ef)'])
    ('does not promote data to commands in %s', (command) => {
      expect(simpleCommands(command).some((words: string[]) => words[0] === 'ps')).toBe(false)
    })
})

describe('review shell grammar locks', () => {
  it.each([
    ['if ps -ef; then true; fi', ['ps', '-ef']],
    ['true && \\\n  ps aux', ['ps', 'aux']],
    ['echo "$(echo $((1+2)); ps -ef)"', ['ps', '-ef']],
    ["printf $'it\\'s'", ['printf', "it's"]],
    ['env -S "ps -ef"', ['ps', '-ef']],
    ['echo data >| f; ps -ef', ['ps', '-ef']],
  ])('recognises %s', (command, words) => expect(simpleCommands(command)).toContainEqual(words))
  it.each(['((x << 4))', 'cmd=(ps -ef)', 'echo $((ps -foo))', 'command -p -v ps -f'])(
    'does not invent an invocation in %s', (command) => {
      expect(simpleCommands(command).some((words: string[]) => words[0] === 'ps')).toBe(false)
    })
})

describe('selector uncertainty retains its argument boundary', () => {
  it.each([
    ['ps -fp 1$(printf 2)', [['printf', '2'], ['ps', '-fp', '1$()']]],
    ['ps -p $(pgrep -x node)', [['pgrep', '-x', 'node'], ['ps', '-p', '$()']]],
    ['pgrep node | xargs ps -fp 1234', [['pgrep', 'node'], ['ps', '-fp', '1234', '$@']]],
    ['pgrep node | xargs ps -f -p', [['pgrep', 'node'], ['ps', '-f', '-p', '$@']]],
  ])('preserves unknown values in %s', (command, expected) => {
    expect(simpleCommands(command)).toEqual(expected)
  })
})

describe('opt-in substitution splitting provenance', () => {
  it.each([
    ['ps -p $(pgrep node)', [['pgrep', 'node'], ['ps', '-p', '$@']]],
    ['ps -p $(pidof nginx)', [['pidof', 'nginx'], ['ps', '-p', '$@']]],
    ['ps -p "$(pgrep node)"', [['pgrep', 'node'], ['ps', '-p', '$()']]],
    ['ps -p "$PID"', [['ps', '-p', '$PID']]],
    ['ps -p $(pgrep -d, node)', [['pgrep', '-d,', 'node'], ['ps', '-p', '$()']]],
    ['pgrep node | xargs ps -p 1', [['pgrep', 'node'], ['ps', '-p', '1', '$@']]],
    ["sh -c 'ps -p $(pgrep node)'", [['sh', '-c', 'ps -p $(pgrep node)'],
      ['pgrep', 'node'], ['ps', '-p', '$@']]],
  ])('retains split-operand evidence in %s', (command, expected) => {
    expect(simpleCommands(command, 0, true)).toEqual(expected)
  })
})

describe('bounded single-argument PID sources', () => {
  it.each([
    ['ps -p $(pgrep -n -x node)', ['ps', '-p', '$()']],
    ['ps -p $(pgrep -o node)', ['ps', '-p', '$()']],
    ['ps --pid=$(pgrep -d , -x node)', ['ps', '--pid=$()']],
    ['ps -p $(pgrep --delimiter=, node)', ['ps', '-p', '$()']],
    ['ps -p $(pgrep -d, -u 1000 node)', ['ps', '-p', '$()']],
    ['ps -p $(printf "%s" "$$")', ['ps', '-p', '$()']],
    ['pgrep -x node | xargs -r -n 1 ps -p', ['ps', '-p', '$()']],
  ])('retains one argument without evaluating %s', (command, expected) => {
    expect(simpleCommands(command, 0, true)).toContainEqual(expected)
  })
})

describe('guard-only source provenance', () => {
  it.each([
    ['ps -p "$pid"', ['ps', '-p', '"$pid"'], []],
    ['ps -p $pid', ['ps', '-p', '$pid'], []],
    ['ps -p "$(cat app.pid)"', ['ps', '-p', '"$(cat app.pid)"'], []],
    ['PS_FORMAT=pid,args sudo ps -e', ['ps', '-e'], ['PS_FORMAT=pid,args']],
    ['env COLUMNS=200 ps -o pid', ['ps', '-o', 'pid'], ['COLUMNS=200']],
  ])('retains source words and prefixes for %s', (command, sources, assignments) => {
    const words = simpleCommands(command, 0, 'guard').at(-1)
    expect(words.sources).toEqual(sources)
    expect(words.assignments).toEqual(assignments)
  })
})

describe('source metadata preserves legacy argv outcomes', () => {
  it.each(['PS_FORMAT=args sudo ps -e', 'ps -p "$pid"', 'ps -p $(pgrep node)',
    "bash -c 'ps -o pid -p \"$pid\"'", "cat <<'EOF'\nps aux\nEOF", 'ps "'])(
    'compares return values and errors for %s', (command) => {
      const outcome = (mode: boolean | string) => {
        try { return { commands: simpleCommands(command, 0, mode) } }
        catch (error) { return { error: String(error) } }
      }
      expect(outcome('guard')).toEqual(outcome(true))
    })
})

describe('guard provenance through env split strings', () => {
  it.each(['env -S "PS_FORMAT=args ps -o pid= -p 1"',
    'env --split-string="PS_FORMAT=args ps -o pid= -p 1"'])(
    'preserves sources and assignments for %s', (command) => {
      const words = simpleCommands(command, 0, 'guard').at(-1)
      expect(words).toEqual(['ps', '-o', 'pid=', '-p', '1'])
      expect(words.sources).toEqual(['ps', '-o', 'pid=', '-p', '1'])
      expect(words.assignments).toEqual(['PS_FORMAT=args'])
    })
})

describe('help-only env wrapper execution boundary', () => {
  it.each([
    ['env --help ps', ['env', '--help', 'ps']],
    ['env -i --help ps', ['env', '-i', '--help', 'ps']],
    ['nice -n 5 env --help ps', ['env', '--help', 'ps']],
    ['env -S "--help ps"', ['env', '--help', 'ps']],
    ["env --help sh -c 'ps aux'", ['env', '--help', 'sh', '-c', 'ps aux']],
  ])('retains the help program that actually runs: %s', (command, expected) => {
    for (const mode of [false, true, 'guard']) {
      expect(simpleCommands(command, 0, mode)).toEqual([expected])
    }
  })
  it.each(['env -u --help ps', 'env -- ps'])
    ('still unwraps an executed program: %s', (command) => {
      expect(simpleCommands(command)).toEqual([['ps']])
    })
})
