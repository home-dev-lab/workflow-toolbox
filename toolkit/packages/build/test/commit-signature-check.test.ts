import * as fs from 'node:fs'
// @ts-expect-error Existing loader runs unchanged plugin entries with explicit host doubles.
import { pluginContext } from '../../../test-support/in-process-plugin.mjs'
import { inProcessCli } from './helpers/in-process-cli.mjs'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { checkSignatures } from '../../../../plugin/bin/lib/commit-signature-core.mjs'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const CLI = join(REPO_ROOT, 'plugin/bin/wt-check-commit-signatures.mjs')
const HOOK = join(REPO_ROOT, 'plugin/bin/wt-check-commit-signatures-hook.mjs')
const MANIFEST = join(REPO_ROOT, 'plugin/.claude-plugin/plugin.json')
const PILOT_TEMPLATE = join(REPO_ROOT, 'plugin/agent-templates/pilot.md')
const PILOT_LAUNCH = join(REPO_ROOT, 'plugin/launch-agents/agents/pilot.md')
const process = { platform: 'linux', execPath: '/virtual/node' }

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeTraceFile(tag: string) {
  const root = mkRoot(`${tag}-trace`)
  return join(root, 'git-trace.jsonl')
}

function mkRoot(tag: string) {
  const root = mkdtempSync(join(tmpdir(), `wt-commit-signatures-${tag}-`))
  roots.push(root)
  return root
}

const FAKE_GIT_SHIM = String.raw`#!/usr/bin/env node
const args = process.argv.slice(2)
const stripRepo = (argv) => argv[0] === '-C' ? argv.slice(2) : argv
const rest = stripRepo(args)
const out = (s) => process.stdout.write(String(s))
const err = (s) => process.stderr.write(String(s))
if (process.env.FAKE_GIT_NOT_REPO === '1' && rest[0] === 'rev-parse' && rest[1] === '--git-dir') {
  err('fatal: not a git repository')
  process.exit(128)
}
if (rest[0] === 'rev-parse' && rest[1] === '--git-dir') {
  out('.git\n')
  process.exit(0)
}
if (rest[0] === 'rev-parse' && rest[1] === 'HEAD') {
  out((process.env.FAKE_GIT_HEAD || 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa') + '\n')
  process.exit(0)
}
if (rest[0] === 'rev-parse' && rest[1] === '--symbolic-full-name' && rest[2] === '@{push}') {
  if (process.env.FAKE_GIT_PUSH_REF === undefined) process.exit(128)
  out(process.env.FAKE_GIT_PUSH_REF + '\n')
  process.exit(0)
}
if (rest[0] === 'rev-parse' && rest[1] === '--symbolic-full-name' && rest[2] === '@{upstream}') {
  if (process.env.FAKE_GIT_UPSTREAM_REF === undefined) process.exit(128)
  out(process.env.FAKE_GIT_UPSTREAM_REF + '\n')
  process.exit(0)
}
if (rest[0] === 'remote' && rest.length === 1) {
  out((process.env.FAKE_GIT_REMOTES || '') + '\n')
  process.exit(0)
}
if (rest[0] === 'symbolic-ref' && rest[1] === '--quiet' && rest[2] === '--short' && rest[3] === 'HEAD') {
  if (process.env.FAKE_GIT_BRANCH === undefined) process.exit(128)
  out(process.env.FAKE_GIT_BRANCH + '\n')
  process.exit(0)
}
if (rest[0] === 'config' && rest[1] === '--get' && rest[2] === '--bool' && rest[3] === 'commit.gpgsign') {
  if (process.env.FAKE_GIT_COMMIT_GPGSIGN === undefined) process.exit(1)
  out(process.env.FAKE_GIT_COMMIT_GPGSIGN + '\n')
  process.exit(0)
}
if (rest[0] === 'config' && rest[1] === '--get' && rest[2] === 'user.signingkey') {
  if (process.env.FAKE_GIT_SIGNINGKEY === undefined) process.exit(1)
  out(process.env.FAKE_GIT_SIGNINGKEY + '\n')
  process.exit(0)
}
if (rest[0] === 'log') {
  if (process.env.FAKE_GIT_TRACE) require('node:fs').appendFileSync(process.env.FAKE_GIT_TRACE, JSON.stringify(rest) + '\n')
  // macOS/Windows can open help elsewhere and return success with no captured output.
  const end = rest.indexOf('--end-of-options')
  const options = end < 0 ? rest : rest.slice(0, end)
  if (options.includes('--help') || options.includes('-h')) process.exit(0)
  if (process.env.FAKE_GIT_BAD_RANGE === '1') {
    err('fatal: bad revision range')
    process.exit(128)
  }
  out(process.env.FAKE_GIT_LOG || '')
  process.exit(0)
}
err('unexpected fake git args: ' + JSON.stringify(rest))
process.exit(99)
`

