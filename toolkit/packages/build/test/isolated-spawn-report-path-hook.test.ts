import * as fs from 'node:fs'
import * as os from 'node:os'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'

// The local spawnSync executes the hook in-process; its journal and config use a private mkdtemp.
const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const HOOK = join(REPO_ROOT, 'plugin/bin/wt-isolated-spawn-report-path-hook.mjs')
const PLUGIN_MANIFEST = join(REPO_ROOT, 'plugin/.claude-plugin/plugin.json')

let journalDir: string
const process = { execPath: '/fixture/node', env: {} }

class HookDate extends Date {
  constructor(value: string | number = '2026-01-15T12:00:00.000Z') { super(value) }
  static override now() { return 1768478400000 }
}

function spawnSync(command: string, args: string[], options: { input: string; encoding: string; env: Record<string, string> }) {
  expect([command, args, options.encoding]).toEqual(['/fixture/node', [HOOK], 'utf8'])
  const output = { stdout: '', stderr: '', status: 0 }
  const env = { ...options.env, CLAUDE_CONFIG_DIR: join(journalDir, 'config'), WT_GUARD_JOURNAL_TEST_ORIGIN: '1' }
  const fakeProcess = {
    env, argv: [command, ...args], platform: 'linux', pid: 42, cwd: () => journalDir,
    get exitCode() { return output.status }, set exitCode(value: number) { output.status = value },
    stdout: { write: (text: string) => { output.stdout += text } },
    stderr: { write: (text: string) => { output.stderr += text } },
  }
  const adapter = {
    ...fs,
    readFileSync: (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => file === 0 ? options.input : Reflect.apply(fs.readFileSync, fs, [file, ...rest]),
    writeSync: (fd: number, text: string) => { output[fd === 1 ? 'stdout' : 'stderr'] += text; return Buffer.byteLength(text) },
  }
  moduleSandbox({ 'node:fs': adapter, 'node:os': { ...os, homedir: () => journalDir } }, { process: fakeProcess, Date: HookDate }).load(HOOK)
  return output
}

beforeEach(() => {
  journalDir = mkdtempSync(join(tmpdir(), 'wt-isolated-spawn-journal-'))
})

describe('isolated hook entry filters', () => {
  it.each(['Bash', 'Task', '', undefined])('ignores a matching command carried by tool %j', (tool) => {
    const result = spawnSync('/fixture/node', [HOOK], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { isolation: 'worktree', prompt: 'write /tmp/example/report.md' } }),
      encoding: 'utf8', env: { WT_GUARD_JOURNAL_DIR: journalDir },
    })
    expect(result.stdout).toBe('')
    expect(result.status).toBe(0)
  })
  it.each(['PostToolUse', '', undefined])('ignores the wrong event %j', (event) => {
    const result = spawnSync('/fixture/node', [HOOK], {
      input: JSON.stringify({ hook_event_name: event, tool_name: 'Agent', tool_input: { isolation: 'worktree', prompt: 'write /tmp/example/report.md' } }),
      encoding: 'utf8', env: { WT_GUARD_JOURNAL_DIR: journalDir },
    })
    expect(result.stdout).toBe('')
  })
})

describe('isolated write-target alternatives', () => {
  it.each(['write', 'writes', 'written', 'save', 'saved', 'report', 'report dir', 'REPORT_DIR', 'output'])('recognizes the %s prefix', (prefix) => {
    expect(run({ isolation: 'worktree', prompt: `${prefix} /tmp/example/report.md` }).warned).toBe(true)
  })
  it.each(['/home', '/Users', '/tmp', '/var', '/opt'])('recognizes the %s absolute root', (root) => {
    expect(run({ isolation: 'worktree', prompt: `write ${root}/example/report.md` }).warned).toBe(true)
  })
  it.each(['worktree', 'worktrees'])('allows a target inside a %s directory', (directory) => {
    expect(run({ isolation: 'worktree', prompt: `write /tmp/${directory}/report.md` }).stdout).toBe('')
  })
  it.each([undefined, '', ' ', 42])('is silent for missing or unusable isolation %j', (isolation) => {
    expect(run({ isolation, prompt: 'write /tmp/example/report.md' }).stdout).toBe('')
  })
  it('counts unique targets and preserves the journal metadata', () => {
    const result = run({ isolation: 'worktree', prompt: 'write /tmp/a.md\nwrite /tmp/a.md\noutput /var/b.md' })
    expect(result.stdout).toContain('2 absolute write path(s).')
    expect(result.entries[0]).toMatchObject({ evidence: { isolation: 'worktree', targets: '2' } })
  })
})

