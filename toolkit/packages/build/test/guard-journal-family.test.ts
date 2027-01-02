// guard-journal-family.test.ts — locks the INVARIANT ("every guard hook that can block or
// warn is wired to the shared journal"), never an enumeration of today's guards. A hardcoded
// list of guard filenames would stay green the day a 19th guard ships without instrumentation
// — this test globs plugin/bin/*guard*.mjs itself, so a new file is covered automatically.
// The notice-delivery scan covers every *-hook.mjs recording a warned decision. It cannot
// see multi-line if conditions or silencing hidden in a helper; library tests carry behaviour.
import * as fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { existsSync, readdirSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
// @ts-expect-error isolated runtime host
import { runPlugin, runProgram } from '../../../test-support/in-process-plugin.mjs'
import { pathToFileURL } from 'node:url'
import { inProcessCli } from './helpers/in-process-cli.mjs'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const BIN_DIR = join(REPO_ROOT, 'plugin/bin')
const GUARD_JOURNAL_LIB = join(BIN_DIR, 'lib/guard-journal.mjs')
const sealRuleNarrative = (root: string, env: NodeJS.ProcessEnv) => ({ ...env,
  CLAUDE_CONFIG_DIR: join(root, 'config'), WT_RULE_NARRATIVE_SPLIT: 'off' })

it('aggregates each week before reading the next week', () => {
  const calls: string[] = []
  const reader = inProcessCli(pathToFileURL(join(BIN_DIR, 'lib/guard-journal-read.mjs')), { modules: {
    'node:fs': { existsSync: () => true, readdirSync: () => ['2026-W01.ndjson', '2026-W02.ndjson'],
      readFileSync: (file: string) => { calls.push(file); return '{"guard":"fixture","decision":"corrected"}\ninvalid\n' } },
    'node:os': { homedir: () => '/fixture' }, 'node:path': { join: path.posix.join },
    './plugin-data-dir.mjs': {},
  }, globals: { JSON: { parse: (line: string) => { calls.push(line); return JSON.parse(line) } } } })
  const exported = reader.exports as { readGuardJournal: (options: object) => unknown }
  expect(exported.readGuardJournal({ baseDir: '/fixture', all: true })).toMatchObject({
    totalEvents: 2, totalLines: 4, unreadableLines: 2,
    rows: [expect.objectContaining({ corrected: 2, total: 2 })],
  })
  expect(calls).toEqual(['/fixture/2026-W02.ndjson', '{"guard":"fixture","decision":"corrected"}', 'invalid',
    '/fixture/2026-W01.ndjson', '{"guard":"fixture","decision":"corrected"}', 'invalid'])
})

it.each([true, false])('reports whether the journal append succeeded: %s', succeeds => {
  const writer = inProcessCli(pathToFileURL(GUARD_JOURNAL_LIB), { modules: {
    'node:fs': { ...fs, mkdirSync: () => undefined,
      appendFileSync: () => { if (!succeeds) throw new Error('unwritable fixture') } },
    'node:crypto': {}, 'node:os': os,
    'node:path': path,
    './plugin-data-dir.mjs': {},
  }, env: { WT_GUARD_JOURNAL_DIR: '/fixture', WT_GUARD_JOURNAL_TEST_ORIGIN: '1' } })
  const exported = writer.exports as { recordGuardEvent: (event: object) => boolean }
  expect(exported.recordGuardEvent({ guard: 'fixture', decision: 'corrected' })).toBe(succeeds)
  expect(exported.recordGuardEvent({ guard: 'fixture', decision: 'unknown' })).toBe(false)
})

// Files that legitimately do NOT call the shared journal, and WHY — never a silent exclusion.
// Both are `plugin/bin/*guard*.mjs` matches, so without this list the family scan below would
// wrongly flag them.
const JUSTIFIED_EXCLUSIONS: Record<string, string> = {
  'wt-push-guard-install.mjs':
    'Operator CLI for installing and checking a Git pre-push hook, not a Claude tool hook; ' +
    'it has no PreToolUse/PostToolUse payload or guard-journal event to record.',
  'wt-outbound-guard-hook.mjs':
    'Its own durable registry already answers a DIFFERENT question (spawn accounting: who ' +
    'launched whom, closed via SubagentStop) via wt-spawn-registry-scan.mjs — it does not ' +
    'block or warn on a tool call the way the other guards do.',
  'wt-stale-date-guard.mjs':
    'Not a hook at all — a report-generating CLI invoked BY wt-stale-date-guard-hook.mjs ' +
    '(which IS instrumented). No PreToolUse/PostToolUse payload, nothing to journal here.',
}

function allGuardFiles(): string[] {
  return readdirSync(BIN_DIR).filter((f) => /guard.*\.mjs$/.test(f) && f !== 'guard-journal.mjs')
}

const SUBAGENT_SILENCE_REASONS: Record<string, string> = {
  'wt-propagation-reminder-hook.mjs':
    'An edit reminder, not a hazard notice; per-turn reminder injection derailed workflow subagents.',
  'wt-gate-evidence-guard-hook.mjs':
    'Does not evaluate subagent commits; precision on delegate worktrees is unmeasured, so enabling that population needs separate work.',
}

function silencesSubagents(source: string): boolean {
  const conditions = [...source.matchAll(/^\s*if\s*\(([^\n]*)\)\s*return\b/gm)]
  return conditions.some(([, condition = '']) => {
    // These checks return for a missing/invalid agent id, so they scope a hook TO subagents.
    const positive = condition
      .replace(/!\s*\b\w+\??\.agent_id\b/g, '')
      .replace(/typeof\s+\w+\??\.agent_id\s*!==\s*['"]string['"]/g, '')
      .replace(/\b\w+\??\.agent_id\s*===\s*(?:''|"")/g, '')
    return /\b\w+\??\.agent_id\b/.test(positive)
  })
}

function warnHooksWithSilencing(): string[] {
  return readdirSync(BIN_DIR).filter((name) => {
    if (!name.endsWith('-hook.mjs')) return false
    const source = readFileSync(join(BIN_DIR, name), 'utf8')
    return source.includes('recordGuardEvent') && /\bdecision\s*:\s*[^,}]*['"]warned['"]/.test(source) && silencesSubagents(source)
  })
}

describe('guard notice family invariant — warnings reach the triggering subagent by default', () => {
  it('every warn-recording hook has no subagent-silencing return without a stated reason', () => {
    const unexplained = warnHooksWithSilencing().filter((name) => !SUBAGENT_SILENCE_REASONS[name]?.trim())
    expect(unexplained, `warn hooks silence subagents without a stated reason: ${unexplained.join(', ')}`).toEqual([])
  })

  it('every stated silence reason is non-empty and still matches a warn hook with a silencing return', () => {
    const matches = new Set(warnHooksWithSilencing())
    for (const [name, reason] of Object.entries(SUBAGENT_SILENCE_REASONS)) {
      expect(reason.trim(), `empty subagent silence reason: ${name}`).not.toBe('')
      expect(matches.has(name), `stale subagent silence reason: ${name}`).toBe(true)
    }
  })

  it('no hook retains the removed subagent opt-in option', () => {
    const optedIn = readdirSync(BIN_DIR).filter((name) => name.endsWith('-hook.mjs') && /\breachSubagents\b/.test(readFileSync(join(BIN_DIR, name), 'utf8')))
    expect(optedIn).toEqual([])
  })
})

describe('guard-journal family invariant — every guard-hook file is wired', () => {
  it('stray markup warns with content-free evidence', () => {
    const r = runHook('wt-stray-tool-markup-guard-hook.mjs', {
      hook_event_name: 'PreToolUse', tool_name: 'Write',
      tool_input: { file_path: 'note.md', content: 'body\n</content>\n' },
    })
    expect(r.stdout).toContain('stray tool-call markup')
    expect(journalEntries()).toEqual([expect.objectContaining({
      guard: 'wt-stray-tool-markup-guard-hook.mjs', decision: 'warned',
      evidence: { tool: 'Write', kinds: 'content-close', lines: '1', tail: 'yes' },
    })])
  })
  it('every plugin/bin/*guard*.mjs file either imports the shared journal or has a named, justified exclusion', () => {
    const files = allGuardFiles()
    expect(files.length).toBeGreaterThan(0) // sanity: the glob itself must find real files

    const unwired: string[] = []
    for (const f of files) {
      if (JUSTIFIED_EXCLUSIONS[f]) continue
      const src = readFileSync(join(BIN_DIR, f), 'utf8')
      if (!src.includes('guard-journal.mjs')) unwired.push(f)
    }
    expect(unwired, `guard(s) with no journal wiring and no justified exclusion: ${unwired.join(', ')}`).toEqual([])
  })

  it('the exclusion list itself names only files that actually exist (no stale entry)', () => {
    const files = new Set(allGuardFiles())
    for (const name of Object.keys(JUSTIFIED_EXCLUSIONS)) {
      expect(files.has(name), `exclusion names ${name}, which no longer exists under plugin/bin/`).toBe(true)
    }
  })

  it('guard-journal.mjs itself exists and is importable', () => {
    expect(existsSync(GUARD_JOURNAL_LIB)).toBe(true)
  })
})

// ---------------------------------------------------------------------------------------------
// Behavioural proof, for a representative spread of the wired guards: execute the real
// hook entry with a doubled process and a private filesystem, and assert a journal entry
// with the RIGHT guard name and decision lands on disk. This is not the same claim as the
// static test above (which only proves the source TEXT references the library) — this proves
// the WIRING actually fires end-to-end, for guards spanning every code shape in this family:
// additionalContext-warn, permissionDecision-deny, systemMessage-warn, and a sub-agent-scoped
// (agent_id) guard.
// ---------------------------------------------------------------------------------------------

const fixtureRoot = mkdtempSync(join(tmpdir(), 'wt-guard-journal-live-'))
let journalDir = fixtureRoot
afterAll(() => { rmSync(fixtureRoot, { recursive: true, force: true }) })

beforeEach(() => {
  journalDir = mkdtempSync(join(fixtureRoot, 'case-'))
})

afterEach(() => {
  rmSync(journalDir, { recursive: true, force: true })
})

function runHook(hookFile: string, payload: Record<string, unknown>, extraEnv: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = { HOME: journalDir, CLAUDE_CONFIG_DIR: journalDir,
    XDG_STATE_HOME: journalDir, WT_RULE_NARRATIVE_SPLIT: 'off', WT_GUARD_JOURNAL_DIR: journalDir,
    CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1', ...extraEnv }
  if (hookFile === 'wt-rule-convention-guard-hook.mjs') return runRule(payload, env)
  return runPlugin(join(BIN_DIR, hookFile), { input: JSON.stringify(payload), env, realFilesystem: true,
    fs: { ...fs, statSync: (file: fs.PathLike) => {
      if (String(file).endsWith('/.git') && !String(file).startsWith(`${payload.cwd}/`)) {
        throw Object.assign(new Error('fixture ancestor has no repository'), { code: 'ENOENT' })
      }
      return fs.statSync(resolve(fixtureRoot, String(file)))
    } },
    cwd: journalDir })
}

function runRule(payload: Record<string, unknown>, env: NodeJS.ProcessEnv) {
  const entry = join(BIN_DIR, 'wt-rule-convention-guard-hook.mjs')
  const source = readFileSync(entry, 'utf8').replace(/^#![^\n]*\n/, '')
    .replaceAll('import.meta.url', JSON.stringify(pathToFileURL(entry).href))
  return runProgram(`await Promise.resolve();\nglobalThis.AbortController = class { signal = {}; abort() {} };\n${source}`,
    { entry, input: JSON.stringify(payload), env, realFilesystem: true, fs, cwd: journalDir })
}

function journalEntries(): Array<Record<string, unknown>> {
  if (!existsSync(journalDir)) return []
  const out: Array<Record<string, unknown>> = []
  for (const f of readdirSync(journalDir)) {
    if (!f.endsWith('.ndjson')) continue
    for (const line of readFileSync(join(journalDir, f), 'utf8').split('\n')) {
      if (line.trim()) out.push(JSON.parse(line))
    }
  }
  return out
}

function initGitRepo(dir: string, branch = 'main') {
  expect(branch).toBe('main')
  mkdirSync(join(dir, '.git'))
}

describe('spawn-shape journal — teams-off named assistants are silent', () => {
  it.each([undefined, '', '0', 'false', 'no', 'off'])('records no refusal when teams are %s', value => {
    const result = runHook('wt-spawn-shape-guard-hook.mjs', {
      tool_name: 'Agent', cwd: journalDir, tool_input: { name: 'campaign' },
    }, { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: value })
    expect(result).toMatchObject({ status: 0, stdout: '', stderr: '' })
    expect(journalEntries()).toEqual([])
  })
})

it('observe hook journals a silent event that the shipped scan counts in-process', () => {
  const store = join(journalDir, 'plugins/store')
  mkdirSync(store, { recursive: true })
  writeFileSync(join(store, 'wt-secret-guard.json'), '{"salt":"fixture","detections":{"entries":[]}}')
  const result = runHook('wt-stray-tool-markup-guard-hook.mjs', {
    hook_event_name: 'PreToolUse', tool_name: 'Write',
    tool_input: { file_path: 'note.md', content: 'body\n</content>\n' },
  }, { WT_GUARD_MODE: 'observe' })
  expect(result).toMatchObject({ status: 0, stdout: '', stderr: '' })
  expect(journalEntries()).toEqual([expect.objectContaining({ guard: 'wt-stray-tool-markup-guard-hook.mjs',
    decision: 'silent', mode: 'observe' })])
  const scan = runPlugin(join(BIN_DIR, 'wt-guard-journal-scan.mjs'), { realFilesystem: true, fs,
    env: { HOME: journalDir, CLAUDE_CONFIG_DIR: journalDir, WT_GUARD_JOURNAL_DIR: journalDir }, args: ['--all', '--json'] })
  expect(scan.status).toBe(0)
  expect(JSON.parse(scan.stdout).guards).toEqual([expect.objectContaining({
    guard: 'wt-stray-tool-markup-guard-hook.mjs', silent: 1, total: 1,
  })])
})

describe('guard-journal — the shipped scan counts a correction', () => {
  const GUARD = 'wt-unquoted-tool-glob-guard-hook.mjs'

  function correctThenScan(...args: string[]) {
    runHook(GUARD, { hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: 's1', tool_input: { command: 'find . -name *.txt' } })
    const [corrected] = journalEntries()
    expect(corrected).toMatchObject({ guard: GUARD, decision: 'corrected' })
    const [file] = readdirSync(journalDir).filter(name => name.endsWith('.ndjson'))
    // Same row, a decision no version of the journal writes: the scan must not count it.
    fs.appendFileSync(join(journalDir, file!), `${JSON.stringify({ ...corrected, decision: 'rewritten' })}\n`)
    return runPlugin(join(BIN_DIR, 'wt-guard-journal-scan.mjs'), { realFilesystem: true, fs,
      env: { HOME: journalDir, CLAUDE_CONFIG_DIR: journalDir, WT_GUARD_JOURNAL_DIR: journalDir }, args: ['--all', ...args] })
  }

  it('as one firing with its own counter in the JSON output; an unknown decision counts nowhere', () => {
    const scan = correctThenScan('--json')
    expect(scan.status).toBe(0)
    const [row, ...others] = JSON.parse(scan.stdout).guards
    expect(others).toEqual([])
    expect(row).toMatchObject({ guard: GUARD, blocked: 0, warned: 0, silent: 0, corrected: 1, total: 1 })
    expect(Object.values(row.origins as Record<string, number>).reduce((sum, count) => sum + count, 0)).toBe(1)
  })

  it('in its own column of the text table', () => {
    const lines: string[] = correctThenScan().stdout.split('\n')
    expect(lines.find(line => line.startsWith('guard '))?.trim().split(/ +/)).toEqual(['guard', 'blocked', 'warned', 'corrected', 'total'])
    expect(lines.find(line => line.startsWith(GUARD))?.split('—')[0]?.trim().split(/ +/)).toEqual([GUARD, '0', '0', '1', '1'])
  })
})

describe('guard-journal — live wiring proof across the code-shape spread: unscoped warnings and refusals', () => {
  it('WARN shape (additionalContext): wt-git-commit-backtick-guard-hook.mjs journals a warned event', () => {
    const r = runHook('wt-git-commit-backtick-guard-hook.mjs', {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'git commit -m "the default `stretch` applied"' },
    })
    expect(r.status).toBe(0)
    const entries = journalEntries()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ guard: 'wt-git-commit-backtick-guard-hook.mjs', decision: 'warned' })
  })

  it('journal-only WARN shape: wt-merge-chain-guard-hook.mjs journals a warned event', () => {
    const r = runHook('wt-merge-chain-guard-hook.mjs', {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'git merge foo && pnpm test' },
    })
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('')
    const entries = journalEntries()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ guard: 'wt-merge-chain-guard-hook.mjs', decision: 'warned' })
  })

  it('DENY shape: wt-unquoted-tool-glob-guard-hook.mjs journals a blocked event', () => {
    const r = runHook('wt-unquoted-tool-glob-guard-hook.mjs', {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'find . -name *.$EXT' },
    })
    expect(r.status).toBe(0)
    const entries = journalEntries()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ guard: 'wt-unquoted-tool-glob-guard-hook.mjs', decision: 'blocked' })
  })
})