function makeFakeGitEnv(tag: string, vars: Record<string, string | undefined> = {}) {
  const root = mkRoot(tag)
  const bin = join(root, 'bin')
  const repo = join(root, 'repo')
  mkdirSync(bin, { recursive: true })
  mkdirSync(repo, { recursive: true })
  writeFileSync(join(bin, 'git'), FAKE_GIT_SHIM, { mode: 0o755 })
  writeFileSync(join(bin, 'git.cmd'), '@node "%~dp0git" %*\r\n')
  return {
    repo,
    env: {
      HOME: join(root, 'home'),
      CLAUDE_CONFIG_DIR: join(root, 'config'),
      ...vars,
    },
  }
}

function runCli(args: string[], env: NodeJS.ProcessEnv) {
  return executeEntry(CLI, args, env)
}

function fakeGit(args: string[], env: NodeJS.ProcessEnv) {
  expect(args[0]).toBe('-C')
  expect(typeof args[1]).toBe('string')
  return inProcessCli(pathToFileURL(join(env.HOME!, '..', 'bin/git')), {
    source: FAKE_GIT_SHIM, args, env, modules: { 'node:fs': fs },
  })
}

function executeEntry(entry: string, args: string[], env: NodeJS.ProcessEnv, input = ''): { status: number; stdout: string; stderr: string } {
  const context = pluginContext({ entry, args, env, input, cwd: join(env.HOME!, '..'), realFilesystem: true, fs })
  context.globals.console.error = (line: string) => context.process.stderr.write(line + '\n')
  context.cache.set(join(REPO_ROOT, 'plugin/bin/lib/host/signature-exception-io.mjs'), {
    signatureCommand: (command: string, argv: string[]) => {
      expect(command).toBe('git')
      return fakeGit(argv, env)
    },
  })
  context.spawn = (command: string, argv: string[], options: { encoding: string; timeout?: number }) => {
    if (command === 'git') {
      expect(options).toEqual(options.timeout === undefined ? { encoding: 'utf8' } : { encoding: 'utf8', timeout: 5000 })
      return fakeGit(argv, env)
    }
    expect(command).toBe('/virtual/node')
    expect(argv[0]).toBe(CLI)
    expect(options).toEqual({ encoding: 'utf8', timeout: 15000 })
    return executeEntry(CLI, argv.slice(1), env)
  }
  try { context.load(pathToFileURL(entry).href) }
  catch (error) {
    if (!(error && typeof error === 'object' && 'virtualExit' in error)) throw error
    context.process.exitCode = error.virtualExit
  }
  return { ...context.output, status: context.process.exitCode }
}

// The traced `git log` excludes only the target remote, and the range sits after `--end-of-options`.
function expectPublicScopedLog(trace: string) {
  const traced = readFileSync(trace, 'utf8')
  expect(traced).toContain('--remotes=public')
  const argv = JSON.parse(traced.trim()) as string[]
  expect(argv.slice(argv.indexOf('--end-of-options'))).toEqual(['--end-of-options', expect.stringContaining('public/main..'), '--'])
  expect(argv.slice(argv.indexOf('--not'), argv.indexOf('--end-of-options'))).toEqual(['--not', '--remotes=public', '--not'])
  // and never the unscoped form, which is what hid the 62
  expect(traced).not.toMatch(/"--remotes"(?!=)/)
}

function runHook(payload: unknown, env: NodeJS.ProcessEnv) {
  return executeEntry(HOOK, [], env, JSON.stringify(payload))
}

