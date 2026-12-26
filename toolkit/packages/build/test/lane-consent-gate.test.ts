// lane-consent-gate.test.ts — behaviour lock for the PreToolUse gate that ENFORCES the
// executor-lane consent switch at the moment a lane call is about to run
// (plugin/bin/wt-lane-consent-gate-hook.mjs, decision in plugin/bin/lib/lane-consent-gate-core.mjs).
//
// This is the mechanism the card is about: the switch existed (a read/write CLI) and its
// disagreement with the auto-loaded rules was already detected (a SessionStart advisory), but
// nothing actually consulted it AT THE POINT a lane call executes — `opencode-verifier` shells
// out unconditionally, and the pilot-wave skill's "check consent first" is prose a model can
// silently skip. This suite proves the three paths named on the card: ON (consented, silent),
// OFF (refused, denied), and BROKEN (unreadable/malformed settings, denied — fail CLOSED).

import { hookSandbox } from './helpers/hook-sandbox.js'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { posix, win32 } from 'node:path'
import { consentIntegrationFixture } from './helpers/consent-integration-fixture.js'

let sandbox = hookSandbox()
const { mkdirSync, writeFileSync } = {
  mkdirSync: (...args: Parameters<typeof sandbox.fs.mkdirSync>) => sandbox.fs.mkdirSync(...args),
  writeFileSync: (...args: Parameters<typeof sandbox.fs.writeFileSync>) => sandbox.fs.writeFileSync(...args),
}
type Decision = { silent: boolean; deny?: boolean; message?: string }
let coreLoader: ReturnType<typeof sandbox.run>['load'] | undefined
const core = (file: string) => {
  coreLoader ??= sandbox.run('wt-lane-consent-gate-hook.mjs', {}).load
  return coreLoader(join(REPO_ROOT, 'plugin/bin/lib', file))
}
const evaluateConsentGate = (payload: unknown, options?: unknown): Decision =>
  (core('lane-consent-gate-core.mjs').evaluateConsentGate as (p: unknown, o?: unknown) => Decision)(payload, options)
const resolveConsent = (project: string, env: unknown): { outcome: string } =>
  (core('lane-consent-check-core.mjs').resolveConsent as (p: string, e: unknown) => { outcome: string })(project, env)

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const HOOK = join(REPO_ROOT, 'plugin/bin/wt-lane-consent-gate-hook.mjs')
const process = { execPath: 'node' }

afterEach(() => {
  coreLoader = undefined
  sandbox = hookSandbox()
})

function fixture(tag: string) {
  const root = `/fixture/${tag}`
  const project = join(root, 'project')
  const config = join(root, 'config')
  const home = join(root, 'home')
  mkdirSync(project, { recursive: true })
  mkdirSync(config, { recursive: true })
  mkdirSync(home, { recursive: true })
  return {
    project,
    config,
    env: { HOME: home, CLAUDE_CONFIG_DIR: config, WT_LANE_HOST_STATE: join(root, 'state'), WT_LANE_FIXTURE_HOME: home },
  }
}

const LANE_COMMAND = 'opencode run --model openai/gpt-5.4 review < /dev/null'

function runHook(project: string, env: NodeJS.ProcessEnv, command: string) {
  return sandbox.run('wt-lane-consent-gate-hook.mjs', { tool_name: 'Bash', tool_input: { command }, cwd: project }, env)
}

const spawnSync = (_binary: string, _args: string[], options: { input: string; env: NodeJS.ProcessEnv; encoding: string }) =>
  sandbox.run('wt-lane-consent-gate-hook.mjs', JSON.parse(options.input), options.env)

it('loads the core graph once per test while reading each consent change', () => {
  const f = fixture('core-reuse')
  const run = vi.spyOn(sandbox, 'run')
  try {
    expect(resolveConsent(f.project, f.env).outcome).toBe('not_true')
    writeFileSync(join(f.config, 'settings.json'), JSON.stringify({ env: { WT_EXECUTOR_LANE_CONSENT: 'true' } }))
    expect(resolveConsent(f.project, f.env).outcome).toBe('true')
    const payload = { tool_input: { command: LANE_COMMAND }, cwd: f.project }
    const options = { resolveConsentImpl: resolveConsent, env: f.env }
    expect(evaluateConsentGate(payload, options).silent).toBe(true)
    writeFileSync(join(f.config, 'settings.json'), '{ not-json')
    expect(evaluateConsentGate(payload, options).deny).toBe(true)
    expect(run).toHaveBeenCalledTimes(1)
  } finally {
    run.mockRestore()
  }
})
it.each([['posix', posix], ['win32', win32]] as const)('refuses a non-repository before consent unless explicitly allowed (%s)', async (_name, paths) => {
  const f = consentIntegrationFixture(paths)
  const rejected = await f.run()
  expect(rejected.status).toBe(2)
  expect(rejected.stderr).toContain(`--dir is not inside a git work tree: ${f.project}`)
  expect(rejected.stderr).toContain(`git worktree add ${f.project}`)
  expect(f.calls.some(([name]) => name === 'inspect')).toBe(false)
  const allowed = await f.run(['--allow-no-git'])
  expect(allowed.status).toBe(1)
  expect(allowed.stderr).toContain('Refused:')
  expect(allowed.stderr).toContain('account has not opted in')
})
it('reaches the consent gate for a committed virtual git fixture', async () => {
  const f = consentIntegrationFixture()
  f.commit()
  const result = await f.run()
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Refused:')
})