afterEach(() => {
  rmSync(journalDir, { recursive: true, force: true })
})

function run(toolInput: Record<string, unknown>) {
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      tool_input: toolInput,
    }),
    encoding: 'utf8',
    env: { ...process.env, WT_GUARD_JOURNAL_DIR: journalDir },
  })
  return {
    warned: res.stdout.includes('systemMessage'),
    stdout: res.stdout,
    status: res.status,
    entries: readdirSync(journalDir)
      .filter((file) => file.endsWith('.ndjson'))
      .flatMap((file) =>
        readFileSync(join(journalDir, file), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>),
      ),
  }
}

describe('wt-isolated-spawn-report-path-hook', () => {
  it('WARN: isolated spawn briefed to write to an absolute out-of-tree path', () => {
    const r = run({
      name: 'port-guards',
      isolation: 'worktree',
      prompt: 'Write your report to /home/dev/projects/wt-suite/.claude/reports/x.md when done.',
    })
    expect(r.warned).toBe(true)
    expect(r.stdout).toContain('1 absolute write path(s).')
    expect(r.stdout).not.toContain('/home/dev/projects/wt-suite/.claude/reports/x.md')
    expect(r.status).toBe(0)
  })

  it('SECURITY LOCK: the journal record never contains the absolute path extracted from the prompt', () => {
    const secret = 'SECRET-7f3a'
    const r = run({
      name: 'port-guards',
      isolation: 'worktree',
      prompt: `Write your report to /home/x/${secret}/report.md when done.`,
    })
    expect(r.warned).toBe(true)
    expect(r.entries).toHaveLength(1)
    expect(r.entries[0]).toMatchObject({
      guard: 'wt-isolated-spawn-report-path-hook.mjs',
      decision: 'warned',
      class: 'isolated-spawn-out-of-tree-write',
    })
    expect(JSON.stringify(r.entries[0])).not.toContain(secret)
  })

  it('SILENT: isolated spawn whose write target is already inside a worktrees dir', () => {
    const r = run({
      name: 'port-guards',
      isolation: 'worktree',
      prompt: 'Write your report to /home/dev/projects/wt-suite/worktrees/port-guards/report.md.',
    })
    expect(r.warned).toBe(false)
    expect(r.stdout).toBe('')
  })

  it('SILENT: no isolation at all', () => {
    const r = run({
      name: 'anon',
      prompt: 'Write your report to /home/dev/projects/report.md.',
    })
    expect(r.warned).toBe(false)
    expect(r.stdout).toBe('')
  })

  it('SILENT: isolated spawn with no absolute write target named', () => {
    const r = run({
      name: 'port-guards',
      isolation: 'worktree',
      prompt: 'Just fix the bug and say what you did.',
    })
    expect(r.warned).toBe(false)
    expect(r.stdout).toBe('')
  })

  it('SILENT: not the Agent tool', () => {
    const res = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'echo hi' },
      }),
      encoding: 'utf8',
      env: { ...process.env, WT_GUARD_JOURNAL_DIR: journalDir },
    })
    expect(res.stdout).toBe('')
  })

  it('is registered as a PreToolUse hook on Agent in the plugin manifest', () => {
    const manifest = JSON.parse(readFileSync(PLUGIN_MANIFEST, 'utf8'))
    const entries = manifest.hooks?.PreToolUse ?? []
    const wired = entries
      .filter((e: { matcher?: string }) => e.matcher === 'Agent')
      .flatMap((e: { hooks?: { command?: string }[] }) => e.hooks ?? [])
      .some((h: { command?: string }) =>
        h.command?.includes('wt-isolated-spawn-report-path-hook.mjs'),
      )
    expect(wired).toBe(true)
  })
})
