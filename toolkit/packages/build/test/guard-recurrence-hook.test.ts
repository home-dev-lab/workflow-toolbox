// guard-recurrence-hook.test.ts — behaviour lock for the SessionStart surface that turns a
// guard's recorded firing COUNT into something a session meets unasked (plugin/bin/
// wt-guard-recurrence-hook.mjs, card 1836526445959054631 — the card's second closure criterion:
// "crossing a threshold surfaces the count itself, not a reminder to reflect").
//
// Executes the real import-time hook entry with an isolated process and clock against a private
// WT_GUARD_JOURNAL_DIR. No child process or machine journal is involved.
//
// What each silence case is FOR, since a list of assertions does not say it on its own: this
// hook runs at every session start. A false positive here (speaking when nothing crossed) gets
// it switched off, taking its real recurrence case with it — so the silence cases are not
// padding, they are what decides whether the mechanism survives its first week.

// @ts-expect-error isolated runtime host
import { runPlugin } from '../../../test-support/in-process-plugin.mjs'
import * as fs from 'node:fs'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, it, expect } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const HOOK = join(REPO_ROOT, 'plugin/bin/wt-guard-recurrence-hook.mjs')
const process = { execPath: '/fixture/node', env: {} }

function spawnSync(command: string, args: string[], options: { input: string; encoding: string; env: NodeJS.ProcessEnv }) {
  expect(command).toBe('/fixture/node')
  expect(args).toEqual([HOOK])
  expect(options.encoding).toBe('utf8')
  return runPlugin(HOOK, { realFilesystem: true, fs, input: options.input,
    env: { HOME: options.env.WT_GUARD_JOURNAL_DIR, CLAUDE_CONFIG_DIR: options.env.WT_GUARD_JOURNAL_DIR, ...options.env } })
}

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function mkJournalDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'wt-guard-recurrence-'))
  dirs.push(d)
  return d
}

/** Writes ONE week-file (the file is selected regardless of its literal name, since the
 *  default `weeks: 1` window just takes the newest — or only — .ndjson file present). */
