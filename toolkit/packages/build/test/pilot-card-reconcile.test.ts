// pilot-card-reconcile.test.ts — card 1827494361110152853: a card whose pilot dies before its
// own intake stays claimed on the board while nobody works it, and nothing detects it. Runs the
// complete real script in-process (moduleSandbox): real fs under a private temp dir, a fixed
// injected clock, a private env and an injected home; no child process.

import * as fs from 'node:fs'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, it, expect } from 'vitest'
import { moduleSandbox } from './helpers/entry-module-sandbox.js'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const RECONCILE = join(REPO_ROOT, 'plugin/bin/wt-pilot-card-reconcile.mjs')
// A fixed instant: every claimedAt / at below is written relative to it.
const NOW = Date.parse('2026-03-14T09:26:53.000Z')

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})
function mkRoot(tag: string): string {
  const r = mkdtempSync(join(tmpdir(), `wt-reconcile-${tag}-`))
  roots.push(r)
  return r
}
class ProcessExit extends Error {}
type RunOptions = { home?: string | undefined; clock?: (() => number) | undefined }
const refusingHome = () => { throw new Error('the real home directory was read') }
function run(args: string[], env: Record<string, string>, options: RunOptions = {}): { stdout: string; stderr: string; code: number | null } {
  const out = { stdout: '', stderr: '', code: 0 as number | null }
  const process = {
    argv: ['node', RECONCILE, ...args], env, platform: 'linux',
    stdout: { write: (text: string) => { out.stdout += text } },
    stderr: { write: (text: string) => { out.stderr += text } },
    exit: (code: number) => { out.code = code; throw new ProcessExit() },
  }
  const home = options.home
  const os = { homedir: home ? () => home : refusingHome }
  try {
    moduleSandbox(RECONCILE, { modules: { 'node:fs': fs, 'node:os': os }, process, clock: options.clock ?? (() => NOW) })
  } catch (error) { if (!(error instanceof ProcessExit)) throw error }
  return { stdout: out.stdout.trim(), stderr: out.stderr.trim(), code: out.code }
}
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString()