describe('guard-journal — live wiring proof across the code-shape spread: scoped refusals', () => {
  it('DENY shape, sub-agent-scoped (agent_id required): wt-pilot-guard-hook.mjs journals a blocked event', () => {
    const r = runHook('wt-pilot-guard-hook.mjs', {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      agent_id: 'a-test-agent',
      agent_type: 'general-purpose',
      tool_input: { command: 'npm publish' },
    })
    expect(r.status).toBe(0)
    const entries = journalEntries()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ guard: 'wt-pilot-guard-hook.mjs', decision: 'blocked' })
  })

  it('DENY shape: wt-main-guard-hook.mjs journals a blocked event on npm publish (no agent_id ⇒ main session)', () => {
    const sandboxHome = mkdtempSync(join(tmpdir(), 'wt-main-guard-live-'))
    try {
      const r = runHook(
        'wt-main-guard-hook.mjs',
        { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm publish' }, cwd: sandboxHome },
        { HOME: sandboxHome },
      )
      expect(r.status).toBe(0)
      const entries = journalEntries()
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({ guard: 'wt-main-guard-hook.mjs', decision: 'blocked', class: 'publish' })
    } finally {
      rmSync(sandboxHome, { recursive: true, force: true })
    }
  })
})

describe('guard-journal — live wiring proof across the code-shape spread: firing origin and a missing repository', () => {
  it("RED proof: a guard's marked selftest firing is test-origin while its genuine control is real", () => {
    const home = mkdtempSync(join(tmpdir(), 'wt-main-guard-origin-home-'))
    const payload = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm publish' }, cwd: REPO_ROOT }
    try {
      const selftest = runHook('wt-main-guard-hook.mjs', payload, {
        HOME: home,
        WT_GUARD_JOURNAL_TEST_ORIGIN: '1',
      })
      const genuine = runHook('wt-main-guard-hook.mjs', payload, {
        HOME: home,
        WT_GUARD_JOURNAL_TEST_ORIGIN: undefined,
      })
      expect(selftest.status).toBe(0)
      expect(genuine.status).toBe(0)
      expect(journalEntries().map((entry) => entry.origin)).toEqual(['test', 'real'])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('DENY shape: wt-spawn-shape-guard-hook.mjs journals a distinct no-repo block for named-without-isolation', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'wt-spawn-shape-live-'))
    try {
      const r = runHook('wt-spawn-shape-guard-hook.mjs', {
        hook_event_name: 'PreToolUse',
        tool_name: 'Agent',
        cwd,
        tool_input: { name: 'my-agent', subagent_type: 'general-purpose' },
      })
      expect(r.status).toBe(0)
      const entries = journalEntries()
      expect(entries).toHaveLength(1)
      expect(r.stdout).toContain('deny')
      expect(entries[0]).toMatchObject({ guard: 'wt-spawn-shape-guard-hook.mjs', decision: 'blocked', class: 'named-without-isolation-no-repo' })
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})

describe('guard-journal — live wiring proof across the code-shape spread: inside a repository', () => {
  it('DENY shape: wt-spawn-shape-guard-hook.mjs journals a blocked event when named-without-isolation INSIDE a git repo', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'wt-spawn-shape-live-git-'))
    initGitRepo(cwd)
    try {
      const r = runHook('wt-spawn-shape-guard-hook.mjs', {
        hook_event_name: 'PreToolUse',
        tool_name: 'Agent',
        cwd,
        tool_input: { name: 'my-agent', subagent_type: 'general-purpose' },
      })
      expect(r.status).toBe(0)
      const entries = journalEntries()
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({ guard: 'wt-spawn-shape-guard-hook.mjs', decision: 'blocked' })
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})

describe('guard-journal — live wiring proof across the code-shape spread: rule refusals and true silence', () => {
  it('DENY shape: wt-rule-convention-guard-hook.mjs journals a blocked event on a dated rule directive', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-rule-convention-live-'))
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    try {
      const filePath = join(root, 'rules', 'wt', 'example.md')
      const r = runHook(
        'wt-rule-convention-guard-hook.mjs',
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Write',
          cwd: root,
          tool_input: { file_path: filePath, content: 'Do the thing on 15/03/2024.' },
        },
        sealRuleNarrative(root, { HOME: home }),
      )
      expect(r.status).toBe(0)
      const entries = journalEntries()
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({ guard: 'wt-rule-convention-guard-hook.mjs', decision: 'blocked' })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('never writes a journal entry when the guard has nothing to report (true no-op stays silent)', () => {
    const r = runHook('wt-git-commit-backtick-guard-hook.mjs', {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'echo hello' },
    })
    expect(r.status).toBe(0)
    expect(journalEntries()).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------------------------
// FAIL-OPEN failure-path proof (invariant 3 in the brief): make the journal write itself fail,
// and prove the guard STILL renders its decision. This is the one that INVERTS if wrong — a
// guard whose refusal depends on its bookkeeping succeeding would be strictly worse than no
// journal at all, so it gets tested on the failure path explicitly, not only the happy path.
// ---------------------------------------------------------------------------------------------

describe('guard-journal — FAIL-OPEN: a broken journal never breaks the guard decision', () => {
  it('wt-git-commit-backtick-guard-hook.mjs still warns when WT_GUARD_JOURNAL_DIR points at an uncreatable path', () => {
    // A path segment that is a FILE, not a directory, makes fs.mkdirSync throw ENOTDIR.
    const root = mkdtempSync(join(tmpdir(), 'wt-guard-journal-failopen-'))
    const blockerFile = join(root, 'not-a-dir')
    writeFileSync(blockerFile, 'x')
    try {
      const r = runHook(
        'wt-git-commit-backtick-guard-hook.mjs',
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command: 'git commit -m "the default `stretch` applied"' },
        },
        { WT_GUARD_JOURNAL_DIR: join(blockerFile, 'journal') },
      )
      // The GUARD's own decision must render exactly as if the journal worked.
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('additionalContext')
      expect(r.stdout).toContain('backtick')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('wt-unquoted-tool-glob-guard-hook.mjs still DENIES when the journal directory is uncreatable', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-guard-journal-failopen-deny-'))
    const blockerFile = join(root, 'not-a-dir')
    writeFileSync(blockerFile, 'x')
    try {
      const r = runHook(
        'wt-unquoted-tool-glob-guard-hook.mjs',
        { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'find . -name *.$EXT' } },
        { WT_GUARD_JOURNAL_DIR: join(blockerFile, 'journal') },
      )
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('"deny"')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
