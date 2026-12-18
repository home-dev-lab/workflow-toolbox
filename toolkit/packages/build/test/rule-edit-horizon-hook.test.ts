// Execute the complete hook entry with explicit stdin, environment and home doubles.

import fs from 'node:fs'
import { inProcessCli } from './helpers/in-process-cli.mjs'
import path from 'node:path'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const HOOK = join(REPO_ROOT, 'plugin/bin/wt-rule-edit-horizon-hook.mjs')

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture(tag: string) {
  const root = mkdtempSync(join(tmpdir(), `wt-rule-horizon-${tag}-`))
  roots.push(root)
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  return { root, home, env: { HOME: home } }
}

function runHook(
  payload: unknown,
  env: NodeJS.ProcessEnv = {},
): { status: number | null; stdout: string; context: string } {
  const res = inProcessCli(pathToFileURL(HOOK), {
    env, modules: {
      'node:fs': { ...fs, readFileSync: (file: unknown, encoding: BufferEncoding) => {
        expect([file, encoding]).toEqual([0, 'utf8'])
        return typeof payload === 'string' ? payload : JSON.stringify(payload)
      } },
      'node:os': { homedir: () => env.HOME ?? '/fixture/home' }, 'node:path': path,
    },
  })
  const stdout = (res.stdout ?? '').trim()
  let context = ''
  try {
    const parsed = stdout ? (JSON.parse(stdout) as Record<string, unknown>) : null
    const output = parsed?.['hookSpecificOutput'] as Record<string, unknown> | undefined
    context = (output?.['additionalContext'] as string | undefined) ?? ''
  } catch {
    context = ''
  }
  if (stdout) expect(JSON.parse(stdout).hookSpecificOutput.hookEventName).toBe('PostToolUse')
  return { status: res.status, stdout, context }
}

