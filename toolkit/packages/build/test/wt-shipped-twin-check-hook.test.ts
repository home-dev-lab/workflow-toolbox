import * as fs from 'node:fs'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
vi.mock('node:os', async (original) => ({ ...await original<typeof import('node:os')>(), tmpdir: (await import('../../../test-support/host-volume.mjs')).hostTmpdir, homedir: () => '/fixture/home' }))
vi.mock('node:fs', async (original) => {
  const { lotSevenFiles } = await import('./helpers/lot-seven-files.js')
  return lotSevenFiles(await original<typeof import('node:fs')>())
})
// @ts-expect-error The existing in-process loader supplies isolated process and clock doubles.
import { pluginContext } from '../../../test-support/in-process-plugin.mjs'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const HOOK = join(REPO_ROOT, 'plugin/bin/wt-shipped-twin-check-hook.mjs')

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture(tag: string) {
  const root = mkdtempSync(join(tmpdir(), `wt-shipped-twin-${tag}-`))
  roots.push(root)
  const projectDir = join(root, 'project')
  const stateDir = join(root, 'state')
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(join(root, 'tmp'))
  return {
    root,
    projectDir,
    stateDir,
    env: {
      HOME: join(root, 'home'),
      TMPDIR: join(root, 'tmp'),
      CLAUDE_CONFIG_DIR: join(root, 'config'),
      WT_SHIPPED_TWIN_GUARD_DIR: stateDir,
    },
  }
}

function runHook(payload: unknown, env: NodeJS.ProcessEnv) {
  const host = pluginContext({ realFilesystem: true, fs, entry: HOOK, input: JSON.stringify(payload), env, cwd: join(env.TMPDIR!, '..', 'project') })
  const write = host.fs.writeSync
  Object.assign(host.fs, fs, {
    readFileSync: (file: fs.PathOrFileDescriptor, ...args: unknown[]) => file === 0
      ? JSON.stringify(payload) : Reflect.apply(fs.readFileSync, fs, [file, ...args]),
    writeSync: write,
  })
  host.load(pathToFileURL(HOOK).href)
  const res = { ...host.output, status: host.process.exitCode }
  const stdout = (res.stdout ?? '').trim()
  let context = ''
  try {
    const parsed = stdout ? JSON.parse(stdout) as Record<string, unknown> : null
    const hookSpecificOutput = parsed?.['hookSpecificOutput'] as Record<string, unknown> | undefined
    context = (hookSpecificOutput?.['additionalContext'] as string | undefined) ?? ''
  } catch {
    context = ''
  }
  return { status: res.status, stdout, context }
}

function touch(project: string, file = '.claude/scripts/example.mjs', patch: Record<string, unknown> = {}) {
  return { hook_event_name: 'PostToolUse', tool_name: 'Write', session_id: 'precision', cwd: project,
    tool_input: { file_path: join(project, file) }, ...patch }
}

describe('shipped-twin input filters through the real entry', () => {
  it.each([
    { agent_id: 'worker' }, { hook_event_name: 'PreToolUse' }, { tool_name: 'Read' },
    { tool_name: 'WriteSuffix' }, { tool_input: {} }, { tool_input: { file_path: 42 } },
  ])('does not advise for %j', (patch) => {
    const f = fixture('input')
    expect(runHook(touch(f.projectDir, undefined, patch), f.env)).toEqual({ status: 0, stdout: '', context: '' })
  })

  it.each(['Write', 'Edit', '', undefined])('accepts the tool spelling %j', (tool_name) => {
    const f = fixture('tool')
    expect(runHook(touch(f.projectDir, undefined, { tool_name }), f.env).context).toContain('SHIPPED-TWIN CHECK')
  })

  it.each(['.claude/hooks/a.sh', '.claude/rules/a.md', '.CLAUDE/SCRIPTS/a.TS'])('advises for %s', (file) => {
    const f = fixture('scope')
    expect(runHook(touch(f.projectDir, file), f.env).context).toContain('SHIPPED-TWIN CHECK')
  })
})