describe('commit-signature-core', () => {
  it('signing not configured + an unsigned commit in range → signingExpected:false and no offenders reported', () => {
    const report = checkSignatures({
      configLines: [],
      logLines: ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tN\tunsigned commit'],
    })
    expect(report.signingExpected).toBe(false)
    expect(report.offenders).toEqual([])
    expect(report.flagged).toBe(false)
  })

  it('signing configured + all G → silent outcome at the core', () => {
    const report = checkSignatures({
      configLines: ['commit.gpgsign=true'],
      logLines: ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tG\tgood commit'],
    })
    expect(report.signingExpected).toBe(true)
    expect(report.offenders).toEqual([])
    expect(report.flagged).toBe(false)
  })

  it('signing configured + one N among several G → exactly that one offender', () => {
    const report = checkSignatures({
      configLines: ['commit.gpgsign=true'],
      logLines: [
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tG\tgood 1',
        'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\tN\tunsigned',
        'cccccccccccccccccccccccccccccccccccccccc\tG\tgood 2',
      ],
    })
    expect(report.offenders).toEqual([
      { sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', status: 'N', subject: 'unsigned', meaning: 'no signature' },
    ])
  })

  it('B, E, and R are each preserved with their own letter and meaning', () => {
    const report = checkSignatures({
      configLines: ['commit.gpgsign=true'],
      logLines: [
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tB\tbad',
        'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\tE\terror',
        'cccccccccccccccccccccccccccccccccccccccc\tR\trevoked',
      ],
    })
    expect(report.offenders).toEqual([
      { sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', status: 'B', subject: 'bad', meaning: 'bad signature' },
      { sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', status: 'E', subject: 'error', meaning: 'signature check error' },
      { sha: 'cccccccccccccccccccccccccccccccccccccccc', status: 'R', subject: 'revoked', meaning: 'revoked signing key' },
    ])
  })

  it('user.signingkey set but commit.gpgsign absent → still signingExpected:true', () => {
    const report = checkSignatures({
      configLines: ['user.signingkey=ssh-ed25519 AAAA'],
      logLines: [],
    })
    expect(report.signingExpected).toBe(true)
  })

  it('malformed or empty git output does not throw', () => {
    expect(() =>
      checkSignatures({
        configLines: ['commit.gpgsign=true'],
        logLines: ['', 'not-tab-delimited'],
      }),
    ).not.toThrow()
    const report = checkSignatures({
      configLines: ['commit.gpgsign=true'],
      logLines: ['', 'not-tab-delimited'],
    })
    expect(report.offenders).toEqual([])
    expect(report.reasons).toHaveLength(1)
  })
})

describe.skipIf(process.platform === 'win32')('wt-check-commit-signatures.mjs option-like ranges [fake git is a script shim that bare spawnSync cannot execute on Windows]', () => {
  it.each(['--help', '-h', '--all', '--'])('refuses option-like range %s even when git help succeeds silently', (range) => {
    const trace = makeTraceFile('option-range')
    const { repo, env } = makeFakeGitEnv('option-range', {
      FAKE_GIT_COMMIT_GPGSIGN: 'true', FAKE_GIT_TRACE: trace,
    })
    const res = runCli(['--repo', repo, '--range', range], env)
    expect(res.status, `stdout: ${res.stdout} stderr: ${res.stderr}`).toBe(2)
    expect(res.stderr).toContain('--range must not start with "-"')
    expect(res.stdout).toBe('')
    expect(() => readFileSync(trace)).toThrow()
  })
})

describe.skipIf(process.platform === 'win32')('wt-check-commit-signatures.mjs [fake git is a script shim that bare spawnSync cannot execute on Windows]', () => {
  it('returns one structured document with unchanged human findings and separate revision arguments', () => {
    const trace = makeTraceFile('structured')
    const { repo, env } = makeFakeGitEnv('structured', {
      FAKE_GIT_COMMIT_GPGSIGN: 'true', FAKE_GIT_LOG: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tN\tunsigned\n',
      FAKE_GIT_TRACE: trace,
    })
    const text = runCli(['--repo', repo, '--range', 'HEAD'], env)
    const result = runCli(['--repo', repo, '--range', 'HEAD', '--range', '^' + 'b'.repeat(40), '--json'], env)
    expect(result.status).toBe(1)
    const parsed = JSON.parse(result.stdout)
    expect(parsed.text).toBe(text.stdout)
    expect(parsed.offenders).toEqual([{ sha: 'a'.repeat(40), status: 'N', subject: 'unsigned' }])
    const calls = readFileSync(trace, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[])
    expect(calls[1]?.slice(calls[1].indexOf('--end-of-options'))).toEqual(['--end-of-options', 'HEAD', '^' + 'b'.repeat(40), '--'])
  })
  it('signing not configured + unsigned HEAD → exit 0 and empty output', () => {
    const { repo, env } = makeFakeGitEnv('cli-silent-unsigned', {
      FAKE_GIT_LOG: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tN\tunsigned head\n',
    })
    const res = runCli(['--repo', repo], env)
    expect(res.status).toBe(0)
    expect(res.stdout).toBe('')
    expect(res.stderr).toBe('')
  })

  it('signing configured + all G → silent, exit 0', () => {
    const { repo, env } = makeFakeGitEnv('cli-silent-good', {
      FAKE_GIT_COMMIT_GPGSIGN: 'true',
      FAKE_GIT_LOG: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tG\tgood head\n',
    })
    const res = runCli(['--repo', repo], env)
    expect(res.status).toBe(0)
    expect(res.stdout).toBe('')
  })

})

describe.skipIf(process.platform === 'win32')('wt-check-commit-signatures.mjs finding letters [fake git shim]', () => {
  it('signing configured + one N among several G → exit 1 and exactly that finding, with one cause hint', () => {
    const { repo, env } = makeFakeGitEnv('cli-one-n', {
      FAKE_GIT_COMMIT_GPGSIGN: 'true',
      FAKE_GIT_LOG:
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tG\tgood 1\n' +
        'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\tN\tunsigned\n' +
        'cccccccccccccccccccccccccccccccccccccccc\tG\tgood 2\n',
      FAKE_GIT_HEAD: 'dddddddddddddddddddddddddddddddddddddddd',
    })
    const res = runCli(['--repo', repo, '--range', 'public/main..main'], env)
    expect(res.status).toBe(1)
    const lines = res.stdout.trim().split('\n')
    expect(lines.filter((line) => line.includes('Common cause:'))).toHaveLength(1)
    expect(res.stdout).toContain('bbbbbbb: N (no signature) — unsigned')
    expect(res.stdout).toContain('rebase the commits in public/main..main')
    expect(res.stdout).toContain('git rebase --exec')
  })

  it('B, E, and R surface with their letters instead of generic unsigned text', () => {
    const { repo, env } = makeFakeGitEnv('cli-letters', {
      FAKE_GIT_COMMIT_GPGSIGN: 'true',
      FAKE_GIT_LOG:
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tB\tbad\n' +
        'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\tE\terror\n' +
        'cccccccccccccccccccccccccccccccccccccccc\tR\trevoked\n',
      FAKE_GIT_HEAD: 'dddddddddddddddddddddddddddddddddddddddd',
    })
    const res = runCli(['--repo', repo, '--range', 'public/main..main'], env)
    expect(res.status).toBe(1)
    expect(res.stdout).toContain('aaaaaaa: B (bad signature)')
    expect(res.stdout).toContain('bbbbbbb: E (signature check error)')
    expect(res.stdout).toContain('ccccccc: R (revoked signing key)')
  })

})

describe.skipIf(process.platform === 'win32')('wt-check-commit-signatures.mjs unverifiable signatures [fake git shim]', () => {
  // ⚠ `E` is NOT `N`. `E` means git could not VERIFY the signature — commonly a signature made
  // with a key absent from this keyring, which is what a forge's web-flow key on a squash-merge
  // produces. Diagnosing it as "your signing key was unavailable or locked" sends the reader to
  // check their own key, which is fine, and then to amend a commit somebody else created.
  it('an E-only finding does not blame the local signing key', () => {
    const { repo, env } = makeFakeGitEnv('cli-e-cause', {
      FAKE_GIT_COMMIT_GPGSIGN: 'true',
      FAKE_GIT_LOG: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tE\tsquash merge from the forge\n',
      FAKE_GIT_HEAD: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    })
    const res = runCli(['--repo', repo], env)
    expect(res.status).toBe(1)
    expect(res.stdout).toContain('aaaaaaa: E (signature check error)')
    // The wrong diagnosis must be ABSENT, not merely accompanied by a better one.
    expect(res.stdout).not.toContain('unavailable, locked')
    expect(res.stdout).toMatch(/could not be VERIFIED|unknown to this keyring/i)
  })

  // ⚠ The remedy is the half that reaches outward. `git commit --amend` on a merge the forge
  // created and this clone has already fetched diverges from the remote. The rebase branch
  // already carries a published-history reservation; the single-HEAD branch carried none, which
  // is exactly the branch an E-on-HEAD finding takes.
  it('the single-HEAD remedy carries a published-history reservation', () => {
    const { repo, env } = makeFakeGitEnv('cli-e-remedy', {
      FAKE_GIT_COMMIT_GPGSIGN: 'true',
      FAKE_GIT_LOG: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tE\tsquash merge from the forge\n',
      FAKE_GIT_HEAD: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    })
    const res = runCli(['--repo', repo], env)
    expect(res.status).toBe(1)
    expect(res.stdout).toMatch(/already published|rewriting published history/i)
  })

})

describe.skipIf(process.platform === 'win32')('wt-check-commit-signatures.mjs unsigned causes [fake git shim]', () => {
  // ⚠ The population that must NOT change. One repo on this machine is deliberately unsigned —
  // 40 of its last 60 commits are `N` — so the existing wording describes a real majority
  // somewhere. Softening it globally would break a correct guard for people not in the room.
  it('an N finding keeps the signing-failure cause unchanged', () => {
    const { repo, env } = makeFakeGitEnv('cli-n-unchanged', {
      FAKE_GIT_COMMIT_GPGSIGN: 'true',
      FAKE_GIT_LOG: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tN\tunsigned head\n',
      FAKE_GIT_HEAD: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    })
    const res = runCli(['--repo', repo], env)
    expect(res.status).toBe(1)
    expect(res.stdout).toContain('unavailable, locked')
    expect(res.stdout).toContain('Fix: git commit --amend --no-edit -S')
  })

  // A mixed set still contains a genuinely unsigned commit, so the signing-failure cause is
  // correct for it. The E-specific line rides alongside rather than replacing it.
  it('a mixed N + E finding keeps the signing cause AND explains the E', () => {
    const { repo, env } = makeFakeGitEnv('cli-mixed', {
      FAKE_GIT_COMMIT_GPGSIGN: 'true',
      FAKE_GIT_LOG:
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tN\tunsigned\n' +
        'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\tE\tforge merge\n',
      FAKE_GIT_HEAD: 'cccccccccccccccccccccccccccccccccccccccc',
    })
    const res = runCli(['--repo', repo, '--range', 'public/main..main'], env)
    expect(res.status).toBe(1)
    expect(res.stdout).toContain('unavailable, locked')
    expect(res.stdout).toMatch(/could not be VERIFIED|unknown to this keyring/i)
  })

})

describe.skipIf(process.platform === 'win32')('wt-check-commit-signatures.mjs configuration and errors [fake git shim]', () => {
  it('user.signingkey set but commit.gpgsign absent still enforces the check', () => {
    const { repo, env } = makeFakeGitEnv('cli-signingkey', {
      FAKE_GIT_SIGNINGKEY: 'ssh-ed25519 AAAA',
      FAKE_GIT_LOG: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tN\tunsigned head\n',
      FAKE_GIT_HEAD: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    })
    const res = runCli(['--repo', repo], env)
    expect(res.status).toBe(1)
    expect(res.stdout).toContain('Fix: git commit --amend --no-edit -S')
  })

  it('bad range or not a git repo exits 2', () => {
    const badRange = makeFakeGitEnv('cli-bad-range', {
      FAKE_GIT_COMMIT_GPGSIGN: 'true',
      FAKE_GIT_BAD_RANGE: '1',
    })
    const badRangeRes = runCli(['--repo', badRange.repo, '--range', 'bad..range'], badRange.env)
    expect(badRangeRes.status).toBe(2)

    const notRepo = makeFakeGitEnv('cli-not-repo', {
      FAKE_GIT_NOT_REPO: '1',
    })
    const notRepoRes = runCli(['--repo', notRepo.repo], notRepo.env)
    expect(notRepoRes.status).toBe(2)
  })
})

describe.skipIf(process.platform === 'win32')('wt-check-commit-signatures-hook.mjs [fake git is a script shim that bare spawnSync cannot execute on Windows]', () => {
  it('does not run on a non-commit Bash command', () => {
    const { env } = makeFakeGitEnv('hook-non-commit')
    const res = runHook(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'git status' },
      },
      env,
    )
    expect(res.status).toBe(0)
    expect(res.stdout).toBe('')
  })

  it('stays silent when HEAD is signed or signing is not expected', () => {
    const signed = makeFakeGitEnv('hook-signed', {
      FAKE_GIT_COMMIT_GPGSIGN: 'true',
      FAKE_GIT_LOG: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tG\tsigned head\n',
    })
    const signedRes = runHook(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        cwd: signed.repo,
        tool_input: { command: 'git commit -m "x"' },
      },
      signed.env,
    )
    expect(signedRes.stdout).toBe('')

    const notExpected = makeFakeGitEnv('hook-not-expected', {
      FAKE_GIT_LOG: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tN\tunsigned head\n',
    })
    const notExpectedRes = runHook(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        cwd: notExpected.repo,
        tool_input: { command: 'git commit -m "x"' },
      },
      notExpected.env,
    )
    expect(notExpectedRes.stdout).toBe('')
  })

  it('emits hook output when a commit command leaves HEAD unsigned in a signing-required repo', () => {
    const { repo, env } = makeFakeGitEnv('hook-unsigned', {
      FAKE_GIT_COMMIT_GPGSIGN: 'true',
      FAKE_GIT_LOG: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tN\tunsigned head\n',
      FAKE_GIT_HEAD: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    })
    const res = runHook(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        cwd: repo,
        tool_input: { command: 'git commit -m "x"' },
      },
      env,
    )
    expect(res.status).toBe(0)
    const payload = JSON.parse(res.stdout)
    expect(payload.hookSpecificOutput.hookEventName).toBe('PostToolUse')
    expect(payload.hookSpecificOutput.additionalContext).toContain('COMMIT SIGNATURE PROBLEM')
    expect(payload.hookSpecificOutput.additionalContext).toContain('Fix: git commit --amend --no-edit -S')
  })

  it('never blocks and degrades to silence on git/CLI failure', () => {
    const { repo, env } = makeFakeGitEnv('hook-fail-open', {
      FAKE_GIT_NOT_REPO: '1',
    })
    const res = runHook(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        cwd: repo,
        tool_input: { command: 'git commit -m "x"' },
      },
      env,
    )
    expect(res.status).toBe(0)
    expect(res.stdout).toBe('')
  })

  it('excludes only the TARGET remote refs, never every remote-tracking ref', () => {
    // ⚠ A bare `--not --remotes` excludes whatever ANY tracking ref reaches. Measured on this
    // repository 2026-08-20: 43 such refs, of which 31 are leftovers from a deleted remote and
    // 11 belong to a never-pushed archive — only ONE is a push target. On a range that would
    // genuinely add 62 commits to the public remote, the bare form reported ZERO. A guard that
    // goes silent on exactly the commits it exists to inspect is worse than no guard.
    const trace = makeTraceFile('range-target-remote')
    const { repo, env } = makeFakeGitEnv('range-target-remote', {
      FAKE_GIT_BRANCH: 'main',
      FAKE_GIT_PUSH_REF: 'refs/remotes/public/main',
      FAKE_GIT_REMOTES: 'public\nmirror',
      FAKE_GIT_TRACE: trace,
    })
    const res = runHook(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        cwd: repo,
        tool_input: { command: 'git push public main' },
      },
      env,
    )
    expect(res.status).toBe(0)
    expectPublicScopedLog(trace)
  })

  it('derives the outgoing range from the branch upstream for git push with no explicit remote', () => {
    const trace = makeTraceFile('hook-range-upstream')
    const { repo, env } = makeFakeGitEnv('hook-range-upstream', {
      FAKE_GIT_BRANCH: 'main',
      FAKE_GIT_PUSH_REF: 'refs/remotes/origin/main',
      FAKE_GIT_TRACE: trace,
    })
    const res = runHook(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        cwd: repo,
        tool_input: { command: 'git push' },
      },
      env,
    )
    expect(res.status).toBe(0)
    expect(readFileSync(trace, 'utf8')).toContain('refs/remotes/origin/main..HEAD')
  })

  it('keeps no-ref signature inspection for an explicit slash-named remote', () => {
    const trace = makeTraceFile('hook-range-slash-remote')
    const { repo, env } = makeFakeGitEnv('hook-range-slash-remote', {
      FAKE_GIT_BRANCH: 'main',
      FAKE_GIT_PUSH_REF: 'refs/remotes/team/public/main',
      FAKE_GIT_TRACE: trace,
    })
    const res = runHook(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        cwd: repo,
        tool_input: { command: 'git push team/public' },
      },
      env,
    )
    expect(res.status).toBe(0)
    expect(readFileSync(trace, 'utf8')).toContain('refs/remotes/team/public/main..HEAD')
  })

  it('derives the outgoing range from the push command when the refspec names HEAD explicitly', () => {
    const trace = makeTraceFile('hook-range-explicit')
    const { repo, env } = makeFakeGitEnv('hook-range-explicit', {
      FAKE_GIT_BRANCH: 'release',
      FAKE_GIT_PUSH_REF: 'refs/remotes/origin/release',
      FAKE_GIT_TRACE: trace,
    })
    const res = runHook(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        cwd: repo,
        tool_input: { command: 'git push origin HEAD' },
      },
      env,
    )
    expect(res.status).toBe(0)
    expect(readFileSync(trace, 'utf8')).toContain('refs/remotes/origin/release..HEAD')
  })

  it('blocks a push before it starts when the derived outgoing range contains an unsigned commit', () => {
    const trace = makeTraceFile('hook-push-blocks')
    const { repo, env } = makeFakeGitEnv('hook-push-blocks', {
      FAKE_GIT_COMMIT_GPGSIGN: 'true',
      FAKE_GIT_BRANCH: 'main',
      FAKE_GIT_PUSH_REF: 'refs/remotes/origin/main',
      FAKE_GIT_LOG: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\tN\tunsigned outgoing\n',
      FAKE_GIT_HEAD: 'dddddddddddddddddddddddddddddddddddddddd',
      FAKE_GIT_TRACE: trace,
    })
    const res = runHook(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        cwd: repo,
        tool_input: { command: 'git push' },
      },
      env,
    )
    expect(res.status).toBe(0)
    const payload = JSON.parse(res.stdout)
    expect(payload.hookSpecificOutput.hookEventName).toBe('PreToolUse')
    expect(payload.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(payload.hookSpecificOutput.permissionDecisionReason).toContain('bbbbbbb: N (no signature)')
    expect(payload.hookSpecificOutput.permissionDecisionReason).toContain('before the network round-trip')
    expect(readFileSync(trace, 'utf8')).toContain('refs/remotes/origin/main..HEAD')
  })

  it('stays silent on a fully signed outgoing range and lets the push proceed', () => {
    const { repo, env } = makeFakeGitEnv('hook-push-signed', {
      FAKE_GIT_COMMIT_GPGSIGN: 'true',
      FAKE_GIT_BRANCH: 'main',
      FAKE_GIT_PUSH_REF: 'refs/remotes/origin/main',
      FAKE_GIT_LOG: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tG\tsigned outgoing\n',
    })
    const res = runHook(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        cwd: repo,
        tool_input: { command: 'git push' },
      },
      env,
    )
    expect(res.status).toBe(0)
    expect(res.stdout).toBe('')
  })
})

