import { consentHarvestFixture } from './helpers/consent-harvest-fixture.js'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const CLI = join(REPO_ROOT, 'plugin/bin/wt-lane-consent-check.mjs')
const HOOK = join(REPO_ROOT, 'plugin/bin/wt-lane-consent-check-hook.mjs')
const host = consentHarvestFixture()
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = host.fs
const { tmpdir } = host

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function mkRoot(tag: string): string {
  const root = mkdtempSync(join(tmpdir(), `wt-lane-consent-${tag}-`))
  roots.push(root)
  return root
}

function fixture(tag: string) {
  const root = mkRoot(tag)
  const project = join(root, 'project')
  const config = join(root, 'config')
  const home = join(root, 'home')
  mkdirSync(project, { recursive: true })
  mkdirSync(config, { recursive: true })
  mkdirSync(home, { recursive: true })
  return {
    project,
    config,
    env: { HOME: home, CLAUDE_CONFIG_DIR: config },
  }
}

function writeRule(dir: string, body: string) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'wt-delegation-ladder.md'), body)
}

function runCli(project: string, env: NodeJS.ProcessEnv) {
  return host.run(CLI, ['--project', project], env)
}

function runHook(project: string, env: NodeJS.ProcessEnv) {
  return host.run(HOOK, [], env, project, JSON.stringify({ hook_event_name: 'SessionStart', cwd: project }))
}

const DEFAULT_RULE = `# Delegation ladder

- A heavy implementation increment of one card -> the card's executor lane.

Heavy work is a standing default for delegation to a cheaper executor lane.
`

const NON_DEFAULT_RULE = `# Delegation ladder

Use an executor lane only when explicitly requested and separately consented.
`

// The exact shape of the missed real-world case: French, "par défaut" (accented, uppercase),
// nowhere near any of the old detector's English-only phrasing.
const FRENCH_DEFAULT_RULE = `# Ladder de délégation

Tout le reste descend en lane GPT par DÉFAUT, pas en repli.
`

// A rule that names the lane but only CONDITIONALLY ("only when explicitly requested"), in
// French this time — must stay silent, or the precision half of the fix is fake.
const FRENCH_NON_DEFAULT_RULE = `# Ladder de délégation

Utiliser une lane exécuteur seulement sur demande explicite et consentement séparé.
`

// Names the consent key literally (language-independent by construction) right next to a
// default cue — must match without relying on either language's phrasing.
const CONSENT_KEY_DEFAULT_RULE = `# Ladder

Every heavy increment goes through the lane by default; set WT_EXECUTOR_LANE_CONSENT to opt in.
`

describe('wt-lane-consent-check', () => {
  it('detects and names both sides when lane-default rules meet absent consent', () => {
    const f = fixture('mismatch')
    writeRule(join(f.config, 'rules'), DEFAULT_RULE)

    const res = runCli(f.project, f.env)

    expect(res.status).toBe(1)
    expect(res.stdout).toContain('DISAGREEMENT')
    expect(res.stdout).toContain(join(f.config, 'rules', 'wt-delegation-ladder.md'))
    expect(res.stdout).toContain(join(f.config, 'settings.json'))
    expect(res.stdout).toContain(join(f.project, '.claude', 'settings.local.json'))
    expect(res.stdout).not.toContain('"true"')
  })

  it('stays silent when a lane-default rule is present and account consent resolves true', () => {
    const f = fixture('consented')
    writeRule(join(f.config, 'rules'), DEFAULT_RULE)
    writeFileSync(join(f.config, 'settings.json'), JSON.stringify({ env: { WT_EXECUTOR_LANE_CONSENT: 'true' } }))

    const res = runCli(f.project, f.env)

    expect(res.status).toBe(0)
    expect((res.stdout ?? '').trim()).toBe('')
  })

  it('stays silent when no active rule declares the lane a default', () => {
    const f = fixture('ordinary')
    writeRule(join(f.config, 'rules'), NON_DEFAULT_RULE)

    const res = runCli(f.project, f.env)

    expect(res.status).toBe(0)
    expect((res.stdout ?? '').trim()).toBe('')
  })

  it('names a FRENCH rule that declares the lane a default — the reported real-world miss', () => {
    const f = fixture('french-mismatch')
    writeRule(join(f.config, 'rules'), FRENCH_DEFAULT_RULE)

    const res = runCli(f.project, f.env)

    expect(res.status).toBe(1)
    expect(res.stdout).toContain('DISAGREEMENT')
    expect(res.stdout).toContain(join(f.config, 'rules', 'wt-delegation-ladder.md'))
  })

  it('stays silent on a French rule that only mentions the lane conditionally', () => {
    const f = fixture('french-ordinary')
    writeRule(join(f.config, 'rules'), FRENCH_NON_DEFAULT_RULE)

    const res = runCli(f.project, f.env)

    expect(res.status).toBe(0)
    expect((res.stdout ?? '').trim()).toBe('')
  })

  it('names a rule that declares a default next to the literal consent key, language-independent', () => {
    const f = fixture('consent-key-mismatch')
    writeRule(join(f.config, 'rules'), CONSENT_KEY_DEFAULT_RULE)

    const res = runCli(f.project, f.env)

    expect(res.status).toBe(1)
    expect(res.stdout).toContain('DISAGREEMENT')
    expect(res.stdout).toContain(join(f.config, 'rules', 'wt-delegation-ladder.md'))
  })

  it('reports UNKNOWN on an unreadable or invalid settings link instead of folding it into absent', () => {
    const f = fixture('unknown')
    writeRule(join(f.config, 'rules'), DEFAULT_RULE)
    writeFileSync(join(f.config, 'settings.json'), '{ not-json')

    const res = runCli(f.project, f.env)

    expect(res.status).toBe(2)
    expect(res.stdout).toContain('UNKNOWN')
    expect(res.stdout).toContain(join(f.config, 'settings.json'))
  })

  it('surfaces the same mismatch at SessionStart through the hook wrapper', () => {
    const f = fixture('hook')
    writeRule(join(f.project, '.claude', 'rules'), DEFAULT_RULE)

    const res = runHook(f.project, f.env)

    expect(res.status).toBe(0)
    expect(res.stdout).toContain('hookSpecificOutput')
    expect(res.stdout).toContain('DISAGREEMENT')
  })
})

