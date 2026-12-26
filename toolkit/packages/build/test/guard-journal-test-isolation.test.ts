// Execute the actual worker setup against a private environment and filesystem root.
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'
// @ts-expect-error isolated runtime host
import { runPlugin } from '../../../test-support/in-process-plugin.mjs'

const fixtureRoot = fs.mkdtempSync(join(tmpdir(), 'journal-isolation-'))
let root = fixtureRoot
afterAll(() => { fs.rmSync(fixtureRoot, { recursive: true, force: true }) })
let env: NodeJS.ProcessEnv
let cleanup: Array<() => void>
beforeEach(() => {
  root = fs.mkdtempSync(join(fixtureRoot, 'case-'))
  env = { HOME: root, CLAUDE_CONFIG_DIR: join(root, '.claude') }
  cleanup = []
  const runtime = moduleSandbox({ 'node:fs': fs, vitest: { afterAll: (fn: () => void) => cleanup.push(fn) } },
    { process: { env } })
  runtime.load(new URL('../../../test-support/guard-journal-isolation.setup.ts', import.meta.url))
})
afterEach(() => {
  for (const fn of cleanup) fn()
  fs.rmSync(root, { recursive: true, force: true })
})

function entries(dir: string): Array<Record<string, unknown>> {
  const directory = resolve(fixtureRoot, dir)
  if (!fs.existsSync(directory)) return []
  return fs.readdirSync(directory).filter(name => name.endsWith('.ndjson'))
    .flatMap(name => fs.readFileSync(join(directory, name), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)))
}

function warn(extraEnv: NodeJS.ProcessEnv = {}) {
  return runPlugin(new URL('../../../../plugin/bin/wt-find-newermt-format-guard-hook.mjs', import.meta.url), {
    realFilesystem: true, fs, env: { ...env, ...extraEnv }, cwd: root,
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash',
      tool_input: { command: 'find . -newermt "5 minutes ago"' } }),
  })
}

describe('guard-journal test-suite isolation', () => {
  it('sets both worker defaults and removes its directory at worker cleanup', () => {
    expect(env.WT_GUARD_JOURNAL_DIR).toBeTruthy()
    expect(env.WT_GUARD_JOURNAL_TEST_ORIGIN).toBe('1')
    expect(env.WT_GUARD_JOURNAL_DIR).not.toBe(join(root, '.local/state/wt-guard-journal'))
    expect(fs.existsSync(resolve(fixtureRoot, env.WT_GUARD_JOURNAL_DIR!))).toBe(true)
    cleanup[0]!()
    expect(fs.existsSync(resolve(fixtureRoot, env.WT_GUARD_JOURNAL_DIR!))).toBe(false)
  })
  it('inherits the redirect without a call-site override and leaves the fallback untouched', () => {
    const fallback = join(root, '.local/state/wt-guard-journal')
    const before = entries(fallback).length
    const result = warn()
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('hookSpecificOutput')
    expect(entries(env.WT_GUARD_JOURNAL_DIR!).some(entry =>
      entry.guard === 'wt-find-newermt-format-guard-hook.mjs' && entry.origin === 'test')).toBe(true)
    expect(entries(fallback).length).toBe(before)
  })
  it('an explicit override wins without adding an event to the worker redirect', () => {
    const own = fs.mkdtempSync(join(root, 'override-'))
    const before = entries(env.WT_GUARD_JOURNAL_DIR!).length
    expect(warn({ WT_GUARD_JOURNAL_DIR: own }).status).toBe(0)
    expect(entries(own)).toHaveLength(1)
    expect(entries(env.WT_GUARD_JOURNAL_DIR!)).toHaveLength(before)
  })
})