function writeWeek(dir: string, lines: Array<Record<string, unknown>>): void {
  writeFileSync(join(dir, '2026-W32.ndjson'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
}

function event(guard: string, opts: { decision?: string; class?: string; session?: string; origin?: string | null } = {}): Record<string, unknown> {
  return { ts: '2026-08-05T10:00:00.000Z', guard, decision: opts.decision ?? 'blocked', ...(opts.class ? { class: opts.class } : {}), ...(opts.session ? { session: opts.session } : {}), ...(opts.origin === null ? {} : { origin: opts.origin ?? 'real' }) }
}

function run(journalDir: string | undefined, extra: Record<string, unknown> = {}, rawInput?: string): { out: string; err: string; code: number | null } {
  const res = runPlugin(HOOK, {
    realFilesystem: true, fs,
    input: rawInput ?? JSON.stringify({ cwd: REPO_ROOT, ...extra }),
    env: { HOME: journalDir ?? '/fixture/home', CLAUDE_CONFIG_DIR: journalDir ?? '/fixture/config',
      WT_GUARD_JOURNAL_DIR: journalDir ?? join(mkJournalDir(), 'nope') },
  })
  return { out: res.stdout ?? '', err: res.stderr ?? '', code: res.status }
}

describe('guard-recurrence-hook — the SessionStart count surface', () => {
  it('is SILENT when the journal directory does not exist at all (no guard has ever fired)', () => {
    const { out, code } = run(undefined)
    expect(out).toBe('')
    expect(code).toBe(0)
  })

  it('is SILENT when a guard fired exactly twice this week (the threshold is MORE than twice)', () => {
    const dir = mkJournalDir()
    writeWeek(dir, [event('wt-main-guard-hook.mjs', { class: 'publish' }), event('wt-main-guard-hook.mjs', { class: 'publish' })])
    const { out, code } = run(dir)
    expect(out).toBe('')
    expect(code).toBe(0)
  })

  it('SPEAKS when a guard fired 3+ times for the SAME class this week, naming the guard and the count — not a reminder to reflect', () => {
    const dir = mkJournalDir()
    writeWeek(dir, [
      event('wt-main-guard-hook.mjs', { class: 'publish', session: 's1' }),
      event('wt-main-guard-hook.mjs', { class: 'publish', session: 's1' }),
      event('wt-main-guard-hook.mjs', { class: 'publish', session: 's2' }),
    ])
    const { out, code } = run(dir)
    expect(out).toContain('wt-main-guard-hook.mjs')
    expect(out).toContain('publish')
    expect(out).toContain('3 firings')
    expect(out).toContain('3 firings this week (0 from test runs, excluded); 0 origin unknown')
    expect(out).toContain('2 sessions across all origins (+0 unattributed)')
    // The card's own wording: the count itself, never an instruction to reflect.
    expect(out).not.toMatch(/reflect on|consider whether|think about/i)
    expect(out).toContain('not a reminder to reflect')
    expect(code).toBe(0)
  })

  it('does NOT merge two DIFFERENT classes on the same guard — 2+2 stays below threshold per class', () => {
    const dir = mkJournalDir()
    writeWeek(dir, [
      event('wt-main-guard-hook.mjs', { class: 'publish' }),
      event('wt-main-guard-hook.mjs', { class: 'publish' }),
      event('wt-main-guard-hook.mjs', { class: 'force-push' }),
      event('wt-main-guard-hook.mjs', { class: 'force-push' }),
    ])
    const { out } = run(dir)
    expect(out).toBe('')
  })

  it('groups UNCLASSED firings of one guard into a single bucket, and that bucket alone can cross the threshold', () => {
    const dir = mkJournalDir()
    writeWeek(dir, [event('wt-lane-saturation-hook.mjs'), event('wt-lane-saturation-hook.mjs'), event('wt-lane-saturation-hook.mjs')])
    const { out } = run(dir)
    expect(out).toContain('wt-lane-saturation-hook.mjs')
    expect(out).toContain('(unclassed)')
    expect(out).toContain('3 firings')
  })

  it('carries BOTH bounds on the number: event-count-not-defect-count, and only-wired-guards-appear', () => {
    const dir = mkJournalDir()
    writeWeek(dir, [
      event('wt-main-guard-hook.mjs', { class: 'publish' }),
      event('wt-main-guard-hook.mjs', { class: 'publish' }),
      event('wt-main-guard-hook.mjs', { class: 'publish' }),
    ])
    const { out } = run(dir)
    expect(out).toMatch(/not a confirmed-defect count/)
    expect(out).toMatch(/only guards wired to this journal/i)
  })

  it('counts BLOCKED and WARNED together toward the same threshold', () => {
    const dir = mkJournalDir()
    writeWeek(dir, [
      event('wt-x-hook.mjs', { class: 'c', decision: 'blocked' }),
      event('wt-x-hook.mjs', { class: 'c', decision: 'warned' }),
      event('wt-x-hook.mjs', { class: 'c', decision: 'blocked' }),
    ])
    const { out } = run(dir)
    expect(out).toContain('wt-x-hook.mjs')
    expect(out).toContain('3 firings')
  })

  it('reports real, excluded test, and unknown populations separately', () => {
    const dir = mkJournalDir()
    writeWeek(dir, [
      event('wt-x-hook.mjs', { class: 'c', origin: 'real' }),
      event('wt-x-hook.mjs', { class: 'c', origin: 'real' }),
      event('wt-x-hook.mjs', { class: 'c', origin: 'real' }),
      event('wt-x-hook.mjs', { class: 'c', origin: 'test' }),
      event('wt-x-hook.mjs', { class: 'c', origin: 'test' }),
      event('wt-x-hook.mjs', { class: 'c', origin: null }),
    ])
    const { out } = run(dir)
    expect(out).toContain('3 firings this week (2 from test runs, excluded); 1 origin unknown')
  })

  it('does not let test-origin or unknown firings cross the real recurrence threshold', () => {
    const dir = mkJournalDir()
    writeWeek(dir, [
      event('wt-x-hook.mjs', { class: 'c', origin: 'real' }),
      event('wt-x-hook.mjs', { class: 'c', origin: 'real' }),
      event('wt-x-hook.mjs', { class: 'c', origin: 'test' }),
      event('wt-x-hook.mjs', { class: 'c', origin: 'test' }),
      event('wt-x-hook.mjs', { class: 'c', origin: null }),
    ])
    expect(run(dir).out).toBe('')
  })

  it('is SILENT when the journal directory exists but is UNREADABLE — degrades to silence, never an error', () => {
    const dir = mkJournalDir()
    // A file where a directory is expected makes readdirSync throw ENOTDIR inside
    // readGuardJournal(), which maps to its ok:false/exitCode:3 outcome — this hook must
    // treat that exactly like "nothing to report", per the brief's invariant 5.
    const notADir = join(dir, 'not-a-dir-journal')
    writeFileSync(notADir, 'x')
    const { out, code } = run(notADir)
    expect(out).toBe('')
    expect(code).toBe(0)
  })

  it('is SILENT on a mix of malformed and below-threshold lines — a bad line never crashes the read', () => {
    const dir = mkJournalDir()
    writeFileSync(
      join(dir, '2026-W32.ndjson'),
      [
        'not json at all',
        JSON.stringify(event('wt-main-guard-hook.mjs', { class: 'publish' })),
        '{"missing":"guard field"}',
        JSON.stringify(event('wt-main-guard-hook.mjs', { class: 'publish' })),
      ].join('\n') + '\n',
    )
    const { out, code } = run(dir)
    expect(out).toBe('')
    expect(code).toBe(0)
  })

  it('reads ONLY the current week window (weeks: 1) — an older week-file never contributes to the count', () => {
    const dir = mkJournalDir()
    // Two week-files: the (lexicographically) older one alone would not cross the threshold,
    // and must not be summed in with the newer one to manufacture a false crossing.
    writeFileSync(
      join(dir, '2026-W20.ndjson'),
      [event('wt-main-guard-hook.mjs', { class: 'publish' }), event('wt-main-guard-hook.mjs', { class: 'publish' })]
        .map((l) => JSON.stringify(l))
        .join('\n') + '\n',
    )
    writeFileSync(
      join(dir, '2026-W32.ndjson'),
      [event('wt-main-guard-hook.mjs', { class: 'publish' })].map((l) => JSON.stringify(l)).join('\n') + '\n',
    )
    const { out } = run(dir)
    expect(out).toBe('')
  })

  it('exits 0 even when it speaks — a warning light, never a gate', () => {
    const dir = mkJournalDir()
    writeWeek(dir, [
      event('wt-main-guard-hook.mjs', { class: 'publish' }),
      event('wt-main-guard-hook.mjs', { class: 'publish' }),
      event('wt-main-guard-hook.mjs', { class: 'publish' }),
    ])
    expect(run(dir).code).toBe(0)
  })

  it('a fail-open self-test still exits 0 and leaves exactly one stderr trace, never a stdout finding', () => {
    const dir = mkJournalDir()
    writeWeek(dir, [
      event('wt-main-guard-hook.mjs', { class: 'publish' }),
      event('wt-main-guard-hook.mjs', { class: 'publish' }),
      event('wt-main-guard-hook.mjs', { class: 'publish' }),
    ])
    const res = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ cwd: REPO_ROOT }),
      encoding: 'utf8',
      env: { ...process.env, WT_GUARD_JOURNAL_DIR: dir, WT_FAIL_OPEN_TRACE_SELF_TEST: 'wt-guard-recurrence-hook.mjs' },
    })
    expect(res.status).toBe(0)
    expect(res.stdout ?? '').toBe('')
    expect(res.stderr).toContain('wt-guard-recurrence-hook.mjs: FAILED OPEN')
  })
})

