import * as fs from 'node:fs'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { moduleSandbox } from './helpers/entry-module-sandbox.js'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const HOOK = join(REPO_ROOT, 'plugin/bin/wt-pipestatus-bash-only-guard-hook.mjs')
const PLUGIN_MANIFEST = join(REPO_ROOT, 'plugin/.claude-plugin/plugin.json')

function run(command: unknown, fields = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wt-pipestatus-'))
  let stdout = '', stderr = ''
  const process = { env: { CLAUDE_CONFIG_DIR: root, WT_GUARD_JOURNAL_DIR: root, WT_GUARD_JOURNAL_TEST_ORIGIN: '1' }, exitCode: 0,
    cwd: () => root, stdout: { write: (text: string) => { stdout += text } }, stderr: { write: (text: string) => { stderr += text } } }
  const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, ...fields }
  const adapter = { ...fs, readFileSync: (file: fs.PathOrFileDescriptor, encoding: BufferEncoding) => file === 0 ? JSON.stringify(input) : fs.readFileSync(insideRoot(root, file), encoding),
    writeSync: (fd: number, text: string) => { if (fd === 1) stdout += text; else stderr += text; return Buffer.byteLength(text) } }
  try {
    moduleSandbox(HOOK, { process, modules: { 'node:fs': adapter, 'node:os': { homedir: () => root, tmpdir } } })
    return result(stdout, stderr, process.exitCode)
  } finally { rmSync(root, { recursive: true, force: true }) }
}

// The hook only reads its stdin descriptor; any named read stays inside the private root and a
// read elsewhere fails the way Linux refuses one (EACCES), never by reaching the machine's files.
function insideRoot(root: string, file: fs.PathOrFileDescriptor) {
  const inside = relative(root, String(file))
  if (inside.startsWith('..') || isAbsolute(inside)) throw Object.assign(new Error(`EACCES: permission denied, open '${String(file)}'`), { code: 'EACCES' })
  return join(root, inside)
}

function result(stdout: string, stderr: string, status: number) {
  return {
    // This guard ships WARN-ONLY — it never emits a "deny" decision.
    warned: stdout.includes('hookSpecificOutput'),
    denied: stdout.includes('"deny"'),
    stdout,
    stderr,
    status,
  }
}

it.each([
  { hook_event_name: 'PostToolUse' }, { hook_event_name: 'UserPromptSubmit' }, { tool_name: 'Read' }, { tool_name: 'Write' }, { tool_name: 'bash' }, { tool_name: 'Bash ' },
  { tool_input: null }, { tool_input: {} }, { tool_input: { command: 7 } },
])('ignores a matching token outside the accepted input shape %j', (fields) => {
  expect(run('echo PIPESTATUS', fields).stdout).toBe('')
})

it.each(['', 'XPIPESTATUS', 'PIPESTATUSX', '_PIPESTATUS', 'PIPESTATUS_', 'pipestatus', 'éPIPESTATUSé'])('keeps token boundaries and case for %j', (command) => {
  expect(run(command).warned).toBe(command === 'éPIPESTATUSé')
})

it('emits the complete warning envelope and event name', () => {
  expect(JSON.parse(run('PIPESTATUS').stdout)).toEqual({ hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    additionalContext: '⚠ [workflow-toolbox pipestatus guard] `PIPESTATUS` is BASH-ONLY — under zsh it does ' +
      'not exist and expands EMPTY with no error (verified live: `true | false; echo ' +
      '"${PIPESTATUS[0]}"` prints nothing, not `1`, while `$?` correctly reports `1`). If your ' +
      'Bash tool runs under zsh, use `$pipestatus[1]` (lowercase, zsh) for a pipeline stage\'s ' +
      'exit code, or better: redirect the gate to a file, then `echo $?`, then read the file — ' +
      'shell-independent and never piped.',
  } })
})

describe('wt-pipestatus-bash-only-guard-hook', () => {
  it('WARN: a bare PIPESTATUS reference in a pipeline gate is flagged', () => {
    const r = run('cmd | tee log; echo "${PIPESTATUS[0]}"')
    expect(r.warned).toBe(true)
    expect(r.denied).toBe(false)
    expect(r.stdout).toContain('PIPESTATUS')
    expect(r.status).toBe(0)
  })

  it('WARN: PIPESTATUS inside a conditional test is flagged', () => {
    const r = run('if [ "${PIPESTATUS[0]}" = 0 ]; then echo ok; fi')
    expect(r.warned).toBe(true)
    expect(r.denied).toBe(false)
    expect(r.status).toBe(0)
  })

  it('SILENT: the zsh-correct lowercase $pipestatus form', () => {
    const r = run('cmd | tee log; echo "${pipestatus[1]}"')
    expect(r.warned).toBe(false)
    expect(r.stdout).toBe('')
  })

  it('WARN (known false-positive family, documented and accepted): a heredoc body merely documenting the trap still fires, because this guard reasons about the raw string and cannot tell prose from a real reference', () => {
    const r = run(
      [
        "cat <<'EOF'",
        'Never read PIPESTATUS in zsh — it expands empty.',
        'EOF',
      ].join('\n'),
    )
    expect(r.warned).toBe(true)
    expect(r.denied).toBe(false)
  })

  it('stays out of the way for an ordinary command with no PIPESTATUS', () => {
    const r = run('git status')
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
        h.command?.includes('wt-pipestatus-bash-only-guard-hook.mjs'),
      )
    expect(wired).toBe(true)
  })
})