describe('shipped-twin scope boundaries', () => {
  it.each(['.claude/scripts/a.txt', 'prefix.claude/scripts/a.mjs', '.claude/scripts-suffix/a.mjs',
    'node_modules/.claude/scripts/a.mjs', 'memory/a.md', 'MEMORY.md', '.claude/rules/memory/a.md'])('excludes %s', (file) => {
    const f = fixture('excluded')
    expect(runHook(touch(f.projectDir, file), f.env).stdout).toBe('')
  })

  it.each([undefined, '', 'state'])('resolves the state override %j with || fallback', (override) => {
    const f = fixture('default')
    const env = { ...f.env, WT_SHIPPED_TWIN_GUARD_DIR: override === 'state' ? f.stateDir : override }
    const payload = touch(f.projectDir)
    expect(runHook(payload, env).context).toContain('SHIPPED-TWIN CHECK')
    expect(fs.readdirSync(override ? f.stateDir : f.env.TMPDIR).some((name) => /^shipped-twin-seen-.*\.json$/.test(name))).toBe(true)
    expect(runHook(payload, env).stdout).toBe('')
  })
})

describe('wt-shipped-twin-check-hook.mjs', () => {
  it('emits the advisory on the first in-scope touch in a session directory', () => {
    const f = fixture('first-touch')
    const dir = join(f.projectDir, '.claude', 'scripts')
    const file = join(dir, 'foo.mjs')
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, 'export const x = 1\n')

    const r = runHook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Write',
      session_id: 'session-a',
      cwd: f.projectDir,
      tool_input: { file_path: file },
    }, f.env)

    expect(r.status).toBe(0)
    expect(r.stdout).not.toBe('')
    expect(r.context).toContain(file.replace(/\\/g, '/'))
    expect(r.context).toContain('cannot tell whether a shipped counterpart exists')
    expect(r.context).toContain('same pass')
  })

  it('stays silent for a second file in the same directory in the same session', () => {
    const f = fixture('throttle')
    const dir = join(f.projectDir, '.claude', 'scripts')
    const first = join(dir, 'foo.mjs')
    const second = join(dir, 'bar.ts')
    mkdirSync(dir, { recursive: true })
    writeFileSync(first, 'export const a = 1\n')
    writeFileSync(second, 'export const b = 2\n')

    const firstRun = runHook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Write',
      session_id: 'session-b',
      cwd: f.projectDir,
      tool_input: { file_path: first },
    }, f.env)
    const secondRun = runHook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Edit',
      session_id: 'session-b',
      cwd: f.projectDir,
      tool_input: { file_path: second },
    }, f.env)

    expect(firstRun.stdout).not.toBe('')
    expect(secondRun.status).toBe(0)
    expect(secondRun.stdout).toBe('')
  })

  it('stays silent for an out-of-scope file', () => {
    const f = fixture('out-of-scope')
    const dir = join(f.projectDir, 'plugin')
    const file = join(dir, 'helper.mjs')
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, 'export const local = true\n')

    const r = runHook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Write',
      session_id: 'session-c',
      cwd: f.projectDir,
      tool_input: { file_path: file },
    }, f.env)

    expect(r.status).toBe(0)
    expect(r.stdout).toBe('')
  })

  it('stays silent for an out-of-scope file even with different casing (Windows-style path)', () => {
    const f = fixture('windows-casing')
    // Windows filesystems are case-insensitive, so a real Windows path can read "Plugin\"
    // after separator normalization and still be the same excluded directory. This never
    // touches disk (the hook only pattern-matches the string it's given).
    const file = 'C:\\Users\\dev\\Plugin\\.claude\\rules\\notes.md'

    const r = runHook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Write',
      session_id: 'session-d',
      cwd: f.projectDir,
      tool_input: { file_path: file },
    }, f.env)

    expect(r.status).toBe(0)
    expect(r.stdout).toBe('')
  })
})