// POSITIVE CONTROL FIRST, per this card's own closure criterion: "avoir vu le comparateur
// signaler un vrai cas, fabriqué exprès" — prove the comparator CAN detect the failure before
// trusting any "silent" result below.
describe('wt-pilot-card-reconcile — POSITIVE CONTROL: the discriminating case this card exists for', () => {
  it('flags a card claimed 10 min ago whose pilot never shows up in the registry at all (pilot died before spawn was even recorded)', () => {
    const dir = mkRoot('dead-before-spawn')
    const cardsPath = join(dir, 'cards.json')
    writeFileSync(cardsPath, JSON.stringify([
      { cardId: 'card-999', title: 'orphaned card', list: 'InProgress', claimedAt: minutesAgo(10) },
    ]))
    writeFileSync(join(dir, 'sess.jsonl'), '') // registry exists but has NOTHING for this card
    const r = run(['--cards', cardsPath, '--session', 'sess', '--tolerance-min', '5', '--json'], { WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code, `expected a mismatch; stdout: ${r.stdout}`).toBe(1)
    const parsed = JSON.parse(r.stdout) as { mismatches: Array<{ kind: string; cardId?: string }> }
    expect(parsed.mismatches.some((m) => m.kind === 'card-claimed-no-live-pilot' && m.cardId === 'card-999')).toBe(true)
  })

  it('flags a card claimed 10 min ago whose pilot WAS spawned but already died (spawn record present, no stop needed — no stop makes it MORE alive here, so use a stopped pilot as the "died and gave up" case is out of scope; this proves the pure spawn-with-no-name-match case)', () => {
    const dir = mkRoot('spawned-wrong-purpose')
    const cardsPath = join(dir, 'cards.json')
    writeFileSync(cardsPath, JSON.stringify([
      { cardId: 'card-777', title: 'claimed but unmatched', list: 'InProgress', claimedAt: minutesAgo(10) },
    ]))
    writeFileSync(
      join(dir, 'sess.jsonl'),
      JSON.stringify({
        t: 'spawn', parentName: '(main-loop)', child: 'achild-unrelated', childName: 'unrelated-pilot', name: 'unrelated-pilot',
        purpose: 'working on something else entirely', at: minutesAgo(10),
      }) + '\n'
    )
    const r = run(['--cards', cardsPath, '--session', 'sess', '--tolerance-min', '5', '--json'], { WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code).toBe(1)
    const parsed = JSON.parse(r.stdout) as { mismatches: Array<{ kind: string; cardId?: string; pilotName?: string }> }
    expect(parsed.mismatches.some((m) => m.kind === 'card-claimed-no-live-pilot' && m.cardId === 'card-777')).toBe(true)
    // the unrelated-but-alive pilot is ALSO flagged: it references no card in the given set
    expect(parsed.mismatches.some((m) => m.kind === 'live-pilot-no-claimed-card' && m.pilotName === 'unrelated-pilot')).toBe(true)
  })
})

describe('wt-pilot-card-reconcile — stays silent during a normal intake window', () => {
  it('does NOT flag a card claimed 1 min ago (inside the default 5-min tolerance) even with no pilot yet', () => {
    const dir = mkRoot('intake-window')
    const cardsPath = join(dir, 'cards.json')
    writeFileSync(cardsPath, JSON.stringify([
      { cardId: 'card-111', title: 'just spawned', list: 'Next', claimedAt: minutesAgo(1) },
    ]))
    writeFileSync(join(dir, 'sess.jsonl'), '')
    const r = run(['--cards', cardsPath, '--session', 'sess', '--json'], { WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code, `expected NO mismatch inside tolerance; stdout: ${r.stdout}`).toBe(0)
    const parsed = JSON.parse(r.stdout) as { mismatches: unknown[] }
    expect(parsed.mismatches).toHaveLength(0)
  })

  it('does NOT flag a card whose pilot IS alive and references the card id in its spawn purpose', () => {
    const dir = mkRoot('matched-pilot')
    const cardsPath = join(dir, 'cards.json')
    writeFileSync(cardsPath, JSON.stringify([
      { cardId: 'card-222', title: 'being worked', list: 'InProgress', claimedAt: minutesAgo(30) },
    ]))
    writeFileSync(
      join(dir, 'sess.jsonl'),
      JSON.stringify({
        t: 'spawn', parentName: '(main-loop)', child: 'achild-worker', childName: 'worker-222', name: 'worker-222',
        purpose: 'Pilot card-222 through the dev loop', at: minutesAgo(30),
      }) + '\n'
    )
    const r = run(['--cards', cardsPath, '--session', 'sess', '--json'], { WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code, `expected no mismatch; stdout: ${r.stdout}`).toBe(0)
    const parsed = JSON.parse(r.stdout) as { mismatches: unknown[]; pilotsAlive: string[] }
    expect(parsed.mismatches).toHaveLength(0)
    expect(parsed.pilotsAlive).toContain('worker-222')
  })
})

describe('wt-pilot-card-reconcile — a stopped pilot is not a live match', () => {
  it('a card whose pilot already STOPPED (finished normally) does not count as a live-pilot match — it correctly still flags as unmatched, proving "alive" is checked, not merely "was ever spawned"', () => {
    const dir = mkRoot('pilot-already-stopped')
    const cardsPath = join(dir, 'cards.json')
    writeFileSync(cardsPath, JSON.stringify([
      { cardId: 'card-333', title: 'pilot finished, card still claimed', list: 'InProgress', claimedAt: minutesAgo(30) },
    ]))
    writeFileSync(
      join(dir, 'sess.jsonl'),
      [
        JSON.stringify({
          t: 'spawn', parentName: '(main-loop)', child: 'achild-333', childName: 'worker-333', name: 'worker-333',
          purpose: 'Pilot card-333 through the dev loop', at: minutesAgo(30),
        }),
        JSON.stringify({ t: 'stop', agentId: 'achild-333', name: 'worker-333', event: 'SubagentStop', at: minutesAgo(20) }),
      ].join('\n') + '\n'
    )
    const r = run(['--cards', cardsPath, '--session', 'sess', '--json'], { WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code, `expected a mismatch; stdout: ${r.stdout}`).toBe(1)
    const parsed = JSON.parse(r.stdout) as { mismatches: Array<{ kind: string; cardId?: string }> }
    expect(parsed.mismatches.some((m) => m.kind === 'card-claimed-no-live-pilot' && m.cardId === 'card-333')).toBe(true)
  })
})

describe('wt-pilot-card-reconcile — names both sets it compared, never a bare count', () => {
  it('--json output lists cardsChecked and pilotsAlive explicitly', () => {
    const dir = mkRoot('named-sets')
    const cardsPath = join(dir, 'cards.json')
    writeFileSync(cardsPath, JSON.stringify([{ cardId: 'card-abc', list: 'InProgress', claimedAt: minutesAgo(1) }]))
    writeFileSync(join(dir, 'sess.jsonl'), '')
    const r = run(['--cards', cardsPath, '--session', 'sess', '--json'], { WT_OUTBOUND_GUARD_DIR: dir })
    const parsed = JSON.parse(r.stdout) as { cardsChecked: string[]; pilotsAlive: string[] }
    expect(parsed.cardsChecked).toEqual(['card-abc'])
    expect(Array.isArray(parsed.pilotsAlive)).toBe(true)
  })

  it('human-text mode names both sets, not just a count', () => {
    const dir = mkRoot('named-sets-text')
    const cardsPath = join(dir, 'cards.json')
    writeFileSync(cardsPath, JSON.stringify([{ cardId: 'card-xyz', list: 'InProgress', claimedAt: minutesAgo(1) }]))
    writeFileSync(join(dir, 'sess.jsonl'), '')
    const r = run(['--cards', cardsPath, '--session', 'sess'], { WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.stdout).toContain('Cards checked')
    expect(r.stdout).toContain('card-xyz')
    expect(r.stdout).toContain('Pilots alive')
  })
})

describe('wt-pilot-card-reconcile — degrades safely', () => {
  it('exits 2 with no registry directory', () => {
    const dir = join(mkRoot('no-registry'), 'nonexistent')
    const cardsPath = join(mkRoot('no-registry-cards'), 'cards.json')
    writeFileSync(cardsPath, '[]')
    const r = run(['--cards', cardsPath], { WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code).toBe(2)
  })

  it('exits 2 when --cards is missing', () => {
    const dir = mkRoot('no-cards-flag')
    const r = run([], { WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('--cards')
  })

  it('exits 2 with a clear message when --cards points at unparseable JSON', () => {
    const dir = mkRoot('bad-cards-json')
    const cardsPath = join(dir, 'cards.json')
    writeFileSync(cardsPath, 'not json')
    const r = run(['--cards', cardsPath], { WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code).toBe(2)
  })
})

describe('wt-pilot-card-reconcile — registry directory resolution (WT_OUTBOUND_GUARD_DIR unset, empty, set)', () => {
  const fallbackCase = (env: Record<string, string>) => {
    const home = mkRoot('fallback-home')
    const registry = join(home, '.local', 'state', 'wt-outbound-guard')
    mkdirSync(registry, { recursive: true })
    writeFileSync(join(registry, 'sess.jsonl'), '')
    const cardsPath = join(mkRoot('fallback-cards'), 'cards.json')
    writeFileSync(cardsPath, '[]')
    const r = run(['--cards', cardsPath, '--session', 'sess', '--json'], env, { home })
    expect(r.code, r.stdout).toBe(0)
    expect((JSON.parse(r.stdout) as { file: string }).file).toBe(join(home, '.local/state/wt-outbound-guard/sess.jsonl'))
  }
  it('unset: falls back to <home>/.local/state/wt-outbound-guard', () => fallbackCase({}))
  it('empty string: falls back exactly like unset (||, not ??)', () => fallbackCase({ WT_OUTBOUND_GUARD_DIR: '' }))
  it('set: the named directory wins and the home is never read', () => {
    const dir = mkRoot('set-dir')
    writeFileSync(join(dir, 'sess.jsonl'), '')
    const cardsPath = join(dir, 'cards.json')
    writeFileSync(cardsPath, '[]')
    const r = run(['--cards', cardsPath, '--session', 'sess', '--json'], { WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code).toBe(0)
    expect((JSON.parse(r.stdout) as { file: string }).file).toBe(join(dir, 'sess.jsonl'))
  })
})

describe('wt-pilot-card-reconcile — the intake tolerance is measured against the clock', () => {
  const claimed = (claimedAt: string, extra: string[] = [], clock?: () => number) => {
    const dir = mkRoot('tolerance')
    const cardsPath = join(dir, 'cards.json')
    writeFileSync(cardsPath, JSON.stringify([{ cardId: 'card-555', list: 'InProgress', claimedAt }]))
    writeFileSync(join(dir, 'sess.jsonl'), '')
    return run(['--cards', cardsPath, '--session', 'sess', '--json', ...extra], { WT_OUTBOUND_GUARD_DIR: dir }, { clock })
  }
  it('flags at exactly the tolerance (5 min) and stays silent one millisecond under it', () => {
    expect(claimed(minutesAgo(5)).code).toBe(1)
    expect(claimed(new Date(NOW - 5 * 60_000 + 1).toISOString()).code).toBe(0)
  })
  it('honours --tolerance-min on both sides of its value', () => {
    expect(claimed(minutesAgo(10), ['--tolerance-min', '10']).code).toBe(1)
    expect(claimed(minutesAgo(10), ['--tolerance-min', '11']).code).toBe(0)
  })
  it('the same claim turns into a mismatch once the clock advances past the window', () => {
    const at = minutesAgo(1)
    expect(claimed(at).code).toBe(0)
    const later = claimed(at, [], () => NOW + 10 * 60_000)
    expect(later.code).toBe(1)
    expect((JSON.parse(later.stdout) as { mismatches: Array<{ claimedMinAgo: number }> }).mismatches[0]!.claimedMinAgo).toBe(11)
  })
  it('applies the symmetric tolerance to a live pilot naming no card', () => {
    const dir = mkRoot('pilot-tolerance')
    const cardsPath = join(dir, 'cards.json')
    writeFileSync(cardsPath, '[]')
    const spawn = (at: string) => JSON.stringify({ t: 'spawn', child: 'a1', childName: 'p1', name: 'p1', purpose: 'no card', at }) + '\n'
    writeFileSync(join(dir, 'sess.jsonl'), spawn(new Date(NOW - 5 * 60_000 + 1).toISOString()))
    expect(run(['--cards', cardsPath, '--session', 'sess', '--json'], { WT_OUTBOUND_GUARD_DIR: dir }).code).toBe(0)
    writeFileSync(join(dir, 'sess.jsonl'), spawn(minutesAgo(5)))
    const r = run(['--cards', cardsPath, '--session', 'sess', '--json'], { WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code).toBe(1)
    expect(JSON.parse(r.stdout).mismatches).toEqual([{ kind: 'live-pilot-no-claimed-card', pilotName: 'p1', purpose: 'no card', spawnedAt: minutesAgo(5), spawnedMinAgo: 5 }])
  })
})

describe('wt-pilot-card-reconcile — session selection and argv', () => {
  it('without --session reads the most recently modified journal and names it on stderr', () => {
    const dir = mkRoot('latest')
    const cardsPath = join(mkRoot('latest-cards'), 'cards.json')
    writeFileSync(cardsPath, '[]')
    writeFileSync(join(dir, 'old.jsonl'), '')
    writeFileSync(join(dir, 'new.jsonl'), '')
    writeFileSync(join(dir, 'newest.txt'), '')
    fs.utimesSync(join(dir, 'old.jsonl'), 1_000, 1_000)
    fs.utimesSync(join(dir, 'new.jsonl'), 2_000, 2_000)
    fs.utimesSync(join(dir, 'newest.txt'), 3_000, 3_000)
    const r = run(['--cards', cardsPath, '--json'], { WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code).toBe(0)
    expect(r.stderr).toBe(`No --session given; using most recent journal: ${join(dir, 'new.jsonl')}`)
    expect(JSON.parse(r.stdout).file).toBe(join(dir, 'new.jsonl'))
  })
  it('exits 2 on an empty registry directory and on a named session with no file', () => {
    const dir = mkRoot('empty-registry')
    const cardsPath = join(mkRoot('empty-cards'), 'cards.json')
    writeFileSync(cardsPath, '[]')
    expect(run(['--cards', cardsPath], { WT_OUTBOUND_GUARD_DIR: dir })).toEqual({ stdout: 'Registry directory is empty.', stderr: '', code: 2 })
    expect(run(['--cards', cardsPath, '--session', 'gone'], { WT_OUTBOUND_GUARD_DIR: dir })).toEqual({ stdout: `No registry file: ${join(dir, 'gone.jsonl')}`, stderr: '', code: 2 })
  })
  it('refuses an unknown flag with exit 2 and prints help with exit 0', () => {
    const dir = mkRoot('argv')
    const unknown = run(['--cards', 'x', '--bogus'], { WT_OUTBOUND_GUARD_DIR: dir })
    expect(unknown.code).toBe(2)
    expect(unknown.stderr).toBe("wt-pilot-card-reconcile: unknown flag '--bogus'")
    const help = run(['--help'], { WT_OUTBOUND_GUARD_DIR: dir })
    expect(help.code).toBe(0)
    expect(help.stdout.split('\n')[0]).toBe('wt-pilot-card-reconcile — compare cards reputedly taken against pilots actually')
  })
})