describe('wt-rule-edit-horizon-hook — ambient rule edit horizon', () => {
  it('signals an Edit of a project ambient rule resolved from cwd', () => {
    const f = fixture('edit')
    const r = runHook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: '.claude/rules/some-rule.md' },
      cwd: f.root,
    }, f.env)

    expect(r.stdout, 'must not be silent').not.toBe('')
    expect(r.context.toLowerCase()).toContain('only from a new session')
    // The writing conventions ride on this same message and are locked here on purpose:
    // without an assertion a later edit drops them silently, and the whole reason they live
    // in a hook rather than a note is that nobody re-reads a note.
    expect(r.context.toLowerCase()).toContain('telegraphic')
    expect(r.context.toLowerCase()).toContain('stops acting')
    expect(r.context.toLowerCase()).toContain('go to a note')
    expect(r.context).toContain('some-rule.md')
  })

  it('signals a Write of a project ambient rule', () => {
    const f = fixture('write')
    const file = join(f.root, '.claude', 'rules', 'new-rule.md')
    const r = runHook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Write',
      tool_input: { file_path: file },
      cwd: f.root,
    }, f.env)

    expect(r.stdout, 'must not be silent').not.toBe('')
    expect(r.context.toLowerCase()).toContain('only from a new session')
    // The writing conventions ride on this same message and are locked here on purpose:
    // without an assertion a later edit drops them silently, and the whole reason they live
    // in a hook rather than a note is that nobody re-reads a note.
    expect(r.context.toLowerCase()).toContain('telegraphic')
    expect(r.context.toLowerCase()).toContain('stops acting')
    expect(r.context.toLowerCase()).toContain('go to a note')
    expect(r.context).toContain('new-rule.md')
  })

  it('signals a MultiEdit whose path is on the top-level input', () => {
    const f = fixture('multiedit-top-level')
    const r = runHook({
      hook_event_name: 'PostToolUse',
      tool_name: 'MultiEdit',
      tool_input: { file_path: '.claude/rules/top-level.md', edits: [] },
      cwd: f.root,
    }, f.env)

    expect(r.stdout, 'must not be silent').not.toBe('')
    expect(r.context).toContain('top-level.md')
  })

  it('signals a MultiEdit whose path is on its first edit', () => {
    const f = fixture('multiedit-first-edit')
    const r = runHook({
      hook_event_name: 'PostToolUse',
      tool_name: 'MultiEdit',
      tool_input: { edits: [{ file_path: '.claude/rules/first-edit.md' }] },
      cwd: f.root,
    }, f.env)

    expect(r.stdout, 'must not be silent').not.toBe('')
    expect(r.context).toContain('first-edit.md')
  })

  it('signals a PLUGIN SOURCE rule with a DIFFERENT horizon — it is loaded by nobody', () => {
    const f = fixture('plugin-src')
    const file = join(f.root, 'plugin', 'rules', 'wt-some-rule.md')
    const r = runHook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: file },
      cwd: f.root,
    }, f.env)

    expect(r.stdout, 'a shipped rule source must not be silent — it reaches every adopter').not.toBe('')
    // ⚠ The two horizons are DIFFERENT CLAIMS, and asserting the difference is the point of this
    // test. An adopted copy is loaded by sessions, so its edit has a reload horizon. A plugin
    // source is loaded by nobody until adopt copies it, so telling its author "verifiable from a
    // new session" would be false about the file in their hands.
    expect(r.context).toBe(
      `${file} is a SHIPPED rule source: no session loads it — it is inert until adopt writes a ` +
      `copy, so nothing here is verifiable by editing alone, and what goes wrong goes wrong for ` +
      `every adopter. English only, and machine-specific paths, accounts or tokens belong in a ` +
      `private rule instead. Writing conventions for a rule file: telegraphic register — strip GRAMMAR, ` +
      `never CONTENT. A clause you can only shorten by losing a nuance stays long: compressed into a ` +
      `one-liner it survives in the file and STOPS ACTING (measured 3/3 to 1/3). And a rule is a ` +
      `DIRECTIVE — dates, incident stories and field cases go to a note, not here.`,
    )
  })

  it('signals Edit and Write of a shipped agent definition with its own adoption horizon', () => {
    const f = fixture('agent')
    const file = join(f.root, 'plugin', 'agent-templates', 'pilot.md')
    for (const tool_name of ['Edit', 'Write']) {
      const r = runHook({
        hook_event_name: 'PostToolUse',
        tool_name,
        tool_input: { file_path: file },
        cwd: f.root,
      }, f.env)
      expect(r.stdout, 'a shipped agent definition must not be silent').not.toBe('')
      expect(r.context).toBe(
        `${file} is a SHIPPED agent definition: it is adopted under its bare name by ` +
        '`adopt --set agents`, so a locally edited adopted copy under a project\'s `.claude/agents/` ' +
        `leaves plugin updates permanently. Fix the template here and re-adopt. The watchdog pairing ` +
        '(`observer:`) only works on an adopted, unregistered copy. Writing conventions for an agent ' +
        `definition: English only, telegraphic register, directive, no machine path.`,
      )
      expect(r.context).not.toContain('Writing conventions for a rule file')
    }
  })

  it('stays silent for a plugin skill', () => {
    const f = fixture('plugin-skill')
    const r = runHook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: join(f.root, 'plugin', 'skills', 'x', 'SKILL.md') },
      cwd: f.root,
    }, f.env)
    expect(r.stdout).toBe('')
  })

  it('stays silent outside a .claude configuration directory', () => {
    const f = fixture('source')
    const r = runHook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: join(f.root, 'src', 'index.ts') },
      cwd: f.root,
    }, f.env)
    expect(r.stdout).toBe('')
  })

  it('stays silent for non-Markdown files in a rules directory', () => {
    const f = fixture('extension')
    // Ambient rules are Markdown; other files under rules do not participate in this horizon.
    const r = runHook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: join(f.root, '.claude', 'rules', 'notes.txt') },
      cwd: f.root,
    }, f.env)
    expect(r.stdout).toBe('')
  })

  it('fails safe on malformed stdin', () => {
    const r = runHook('{not valid JSON')
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('')
  })

  it('detects a rule under an isolated custom .claude-work config directory', () => {
    const f = fixture('custom-config')
    const r = runHook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: '~/.claude-work/rules/foo.md' },
      cwd: f.root,
    }, f.env)

    expect(r.stdout, 'must not be silent').not.toBe('')
    expect(r.context).toContain('foo.md')
  })

  it('resolves a backslash tilde path regardless of the host path.sep', () => {
    const f = fixture('win-tilde')
    const r = runHook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Edit',
      // '~\\...' must expand even on a POSIX host running this test — the payload's
      // slash style reflects how the tool call was made, not the host platform.
      tool_input: { file_path: '~\\.claude-work\\rules\\win.md' },
      cwd: f.root,
    }, f.env)
    expect(r.stdout, 'must not be silent').not.toBe('')
    expect(r.context).toContain('win.md')
  })

  it('honors an arbitrarily-named CLAUDE_CONFIG_DIR (no .claude-prefixed ancestor)', () => {
    const f = fixture('custom-env-dir')
    const configDir = join(f.root, 'srv', 'claude-config')
    mkdirSync(join(configDir, 'rules'), { recursive: true })
    const r = runHook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: join(configDir, 'rules', 'policy.md') },
      cwd: f.root,
    }, { ...f.env, CLAUDE_CONFIG_DIR: configDir })

    expect(r.stdout, 'must not be silent — CLAUDE_CONFIG_DIR names this as the rules root').not.toBe('')
    expect(r.context).toContain('policy.md')
  })

  it('stays silent for a "rules" directory nested under .claude but not as its direct child', () => {
    const f = fixture('nested-rules')
    const r = runHook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Edit',
      // .claude/agents/rules/x.md — "rules" here is NOT the ambient rules dir.
      tool_input: { file_path: join(f.root, '.claude', 'agents', 'rules', 'x.md') },
      cwd: f.root,
    }, f.env)
    expect(r.stdout).toBe('')
  })

  it('stays silent for a "rules-backup" sibling that also contains a nested rules dir', () => {
    const f = fixture('rules-backup-sibling')
    const r = runHook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: join(f.root, '.claude', 'rules-backup', 'rules', 'x.md') },
      cwd: f.root,
    }, f.env)
    expect(r.stdout).toBe('')
  })
})