function manyGroups(dir: string, n: number): void {
  const lines: Array<Record<string, unknown>> = []
  for (let g = 0; g < n; g++) {
    // Distinct counts so the top-3 order is decidable: group g fires g+3 times.
    for (let i = 0; i < g + 3; i++) lines.push(event(`wt-some-long-guard-name-number-${g}-hook.mjs`, { class: `class-${g}`, session: 's1' }))
  }
  writeWeek(dir, lines)
}
const ctx = (out: string): string => JSON.parse(out).hookSpecificOutput.additionalContext as string

describe('guard-recurrence-hook — silent after a compaction (SessionStart source=compact)', () => {
  it('on compact prints nothing, however many groups crossed the threshold', () => {
    const dir = mkJournalDir()
    manyGroups(dir, 22)
    const { out, code } = run(dir, { hook_event_name: 'SessionStart', source: 'compact' })
    expect(code).toBe(0)
    expect(out).toBe('')
    expect(run(dir, { source: 'compact' }).out).toBe('')
  })

})

describe('guard-recurrence-hook — non-compact and malformed payloads', () => {
  it('every non-compact source keeps the full list, with the long caveat', () => {
    const dir = mkJournalDir()
    manyGroups(dir, 22)
    for (const extra of [{}, { source: 'startup' }, { source: 'resume' }, { source: 'clear' }]) {
      const text = ctx(run(dir, extra).out)
      expect(text.split('\n').filter((l) => l.startsWith('  wt-some-long-guard'))).toHaveLength(22)
      expect(text).not.toContain('more groups')
      expect(text).toContain('Records written before origin tracking remain unknown')
    }
  })

  it('F6: stdin that parses to null/false/0 behaves as before (full list); only unparseable stdin is silent', () => {
    const dir = mkJournalDir()
    manyGroups(dir, 4)
    for (const raw of ['null', 'false', '0']) {
      expect(ctx(run(dir, {}, raw).out)).toContain('Records written before origin tracking remain unknown')
    }
    expect(run(dir, {}, '{not json').out).toBe('')
  })

  it('F7: source=compact on a non-SessionStart event keeps the full output', () => {
    const dir = mkJournalDir()
    manyGroups(dir, 22)
    expect(ctx(run(dir, { hook_event_name: 'UserPromptSubmit', source: 'compact' }).out)).toContain('Records written before origin tracking remain unknown')
  })
})
