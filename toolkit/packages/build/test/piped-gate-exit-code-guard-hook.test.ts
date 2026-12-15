import * as fs from 'node:fs'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { moduleSandbox } from './helpers/entry-module-sandbox.js'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const HOOK = join(REPO_ROOT, 'plugin/bin/wt-piped-gate-exit-code-guard-hook.mjs')
const PLUGIN_MANIFEST = join(REPO_ROOT, 'plugin/.claude-plugin/plugin.json')

function run(command: unknown, fields = {}) {
  const journalDir = mkdtempSync(join(tmpdir(), 'wt-piped-gate-journal-'))
  try {
    const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: 'session-test-123', tool_input: { command }, ...fields }
    let stdout = '', stderr = ''
    const process = { env: { CLAUDE_CONFIG_DIR: journalDir, WT_GUARD_JOURNAL_DIR: journalDir, WT_GUARD_JOURNAL_TEST_ORIGIN: '1' },
      cwd: () => journalDir, exitCode: 0, stdout: { write: (text: string) => { stdout += text } }, stderr: { write: (text: string) => { stderr += text } } }
    const adapter = { ...fs, readFileSync: (file: fs.PathOrFileDescriptor, encoding: BufferEncoding) => file === 0 ? JSON.stringify(input) : fs.readFileSync(file, encoding),
      writeSync: (fd: number, text: string) => { if (fd === 1) stdout += text; else stderr += text; return Buffer.byteLength(text) } }
    moduleSandbox(HOOK, { process, modules: { 'node:fs': adapter, 'node:os': { homedir: () => journalDir, tmpdir } } })
    const result = { stdout, stderr, status: process.exitCode }
    const entries = readdirSync(journalDir)
      .filter((file) => file.endsWith('.ndjson'))
      .flatMap((file) => readFileSync(join(journalDir, file), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)))
    return { result, entries }
  } finally {
    rmSync(journalDir, { recursive: true, force: true })
  }
}

it.each([
  { hook_event_name: 'PostToolUse' }, { tool_name: 'Read' },
  { tool_input: null }, { tool_input: {} }, { tool_input: { command: 7 } },
])('ignores the hazard outside the accepted input shape %j', (fields) => {
  expect(run('pnpm test | tail; echo $?', fields).result.stdout).toBe('')
})

it.each([';', '\n', '&&', '||'])('finds a hazard after the separator %j', (separator) => {
  const { result, entries } = run(`echo prefix${separator} pnpm test | tail${separator} echo $?`)
  expect(JSON.parse(result.stdout).hookSpecificOutput.hookEventName).toBe('PreToolUse')
  expect(entries).toHaveLength(1)
})

it.each([
  'echo text | tail; echo $?', 'pnpm test || echo $?', 'pnpm test |& tail; echo $?',
  'echo $?; pnpm test | tail', 'pnpm test | tail; echo ok; echo $?',
  'pnpm test "$(echo text | tail)"; echo $?', 'pnpm test "$(echo $(text | tail))"; echo $?',
])('keeps nonhazardous pipeline shapes silent: %s', (command) => {
  expect(run(command).result.stdout).toBe('')
})

it.each([
  'npm run test', 'pnpm build', 'yarn lint', 'bun typecheck', 'bunx check', 'npm tsc', 'npm install', 'npm audit',
  'tsc', 'pytest', 'jest', 'vitest', 'eslint', 'ruff', 'mypy', 'pyright',
  'cargo test', 'cargo build', 'cargo clippy', 'cargo check', 'go test', 'go build', 'go vet',
  'make test', 'make build', 'make check', 'make lint', 'gradle', 'gradlew', 'mvn',
  'git merge', 'git rebase', 'git push', 'git cherry-pick', 'git apply', 'git am', 'git revert', 'docker build', 'terraform plan', 'terraform apply',
])('recognizes the gate alternative %s', (gate) => {
  expect(run(`${gate} | tee log; echo $?`).entries).toHaveLength(1)
})

it('recognizes a status read within the same pipeline statement', () => {
  expect(run('pnpm test | echo $?').entries).toHaveLength(1)
})

describe('wt-piped-gate-exit-code-guard-hook', () => {
  it('WARN: a piped test gate followed by `$?` warns without blocking and is journaled', () => {
    const { result, entries } = run('pnpm test | tail -5; echo $?')
    expect(result.stdout).toContain('hookSpecificOutput')
    expect(result.stdout).toContain('> file; echo EXIT=$? >> file')
    expect(result.stdout).not.toContain('permissionDecision')
    expect(result.status).toBe(0)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      guard: 'wt-piped-gate-exit-code-guard-hook.mjs',
      decision: 'warned',
      class: 'piped-gate-exit-code',
      session: 'session-test-123',
      evidence: { status: 'dollar-question' },
    })
  })

  it('SILENT: safe file capture reads the gate exit code before any pipe can replace it', () => {
    const { result, entries } = run('pnpm test > f; echo EXIT=$? >> f')
    expect(result.stdout).toBe('')
    expect(result.status).toBe(0)
    expect(entries).toEqual([])
  })

  it('SILENT: a pipeline whose status is never read', () => {
    const { result, entries } = run('pnpm test | tail -5')
    expect(result.stdout).toBe('')
    expect(entries).toEqual([])
  })

  it('SILENT: pipefail and zsh pipestatus correctly preserve the gate status', () => {
    expect(run('set -o pipefail; pnpm test | tee test.log; echo $?').result.stdout).toBe('')
    expect(run('pnpm test | tail -5; echo ${pipestatus[1]}').result.stdout).toBe('')
  })

  it('is registered as a PreToolUse hook on Bash in the plugin manifest', () => {
    const manifest = JSON.parse(readFileSync(PLUGIN_MANIFEST, 'utf8'))
    const wired = (manifest.hooks?.PreToolUse ?? [])
      .filter((entry: { matcher?: string }) => entry.matcher === 'Bash')
      .flatMap((entry: { hooks?: { command?: string }[] }) => entry.hooks ?? [])
      .some((hook: { command?: string }) => hook.command?.includes('wt-piped-gate-exit-code-guard-hook.mjs'))
    expect(wired).toBe(true)
  })
})