describe('evaluateConsentGate (core decision)', () => {
  it('uses persisted plugin userConfig as the account consent source and remains split unless every level permits it', () => {
    const f = fixture('userconfig')
    const settings = join(f.config, 'settings.json')

    // Missing is the manifest default (false), never an implicit lane opt-in.
    expect(resolveConsent(f.project, f.env).outcome).toBe('not_true')

    writeFileSync(settings, JSON.stringify({ pluginConfigs: { 'workflow-toolbox@local': { options: { executor_lane_consent: false } } } }))
    expect(resolveConsent(f.project, f.env)).toMatchObject({ outcome: 'not_true', account: { source: 'userConfig' } })

    writeFileSync(settings, JSON.stringify({
      env: { WT_EXECUTOR_LANE_CONSENT: 'true' },
      pluginConfigs: { 'workflow-toolbox@local': { options: { executor_lane_consent: true } } },
    }))
    expect(resolveConsent(f.project, f.env).outcome).toBe('true')

    mkdirSync(join(f.project, '.claude'), { recursive: true })
    writeFileSync(join(f.project, '.claude', 'settings.local.json'), JSON.stringify({ env: { WT_EXECUTOR_LANE_CONSENT: 'false' } }))
    expect(resolveConsent(f.project, f.env).outcome).toBe('not_true')
  })

  it('is silent on a command that has nothing to do with the lane — resolveConsentImpl never called', () => {
    const result = evaluateConsentGate(
      { tool_input: { command: 'ls -la' } },
      {
        resolveConsentImpl: () => {
          throw new Error('resolveConsentImpl should not be called for unrelated commands')
        },
      },
    )
    expect(result.silent).toBe(true)
  })

  it('is silent on a command that only MENTIONS the lane, never invokes it', () => {
    const resolveConsentImpl = () => {
      throw new Error('resolveConsentImpl should not be called for non-invocations')
    }
    expect(
      evaluateConsentGate({ tool_input: { command: "echo 'opencode run x'" } }, { resolveConsentImpl }).silent,
    ).toBe(true)
    expect(
      evaluateConsentGate({ tool_input: { command: 'grep -rn opencode docs/' } }, { resolveConsentImpl }).silent,
    ).toBe(true)
  })

  it('is silent when a heredoc-written fixture contains a lane invocation mention', () => {
    const resolveConsentImpl = () => {
      throw new Error('resolveConsentImpl should not be called for heredoc data')
    }
    const command = `cat > fixture.ts <<'EOF'\nopencode run --model x\nEOF`
    expect(evaluateConsentGate({ tool_input: { command } }, { resolveConsentImpl }).silent).toBe(true)
  })

  it('still detects real lane invocations at command positions and through modifiers', () => {
    const resolveConsentImpl = () => ({
      outcome: 'not_true' as const,
      account: { state: 'missing', filePath: '/acct/settings.json' },
      project: { state: 'missing', filePath: '/proj/.claude/settings.local.json' },
    })
    const commands = [
      'opencode run --model x',
      'printf ready && opencode run --model x',
      'printf ready; opencode run --model x',
      'printf ready | opencode run --model x',
      'printf ready\nopencode run --model x',
      'printf $(opencode run --model x)',
      'timeout 10 opencode run --model x',
      'env X=1 opencode run --model x',
      'node /stable/scripts/wt-lane.mjs --dir /worktree --model x --brief /brief.md',
    ]
    for (const command of commands) {
      const result = evaluateConsentGate({ tool_input: { command } }, { resolveConsentImpl })
      expect(result.deny, command).toBe(true)
    }
  })

  it('does not treat a quoted launcher mention as an invocation', () => {
    expect(evaluateConsentGate({ tool_input: { command: "echo 'node /x/wt-lane.mjs --dir /x'" } }).silent).toBe(true)
  })

  // ── ON path ──────────────────────────────────────────────────────────────────────────────
  it('ON: a real lane call is silent (allowed) when consent resolves true', () => {
    const result = evaluateConsentGate(
      { tool_input: { command: LANE_COMMAND } },
      { resolveConsentImpl: () => ({ outcome: 'true', account: { state: 'true', filePath: 'x' }, project: { state: 'missing', filePath: 'y' } }) },
    )
    expect(result.silent).toBe(true)
    expect(result.deny).toBeUndefined()
  })

  // ── OFF path ─────────────────────────────────────────────────────────────────────────────
  it('OFF: a real lane call is DENIED, naming why, when the account never opted in', () => {
    const result = evaluateConsentGate(
      { tool_input: { command: LANE_COMMAND } },
      {
        resolveConsentImpl: () => ({
          outcome: 'not_true',
          account: { state: 'missing', filePath: '/acct/settings.json' },
          project: { state: 'missing', filePath: '/proj/.claude/settings.local.json' },
        }),
      },
    )
    expect(result.silent).toBe(false)
    expect(result.deny).toBe(true)
    expect(result.message).toContain('Refused:')
    expect(result.message).toContain('account has not opted in')
    expect(result.message).toContain('/acct/settings.json')
  })

  it('OFF: a real lane call is DENIED, naming the project narrowing, when the account allows but the project narrows', () => {
    const result = evaluateConsentGate(
      { tool_input: { command: LANE_COMMAND } },
      {
        resolveConsentImpl: () => ({
          outcome: 'not_true',
          account: { state: 'true', filePath: '/acct/settings.json' },
          project: { state: 'not_true', filePath: '/proj/.claude/settings.local.json' },
        }),
      },
    )
    expect(result.silent).toBe(false)
    expect(result.deny).toBe(true)
    expect(result.message).toContain('narrows the account ceiling')
    expect(result.message).toContain('/proj/.claude/settings.local.json')
  })

  // ── BROKEN path — fail CLOSED ───────────────────────────────────────────────────────────
  it('BROKEN: a real lane call is DENIED — never allowed — when the consent chain cannot be resolved', () => {
    const result = evaluateConsentGate(
      { tool_input: { command: LANE_COMMAND } },
      {
        resolveConsentImpl: () => ({
          outcome: 'unknown',
          account: { state: 'unknown', filePath: '/acct/settings.json' },
          project: { state: 'missing', filePath: '/proj/.claude/settings.local.json' },
        }),
      },
    )
    expect(result.silent).toBe(false)
    expect(result.deny).toBe(true)
    expect(result.message).toContain('could not be resolved')
    expect(result.message).toContain('fails CLOSED')
    expect(result.message).toContain('/acct/settings.json')
  })

  it('resolves the real consent chain end-to-end (no injected mock) across ON/OFF/BROKEN', () => {
    const f = fixture('e2e-core')

    // OFF: nothing set anywhere
    let result = evaluateConsentGate({ tool_input: { command: LANE_COMMAND }, cwd: f.project }, { resolveConsentImpl: resolveConsent, env: f.env })
    expect(result.deny).toBe(true)
    expect(result.message).toContain('account has not opted in')

    // ON: account consents
    writeFileSync(join(f.config, 'settings.json'), JSON.stringify({ env: { WT_EXECUTOR_LANE_CONSENT: 'true' } }))
    result = evaluateConsentGate({ tool_input: { command: LANE_COMMAND }, cwd: f.project }, { resolveConsentImpl: resolveConsent, env: f.env })
    expect(result.silent).toBe(true)

    // BROKEN: account settings become invalid JSON
    writeFileSync(join(f.config, 'settings.json'), '{ not-json')
    result = evaluateConsentGate({ tool_input: { command: LANE_COMMAND }, cwd: f.project }, { resolveConsentImpl: resolveConsent, env: f.env })
    expect(result.deny).toBe(true)
    expect(result.message).toContain('fails CLOSED')
  })
})

