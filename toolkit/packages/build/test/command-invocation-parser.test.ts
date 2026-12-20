import { describe, expect, it } from 'vitest'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { simpleCommands } from '../../../../plugin/bin/lib/command-invocation.mjs'

describe('simpleCommands shell tokenizer', () => {
  it.each([
    ['ls; ps -ef && pgrep -fa x || echo done | head\ntrue',
      [['ls'], ['ps', '-ef'], ['pgrep', '-fa', 'x'], ['echo', 'done'], ['head'], ['true']]],
    ['grep -n "pgrep -fa" file.md', [['grep', '-n', 'pgrep -fa', 'file.md']]],
    ["cat > f <<'EOF'\npgrep -fa x\nEOF\nps -ef", [['cat'], ['ps', '-ef']]],
    ['echo "$(pgrep -fa x)"', [['pgrep', '-fa', 'x'], ['echo', '']]],
    ['echo `ps -ef`', [['ps', '-ef'], ['echo', '']]],
    ["echo '$(pgrep -fa x)'", [['echo', '$(pgrep -fa x)']]],
    ['echo $(printf "%s" "$(ps aux)")', [['ps', 'aux'], ['printf', '%s', ''], ['echo', '']]],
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