describe('commit-signature wiring and pilot definition-of-done', () => {
  it('registers the PreToolUse/Bash hook in plugin.json', () => {
    const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as {
      hooks?: Record<string, Array<{ matcher?: string; hooks?: Array<{ command?: string }> }>>
    }
    const group = (manifest.hooks?.PreToolUse ?? []).find((entry) =>
      (entry.hooks ?? []).some((hook) => (hook.command ?? '').includes('wt-check-commit-signatures-hook.mjs')),
    )
    expect(group).toBeTruthy()
    expect(group?.matcher).toBe('Bash')
  })

  it('registers the PostToolUse/Bash hook in plugin.json', () => {
    const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as {
      hooks?: Record<string, Array<{ matcher?: string; hooks?: Array<{ command?: string }> }>>
    }
    const group = (manifest.hooks?.PostToolUse ?? []).find((entry) =>
      (entry.hooks ?? []).some((hook) => (hook.command ?? '').includes('wt-check-commit-signatures-hook.mjs')),
    )
    expect(group).toBeTruthy()
    expect(group?.matcher).toBe('Bash')
  })

  it('adds the one-line signature verification instruction to both pilot definitions, byte-identically', () => {
    const template = readFileSync(PILOT_TEMPLATE, 'utf8')
    const launch = readFileSync(PILOT_LAUNCH, 'utf8')
    const needle = "After `git commit`, verify the new commit's signature with `git log -1 --format='%h %G? %s'` before calling the step done."
    expect(template).toContain(needle)
    expect(launch).toContain(needle)
    expect(template).toBe(launch)
  })
})