describe('wt-lane-consent-gate-hook.mjs (PreToolUse Bash wrapper)', () => {
  it('is silent and exits 0 on a non-lane command', () => {
    const f = fixture('hook-nonlane')
    const res = runHook(f.project, f.env, 'ls -la')
    expect(res.status).toBe(0)
    expect(`${res.stdout ?? ''}${res.stderr ?? ''}`).toBe('')
  })

  it('ON: is silent (allows) on a real lane call when the account has consented', () => {
    const f = fixture('hook-on')
    writeFileSync(join(f.config, 'settings.json'), JSON.stringify({ env: { WT_EXECUTOR_LANE_CONSENT: 'true' } }))
    const res = runHook(f.project, f.env, LANE_COMMAND)
    expect(res.status).toBe(0)
    expect((res.stdout ?? '').trim()).toBe('')
  })

  it('OFF: DENIES a real lane call when consent was never given, and names which level refused', () => {
    const f = fixture('hook-off')
    const res = runHook(f.project, f.env, LANE_COMMAND)
    expect(res.status).toBe(0)
    const parsed = JSON.parse(res.stdout || '{}')
    expect(parsed?.hookSpecificOutput?.permissionDecision).toBe('deny')
    expect(String(parsed?.hookSpecificOutput?.permissionDecisionReason ?? '')).toContain('Refused:')
    expect(String(parsed?.hookSpecificOutput?.permissionDecisionReason ?? '')).toContain('account has not opted in')
  })

  it('OFF: a project narrowing an allowing account is DENIED and named as the reason', () => {
    const f = fixture('hook-narrow')
    writeFileSync(join(f.config, 'settings.json'), JSON.stringify({ env: { WT_EXECUTOR_LANE_CONSENT: 'true' } }))
    mkdirSync(join(f.project, '.claude'), { recursive: true })
    writeFileSync(join(f.project, '.claude', 'settings.local.json'), JSON.stringify({ env: { WT_EXECUTOR_LANE_CONSENT: 'false' } }))
    const res = runHook(f.project, f.env, LANE_COMMAND)
    const parsed = JSON.parse(res.stdout || '{}')
    expect(parsed?.hookSpecificOutput?.permissionDecision).toBe('deny')
    expect(String(parsed?.hookSpecificOutput?.permissionDecisionReason ?? '')).toContain('narrows the account ceiling')
  })

  it('BROKEN: malformed account settings DENIES the call and says it fails CLOSED, never allows', () => {
    const f = fixture('hook-broken')
    writeFileSync(join(f.config, 'settings.json'), '{ not-json')
    const res = runHook(f.project, f.env, LANE_COMMAND)
    expect(res.status).toBe(0)
    const parsed = JSON.parse(res.stdout || '{}')
    expect(parsed?.hookSpecificOutput?.permissionDecision).toBe('deny')
    expect(String(parsed?.hookSpecificOutput?.permissionDecisionReason ?? '')).toContain('could not be resolved')
    expect(String(parsed?.hookSpecificOutput?.permissionDecisionReason ?? '')).toContain('fails CLOSED')
  })

  it('BROKEN: malformed PROJECT settings also DENIES (fail closed), even with a consenting account', () => {
    const f = fixture('hook-broken-project')
    writeFileSync(join(f.config, 'settings.json'), JSON.stringify({ env: { WT_EXECUTOR_LANE_CONSENT: 'true' } }))
    mkdirSync(join(f.project, '.claude'), { recursive: true })
    writeFileSync(join(f.project, '.claude', 'settings.local.json'), '{ not-json')
    const res = runHook(f.project, f.env, LANE_COMMAND)
    const parsed = JSON.parse(res.stdout || '{}')
    expect(parsed?.hookSpecificOutput?.permissionDecision).toBe('deny')
    expect(String(parsed?.hookSpecificOutput?.permissionDecisionReason ?? '')).toContain('fails CLOSED')
  })

  // The inverse of every OTHER guard's self-test: an internal error here must DENY, not allow.
  it('fails CLOSED (denies, never silently allows) when the entry path itself throws', () => {
    const f = fixture('hook-selftest')
    const res = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: LANE_COMMAND }, cwd: f.project }),
      encoding: 'utf8',
      env: { ...f.env, WT_LANE_CONSENT_GATE_SELF_TEST: 'wt-lane-consent-gate-hook.mjs' },
    })
    expect(res.status).toBe(0)
    const parsed = JSON.parse(res.stdout || '{}')
    expect(parsed?.hookSpecificOutput?.permissionDecision).toBe('deny')
    expect(String(parsed?.hookSpecificOutput?.permissionDecisionReason ?? '')).toContain('internal error')
    expect(res.stderr ?? '').toContain('FAILED CLOSED')
  })

  it('does not deny commands wrapping the lane phrase only inside quotes/comments (no false-deny under OFF)', () => {
    const f = fixture('hook-mention-only')
    const res = runHook(f.project, f.env, "echo 'opencode run x'")
    expect(res.status).toBe(0)
    expect((res.stdout ?? '').trim()).toBe('')
    const comment = runHook(f.project, f.env, '# opencode run x')
    expect(comment.status).toBe(0)
    expect((comment.stdout ?? '').trim()).toBe('')
  })
})
