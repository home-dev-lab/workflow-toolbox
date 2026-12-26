import * as fs from 'node:fs'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
// @ts-expect-error isolated JavaScript entry loader
import { runPlugin } from '../../../test-support/in-process-plugin.mjs'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const PLUGIN_MANIFEST = join(REPO_ROOT, 'plugin/.claude-plugin/plugin.json')

function run(command: string, overrides: Record<string, unknown> = {}) {
  const input = {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command },
      ...overrides,
    }
  const res = runEntry(input)
  return {
    warned: res.stdout.includes('additionalContext'),
    stdout: res.stdout,
    stderr: res.stderr,
    status: res.status,
  }
}

function runEntry(input: unknown) {
  const root = mkdtempSync(join(tmpdir(), 'var-colon-'))
  try {
    return runPlugin(new URL('../../../../plugin/bin/wt-var-colon-modifier-guard-hook.mjs', import.meta.url), {
      realFilesystem: true, fs, cwd: root, input: JSON.stringify(input),
      env: { HOME: root, CLAUDE_CONFIG_DIR: root, CLAUDE_PLUGIN_DATA: '', XDG_STATE_HOME: root,
        WT_GUARD_JOURNAL_DIR: join(root, 'journal'), WT_GUARD_JOURNAL_NOW: '2026-01-15T12:00:00.000Z' },
    })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

describe('var-colon entry routing', () => {
  it.each([{ hook_event_name: 'PostToolUse' }, { tool_name: 'Read' }, { tool_input: {} }, { tool_input: { command: 42 } }])('ignores a nonmatching route %j', (overrides) => {
    expect(run('git show "$s:src/file.ts"', overrides).stdout).toBe('')
  })
  it.each('aAcehlPqQrstu'.split(''))('warns for modifier %s after a separator', (letter) => {
    expect(run(`true; git show "$rev:${letter}path"`).warned).toBe(true)
  })
})

describe('wt-var-colon-modifier-guard-hook', () => {
  it('RED: warns on a real modifier hazard', () => {
    const r = run('git show "$s:src/db-base.ts"')
    expect(r.warned).toBe(true)
    expect(r.stdout).toContain('$s:s')
    expect(r.stdout).toContain('bad substitution')
    expect(r.status).toBe(0)
  })

  it('GREEN: stays silent on a quoted-delimiter heredoc body containing the shape', () => {
    const r = run(
      [
        "git commit -F - <<'MSG'",
        'fix: watch out for "$s:src/file.ts" — a bare var-colon hazard',
        'MSG',
      ].join('\n'),
    )
    expect(r.warned).toBe(false)
    expect(r.stdout).toBe('')
  })

  it('GREEN: stays silent on a single-quoted span containing the shape', () => {
    const r = run('echo \'the hazard looks like "$s:src/file.ts"\'')
    expect(r.warned).toBe(false)
    expect(r.stdout).toBe('')
  })

  it('RED: warns on an UNQUOTED heredoc body containing the shape', () => {
    const r = run(
      [
        'cat <<MSG',
        'revision "$s:src/db-base.ts" would be expanded here',
        'MSG',
      ].join('\n'),
    )
    expect(r.warned).toBe(true)
  })

  it('GREEN: stays silent on a letter outside the 13-letter modifier set', () => {
    const r = run('echo "$s:z is not a documented zsh modifier"')
    expect(r.warned).toBe(false)
    expect(r.stdout).toBe('')
  })

  it('GREEN: stays silent on the documented safe braced form', () => {
    const r = run('git show "${s}:src/db-base.ts"')
    expect(r.warned).toBe(false)
    expect(r.stdout).toBe('')
  })

  it('GREEN: stays silent on a single-quoted string', () => {
    const r = run("git show '$s:src/db-base.ts'")
    expect(r.warned).toBe(false)
    expect(r.stdout).toBe('')
  })

  it('stays out of the way for an ordinary command with no var-colon shape', () => {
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
      .some((h: { command?: string }) => h.command?.includes('wt-var-colon-modifier-guard-hook.mjs'))
    expect(wired).toBe(true)
  })
})
