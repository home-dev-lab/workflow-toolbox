import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hookSandbox } from './helpers/hook-sandbox.js'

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

function run(command: string) {
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command },
    }),
    encoding: 'utf8',
    env: { ...process.env, WT_GUARD_MODE: undefined, WT_GUARD_JOURNAL_DIR: journalDir },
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

  it('SILENT: bare ps with no full-listing flag', () => {
    const r = run('ps')
    expect(r.warned).toBe(false)
  })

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
  'true && pgrep -fl x', 'false || ps e', 'true\nps aux', 'echo `pgrep -fa x`',
  'echo "$(pgrep -fa x)"', "sh -c 'ps aux'", "zsh -c 'ps -ef'",
  'X=value env -i sudo -u root timeout 5 command pgrep -f -l x',
  'env X=value nice -n 19 ps aux', '/usr/bin/pgrep -af x',
  'ps -o args= -p 123; ps -o args=', 'ps -e -f',
]

const SILENT_COMMANDS = [
  'pgrep -f node', 'pgrep -c -f node', 'ps -o args= -p 123 | cut -c1-120', 'ps -e',
  'grep -n "pgrep -fa" file.md', 'git commit -m "explain pgrep -fa"',
  "cat > f <<'EOF'\npgrep -fa\nEOF", "echo 'ps -ef'", 'printf \'%s\\n\' "pgrep -fa"',
  'echo pgrep -fa', 'echo ps -ef', "echo '$(pgrep -fa x)'", 'echo \\`ps -ef\\`',
  'pgrep -- -fa', 'ps -p 123; ps -e', 'ps -o pid=', 'echo "pgrep -fa; ps aux"',
  '# pgrep -fa x\necho safe', 'env printf "%s" "pgrep -fa"',
  'echo "a \\"; printf "%s" "pgrep -fa"',
]

function sandboxRun(command: string, mode?: string, agent_id?: string, modules = {}) {
  const sandbox = hookSandbox()
  const result = sandbox.run('wt-pgrep-env-dump-guard-hook.mjs', {
    hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command },
    session_id: 'test-session', agent_id,
  }, { WT_GUARD_MODE: mode }, [], modules)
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
    expect(sandboxRun(command).stdout).toBe('')
  })
})

function assertRefusal(command: string, agent?: string) {
  const result = sandboxRun(command, 'enforce', agent)
  expect(result.status).toBe(0)
  const output = JSON.parse(result.stdout).hookSpecificOutput
  expect(output.permissionDecision).toBe('deny')
  for (const safe of ['pgrep -f <pattern>', 'pgrep -c -f <pattern>', 'ps -o args= -p <pid> | cut -c1-120']) {
    expect(output.permissionDecisionReason).toContain(safe)
  }
}

describe('explicit enforcement for main sessions and subagents', () => {
  it.each(FIRING_COMMANDS)('refuses %s for both callers', (command) => {
    assertRefusal(command)
    assertRefusal(command, 'worker')
  })
  it.each(SILENT_COMMANDS)('keeps %s silent for both callers', (command) => {
    expect(sandboxRun(command, 'enforce').stdout).toBe('')
    expect(sandboxRun(command, 'enforce', 'worker').stdout).toBe('')
  })
  it('fails open when the matcher throws, even in enforce mode', () => {
    const result = sandboxRun('pgrep -fa node', 'enforce', 'worker', {
      './lib/command-invocation.mjs': { simpleCommands: () => { throw new Error('matcher failure') } },
    })
    expect(result.stdout).toBe('')
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('FAILED OPEN - matcher failure')
  })
})

describe('precision journal decisions', () => {
  it.each([
    ['pgrep -fa x', undefined, 'warned', 'fired'],
    ['echo "pgrep -fa"', undefined, 'silent', 'silent-on-mention'],
    ["cat <<'EOF'\npgrep -fa x\nEOF", 'enforce', 'silent', 'silent-on-mention'],
    ['pgrep -fa x', 'enforce', 'blocked', 'refused'],
    ['pgrep -fa x', 'observe', 'silent', 'fired'],
    ['echo safe', undefined, 'silent', 'no-match'],
  ])('journals exactly one decision for %s in %s', (command, mode, decision, outcome) => {
    const result = sandboxRun(command!, mode)
    expect(result.entries).toEqual([expect.objectContaining({ decision, evidence: { outcome } })])
    expect(JSON.stringify(result.entries)).not.toContain(command)
    if (mode === 'observe') expect(result.stdout).toBe('')
  })
})