// ── Precision: a passing MENTION is not a declaration ─────────────────────
//
// The card this check exists for (#1833944282545784187) states precision and
// recall as EQUAL closure criteria, and for a specific reason: the complaint
// that opened it was not a missed file, it was that the files the finding
// NAMED carried weak evidence. A true verdict with weak evidence is worse
// than a missed verdict, because it teaches the reader to distrust a check
// that was right.
//
// The fixture below is reduced from the real false positive measured on
// 2026-08-04: machine-calibrations.md matched because "…by default" and
// "…executor lane…" both appeared somewhere in it, 1842 characters apart and
// about entirely unrelated subjects. The route that allowed that has been
// removed; this locks the property rather than that one file.
describe('rule-side precision', () => {
  it('two unrelated cues far apart do NOT count as declaring a lane default', () => {
    const f = fixture('far-apart')
    writeRule(
      join(f.config, 'rules'),
      [
        'Past ~80% of the weekly window, use the single-verifier form by default, and STATE IT.',
        'FILLER. '.repeat(220),
        'The spawn-depth pin matters: at 2 the executor lane dies, at 1 entire waves die.',
      ].join('\n'),
    )
    const res = runCli(f.project, f.env)
    expect(res.status).toBe(0)
    expect(res.stdout).toBe('')
  })

  it('the same two cues CLOSE together do count — proximity is the discriminator', () => {
    const f = fixture('close-together')
    writeRule(
      join(f.config, 'rules'),
      'Every heavy increment goes to the executor lane by default; that is the standing route.\n',
    )
    const res = runCli(f.project, f.env)
    expect(res.status).toBe(1)
    expect(res.stdout).toContain('DISAGREEMENT')
  })
})

it.each([undefined, '', '/fixture/explicit-check-config'])('checks the defaulted config directory %s', (override) => {
  const f = fixture('defaults'), config = override || join(f.env.HOME, '.claude')
  writeRule(join(config, 'rules'), DEFAULT_RULE)
  const result = host.run(CLI, ['--project', f.project], { HOME: f.env.HOME, CLAUDE_CONFIG_DIR: override })
  expect(result.status).toBe(1)
  expect(result.stdout).toContain(join(config, 'rules/wt-delegation-ladder.md'))
})

it('uses process cwd when --project is omitted, and isolates consecutive entries', () => {
  const f = fixture('cwd-default')
  writeRule(join(f.project, '.claude/rules'), DEFAULT_RULE)
  expect(host.run(CLI, [], f.env, f.project).status).toBe(1)
  expect(host.run(CLI, [], f.env, '/fixture').stdout).toBe('')
})
