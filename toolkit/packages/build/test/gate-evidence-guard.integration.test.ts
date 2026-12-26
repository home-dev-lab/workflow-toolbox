// Integration: these cases compare real Git index/worktree evidence through the hook and gate-runner entry points.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { requiredGateProblems } from '../../../../plugin/bin/lib/gate-evidence.mjs'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const HOOK = join(REPO_ROOT, 'plugin/bin/wt-gate-evidence-guard-hook.mjs')
const RELEASE_PUSH_HOOK = join(REPO_ROOT, 'plugin/bin/wt-release-push-evidence-guard-hook.mjs')
const RUN_GATE = join(REPO_ROOT, 'plugin/bin/wt-run-gate.mjs')
const HERMETIC = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
const made: string[] = []
const states = new Map<string, string>()
let toolUseSequence = 0

afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of made.splice(0)) rmSync(root, { recursive: true, force: true })
  states.clear()
})

function git(cwd: string, ...args: string[]) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...HERMETIC } })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

// Writes a blob without touching the worktree: the bytes go through a scratch file inside .git,
// so the index can carry a spelling the filesystem cannot hold (case-insensitive macOS/Windows).
function gitBlob(root: string, body: string) {
  const scratch = join(root, '.git', 'wt-fixture-blob')
  writeFileSync(scratch, body)
  const id = git(root, 'hash-object', '-w', '--', scratch).trim()
  rmSync(scratch, { force: true })
  return id
}

function write(root: string, file: string, body: string) {
  const target = join(root, file)
  mkdirSync(join(target, '..'), { recursive: true })
  writeFileSync(target, body)
}

function repo(withDeclaration = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wt-gate-evidence-')))
  made.push(root)
  const state = realpathSync(mkdtempSync(join(tmpdir(), `wt-gate-evidence-state-${basename(root)}-`)))
  made.push(state)
  states.set(root, state)
  git(root, 'init', '-q')
  write(root, '.claude/plugins/store/wt-secret-guard.json', JSON.stringify({ salt: 'fixture', detections: { entries: [] } }))
  if (withDeclaration) write(root, '.wt-gates.json', JSON.stringify({ gates: [{ name: 'test', command: 'pnpm test', cwd: 'toolkit' }], paths: ['plugin/', 'toolkit/'] }))
  write(root, 'plugin/thing.mjs', '// base\n')
  write(root, 'outside.txt', 'base\n')
  git(root, 'add', '.')
  git(root, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'base')
  return root
}

function env(root: string) {
  return {
    ...process.env,
    ...HERMETIC,
    CLAUDE_CONFIG_DIR: join(root, '.claude'),
    CLAUDE_PLUGIN_DATA: join(states.get(root)!, 'plugin-data'),
    XDG_STATE_HOME: states.get(root),
    WT_GUARD_JOURNAL_DIR: states.get(root),
    WT_GUARD_JOURNAL_NOW: '2026-09-06T01:00:00.000Z',
  }
}

function run(root: string, command = 'git commit -m x', extraEnv: NodeJS.ProcessEnv = {}, payload: Record<string, unknown> | string = {}) {
  const result = spawnSync(process.execPath, [HOOK], {
    cwd: root,
    encoding: 'utf8',
    env: { ...env(root), ...extraEnv },
    input: typeof payload === 'string' ? payload : JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: `release-push-${++toolUseSequence}`, cwd: root, tool_input: { command }, ...payload }),
  })
  if (result.stdout) expect(JSON.parse(result.stdout).hookSpecificOutput.hookEventName).toBe('PreToolUse')
  return { stdout: result.stdout, stderr: result.stderr, status: result.status }
}

function runReleasePush(root: string, command = 'git push public HEAD:main', extraEnv: NodeJS.ProcessEnv = {}, payload: Record<string, unknown> | string = {}) {
  const result = spawnSync(process.execPath, [RELEASE_PUSH_HOOK], {
    cwd: root,
    encoding: 'utf8',
    env: { ...env(root), ...extraEnv },
    input: typeof payload === 'string' ? payload : JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: `release-push-${++toolUseSequence}`, cwd: root, tool_input: { command }, ...payload }),
  })
  if (result.stdout) expect(JSON.parse(result.stdout).hookSpecificOutput.hookEventName).toBe('PreToolUse')
  return { stdout: result.stdout, stderr: result.stderr, status: result.status }
}

function record(root: string, exit = 0) {
  const result = spawnSync(process.execPath, [RUN_GATE, '--record', 'test', '--', process.execPath, '-e', `process.exit(${exit})`], {
    cwd: root,
    encoding: 'utf8',
    env: env(root),
  })
  expect(result.status).toBe(exit)
}

function configureReleaseRemote(root: string) {
  git(root, 'branch', '-M', 'main')
  git(root, 'remote', 'add', 'public', root)
  git(root, 'symbolic-ref', 'refs/remotes/public/HEAD', 'refs/remotes/public/main')
}

function recordFile(root: string) {
  const repoId = createHash('sha256').update(realpathSync.native(root)).digest('hex')
  return join(states.get(root)!, 'wt-gate-records', repoId, 'test.json')
}

  // Integration reason: the runner's real child exit and Git-backed record must be consumed by the hook.
  it('is silent for a fresh green record and records the wrapper exit and signature', () => {
    const root = repo()
    write(root, 'plugin/thing.mjs', '// changed\n')
    git(root, 'add', 'plugin/thing.mjs')
    record(root)
    expect(run(root).stdout).toBe('')
    expect(JSON.parse(readFileSync(recordFile(root), 'utf8'))).toMatchObject({ name: 'test', exit: 0, command: expect.stringContaining(process.execPath), tree: expect.any(String) })
  })

  // Integration reason: real index bytes must win over backdated worktree stat metadata.
  it('refuses staged bytes the gate never saw even when the restored worktree mtime is backdated', () => {
    const root = repo()
    write(root, 'plugin/thing.mjs', '// gated\n')
    git(root, 'add', 'plugin/thing.mjs')
    record(root)
    write(root, 'plugin/thing.mjs', '// staged\n')
    git(root, 'add', 'plugin/thing.mjs')
    write(root, 'plugin/thing.mjs', '// gated\n')
    const finished = Date.parse(JSON.parse(readFileSync(recordFile(root), 'utf8')).finishedAt)
    utimesSync(join(root, 'plugin/thing.mjs'), new Date(finished - 60_000), new Date(finished - 60_000))
    expect(run(root).stdout).toContain('test: STALE (signature differs or staged file changed after gate)')
  })

  // Integration reason per flag: Git's actual index flags can hide worktree differences from ordinary diff.
  it.each(['--skip-worktree', '--assume-unchanged'])('refuses an incomparable staged path marked %s', (flag) => {
    const root = repo()
    write(root, 'plugin/thing.mjs', '// gated\n')
    git(root, 'add', 'plugin/thing.mjs')
    record(root)
    write(root, 'plugin/thing.mjs', '// ungated index\n')
    git(root, 'add', 'plugin/thing.mjs')
    write(root, 'plugin/thing.mjs', '// gated\n')
    git(root, 'update-index', flag, '--', 'plugin/thing.mjs')
    expect(run(root).stdout).toContain('test: STALE (signature differs or staged file changed after gate)')
  })

  // Integration reason per variable: the real Git process must neutralize inherited pathspec controls.
  it.each(['GIT_LITERAL_PATHSPECS', 'GIT_ICASE_PATHSPECS'])('compares staged bytes under inherited %s=1', (variable) => {
    const root = repo()
    write(root, 'plugin/thing.mjs', '// gated\n')
    git(root, 'add', 'plugin/thing.mjs')
    record(root)
    write(root, 'plugin/thing.mjs', '// ungated index\n')
    git(root, 'add', 'plugin/thing.mjs')
    write(root, 'plugin/thing.mjs', '// gated\n')
    expect(run(root, 'git commit -m x', { [variable]: '1' }).stdout)
      .toContain('test: STALE (signature differs or staged file changed after gate)')
  })

  // Integration reason: only a real index can hold both case spellings on a case-insensitive filesystem.
  it('limits comparison to the exact staged spelling under inherited GIT_ICASE_PATHSPECS=1', () => {
    const root = repo()
    git(root, 'config', 'core.ignorecase', 'true')
    const upper = gitBlob(root, '// indexed upper\n')
    git(root, 'update-index', '--add', '--cacheinfo', `100644,${upper},plugin/THING.mjs`)
    git(root, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'upper')
    const lowerBytes = '// gated lower\n'
    write(root, 'plugin/thing.mjs', lowerBytes)
    const lower = gitBlob(root, lowerBytes)
    git(root, 'update-index', '--add', '--cacheinfo', `100644,${lower},plugin/thing.mjs`)
    expect(git(root, 'ls-files', '-s', '--', 'plugin/')).toContain(`100644 ${upper} 0\tplugin/THING.mjs`)
    expect(git(root, 'ls-files', '-s', '--', 'plugin/')).toContain(`100644 ${lower} 0\tplugin/thing.mjs`)
    expect(git(root, 'diff', '--cached', '--name-only').trim()).toBe('plugin/thing.mjs')
    record(root)
    const result = run(root, 'git commit -m x', { GIT_ICASE_PATHSPECS: '1' })
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toBe('')
  })

  // Integration reason: Git's stat cache must not treat a real future mtime as a byte difference.
  it('accepts unchanged staged bytes after a forward-dated touch', () => {
    const root = repo()
    write(root, 'plugin/thing.mjs', '// gated\n')
    git(root, 'add', 'plugin/thing.mjs')
    record(root)
    const finished = Date.parse(JSON.parse(readFileSync(recordFile(root), 'utf8')).finishedAt)
    utimesSync(join(root, 'plugin/thing.mjs'), new Date(finished + 60_000), new Date(finished + 60_000))
    expect(run(root).stdout).toBe('')
  })

  // Integration reason: real recorded-tree evidence must become stale after a worktree edit.
  it('still refuses a plain edit after the gate', () => {
    const root = repo()
    write(root, 'plugin/thing.mjs', '// gated\n')
    git(root, 'add', 'plugin/thing.mjs')
    record(root)
    write(root, 'plugin/thing.mjs', '// later edit\n')
    expect(run(root).stdout).toContain('test: STALE')
  })

  // Integration reason: Git index removal and retained on-disk bytes must keep the actual signature stable.
  it('accepts untracking a gated file kept on disk', () => {
    const root = repo()
    record(root)
    git(root, 'rm', '--cached', '-q', '--', 'plugin/thing.mjs')
    expect(run(root).stdout).toBe('')
  })

  // Integration reason: HEAD/index/worktree name collection must notice a restored real file.
  it('refuses a file deleted from index and disk before the gate and restored after it', () => {
    const root = repo()
    git(root, 'rm', '-q', '--', 'plugin/thing.mjs')
    record(root)
    write(root, 'plugin/thing.mjs', '// base\n')
    expect(run(root).stdout).toContain('test: STALE')
  })

  // Integration reason: native realpath/junction resolution must select the same persisted repository record.
  it('finds a gate record through a junction alias of the repository root', () => {
    const root = repo()
    record(root)
    const signature = JSON.parse(readFileSync(recordFile(root), 'utf8')).tree
    const aliasDir = mkdtempSync(join(tmpdir(), 'wt-gate-alias-'))
    made.push(aliasDir)
    const alias = join(aliasDir, 'repo-link')
    symlinkSync(root, alias, 'junction')
    try {
      expect(states.get(alias)).toBeUndefined()
      vi.stubEnv('WT_GUARD_JOURNAL_DIR', states.get(root)!)
      expect(requiredGateProblems(alias, { gates: [{ name: 'test' }] }, { signature })).toEqual([])
    } finally {
      rmSync(alias, { recursive: true, force: true })
      expect(existsSync(root)).toBe(true)
    }
  })

  // Integration reason: the real executable-bit difference exists only in Git's index.
  it.skipIf(process.platform === 'win32')('refuses an index-only mode change after the gate', () => {
    const root = repo()
    git(root, 'config', 'core.filemode', 'true')
    record(root)
    git(root, 'update-index', '--chmod=+x', '--', 'plugin/thing.mjs')
    expect(run(root).stdout).toContain('test: STALE')
  })

  // Integration reason: real Git configuration governs executable-bit comparison against the filesystem.
  it.skipIf(process.platform === 'win32')('honors core.filemode=false for an executable worktree file', () => {
    const root = repo()
    git(root, 'update-index', '--chmod=+x', '--', 'plugin/thing.mjs')
    git(root, 'config', 'core.filemode', 'false')
    chmodSync(join(root, 'plugin/thing.mjs'), 0o644)
    record(root)
    expect(run(root).stdout).toBe('')
  })

  // Integration reason: hook messages must follow the runner's actual missing/red/stale record transitions.
  it('warns with the exact remedy for missing, red, and stale evidence', () => {
    const root = repo()
    write(root, 'plugin/thing.mjs', '// changed\n')
    git(root, 'add', 'plugin/thing.mjs')
    const missing = run(root)
    expect(missing.stdout).toContain('test: MISSING')
    expect(JSON.parse(missing.stdout).hookSpecificOutput.additionalContext).toContain('node "${CLAUDE_PLUGIN_ROOT}/bin/wt-run-gate.mjs" --record test -- pnpm test')

    record(root, 7)
    expect(run(root).stdout).toContain('test: RED (exit 7)')

    record(root)
    write(root, 'plugin/thing.mjs', '// edited after gate\n')
    git(root, 'add', 'plugin/thing.mjs')
    expect(run(root).stdout).toContain('test: STALE')
  })

  // Integration reason: the actual journal file must retain the hook's inline and heredoc skip reasons.
  it('allows and journals the explicit trailer, including a heredoc message', () => {
    const root = repo()
    write(root, 'plugin/thing.mjs', '// changed\n')
    git(root, 'add', 'plugin/thing.mjs')
    expect(run(root, "git commit -m 'work\n\ngates: skipped — offline fixture'").stdout).toBe('')
    expect(run(root, "git commit -F - <<'MSG'\ngates: skipped — heredoc reason\nMSG").stdout).toBe('')
    const journal = readFileSync(join(states.get(root)!, readdirSync(states.get(root)!).find((file) => file.endsWith('.ndjson'))!), 'utf8')
    expect(journal).toContain('gate-evidence-skipped')
    expect(journal).toContain('heredoc reason')
  })

describe('wt-gate-evidence-guard-hook probation', () => {
  // Integration reason: a real failing child must persist its own status in the gate record.
  it('records a failing gate command exit code', () => {
    const root = repo()
    record(root, 9)
    expect(JSON.parse(readFileSync(recordFile(root), 'utf8'))).toMatchObject({ exit: 9, name: 'test', tree: expect.any(String) })
  })

})

describe('wt-release-push-evidence-guard-hook eligibility', () => {
  // Integration reason: the hook consumes a real exact-command allowance file at the shared state path.
  it('preserves eligibility, observe mode, fail-open, and exact-command overrides', () => {
    const root = repo()
    configureReleaseRemote(root)
    for (const payload of [{ tool_name: 'Read' }, { hook_event_name: 'PostToolUse' }, { tool_input: {} }]) {
      expect(runReleasePush(root, undefined, {}, payload).stdout).toBe('')
    }
    expect(runReleasePush(root, 'git status').stdout).toBe('')
    expect(runReleasePush(root, undefined, { WT_GUARD_MODE: 'observe' }).stdout).toBe('')
    const invalid = runReleasePush(root, undefined, {}, '{')
    expect(invalid).toMatchObject({ status: 0, stdout: '' })
    expect(invalid.stderr).toContain('FAILED OPEN')
    const stateDir = join(states.get(root)!, 'wt-main-guard')
    mkdirSync(stateDir, { recursive: true })
    const allowance = join(stateDir, 'allow-once.json')
    writeFileSync(allowance, JSON.stringify({ command: 'git push public HEAD:main', reason: 'fixture outage' }))
    expect(JSON.parse(runReleasePush(root, 'git push public "HEAD:main"').stdout).hookSpecificOutput.permissionDecision).toBe('deny')
    expect(existsSync(allowance)).toBe(true)
    expect(JSON.parse(runReleasePush(root).stdout).hookSpecificOutput.additionalContext).toContain('fixture outage')
  })

})

  // Integration reason: committing a real tree after recording must invalidate release evidence.
  it('refuses evidence that predates HEAD and names the stale gate and exact refresh command', () => {
    const root = repo()
    configureReleaseRemote(root)
    record(root)
    write(root, 'plugin/thing.mjs', '// release\n')
    git(root, 'add', 'plugin/thing.mjs')
    git(root, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'release')

    const output = JSON.parse(runReleasePush(root).stdout).hookSpecificOutput
    expect(output.permissionDecision).toBe('deny')
    expect(output.permissionDecisionReason).toContain('test: STALE')
    expect(output.permissionDecisionReason).toContain('(toolkit) node "${CLAUDE_PLUGIN_ROOT}/bin/wt-run-gate.mjs" --record test -- pnpm test')
    expect(output.permissionDecisionReason).toContain("Release branch 'main' was resolved from locally cached refs/remotes/public/HEAD")
    expect(output.permissionDecisionReason).toContain('git remote set-head public --auto')
  })

  // Integration reason: actual cached remote refs and recorded HEAD must agree through the hook entry point.
  it('allows evidence recorded for the exact pushed HEAD and traces the branch-resolution source', () => {
    const root = repo()
    configureReleaseRemote(root)
    record(root)
    const result = runReleasePush(root)
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain('gate evidence is fresh')
    expect(result.stdout).toContain("Release branch 'main' was resolved from locally cached refs/remotes/public/HEAD")
  })

  // Integration reason: successive hook processes must share, consume and remove the same allowance file.
  it('consumes the main-guard allow-once for the exact push once and prints its reason', () => {
    const root = repo()
    configureReleaseRemote(root)
    const command = 'git push public HEAD:main'
    const stateDir = join(states.get(root)!, 'wt-main-guard')
    mkdirSync(stateDir, { recursive: true })
    const allowOnce = join(stateDir, 'allow-once.json')
    writeFileSync(allowOnce, JSON.stringify({ command, reason: 'release owner accepted the outage' }))

    const allowed = runReleasePush(root, command)
    expect(allowed.stdout).toContain('release owner accepted the outage')
    expect(allowed.stdout).not.toContain('"deny"')
    expect(existsSync(allowOnce)).toBe(true)
    const spent = JSON.parse(runReleasePush(root, command).stdout).hookSpecificOutput
    expect(spent.permissionDecision).toBe('deny')
    expect(spent.permissionDecisionReason).toMatch(/already spent by tool call "release-push-\d+"/)
    expect(existsSync(allowOnce)).toBe(false)
  })

  // Integration reason: Git's actual upstream configuration determines implicit push destinations.
  it('resolves bare refs and a no-ref push through git tracking configuration', () => {
    const root = repo()
    configureReleaseRemote(root)
    git(root, 'update-ref', 'refs/remotes/public/main', 'HEAD')
    git(root, 'branch', '--set-upstream-to=public/main')
    record(root)

    for (const command of ['git push public main', 'git push']) {
      const result = runReleasePush(root, command)
      expect(result.status).toBe(0)
      expect(result.stderr).toBe('')
      expect(result.stdout).toContain('gate evidence is fresh')
    }
  })

  // Integration reason: the launched hook must fall back from real absent remote refs to its explicit option.
  it('uses the configured release branch when the remote default is unavailable', () => {
    const root = repo()
    git(root, 'remote', 'add', 'public', root)
    record(root)
    const result = runReleasePush(root, 'git push public HEAD:stable', { WT_RELEASE_BRANCH: 'stable' })
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain("Release branch 'stable' was resolved from workflow-toolbox release_branch option")
  })

  // Integration reason: writing the rendered allowance JSON back to its real path must not authorize a placeholder.
  it('requires a non-empty allow-once reason and prints valid JSON at the resolved state path', () => {
    const root = repo()
    configureReleaseRemote(root)
    const command = 'git push public "HEAD:main"'
    const stateDir = join(states.get(root)!, 'wt-main-guard')
    mkdirSync(stateDir, { recursive: true })
    const allowOnce = join(stateDir, 'allow-once.json')
    writeFileSync(allowOnce, JSON.stringify({ command, reason: '  ' }))

    const output = JSON.parse(runReleasePush(root, command).stdout).hookSpecificOutput
    expect(output.permissionDecision).toBe('deny')
    expect(existsSync(allowOnce)).toBe(true)
    expect(output.permissionDecisionReason).toContain(allowOnce)
    const rendered = output.permissionDecisionReason.match(/write (\{.*\}) to /)?.[1]
    expect(JSON.parse(rendered!)).toEqual({ command, reason: '<why>' })
    expect(output.permissionDecisionReason).toContain('its "reason" is empty')

    writeFileSync(allowOnce, rendered!)
    const copied = JSON.parse(runReleasePush(root, command).stdout).hookSpecificOutput
    expect(copied.permissionDecision).toBe('deny')
    expect(copied.permissionDecisionReason).toContain('placeholder')
  })

  // Integration reason: the real hook must reject an on-disk legacy record produced from the runner's record.
  it('explains that version-1 records predate version 2 and gives the refresh command', () => {
    const root = repo()
    configureReleaseRemote(root)
    record(root)
    const file = recordFile(root)
    const old = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, JSON.stringify({ ...old, version: 1 }))

    const reason = JSON.parse(runReleasePush(root).stdout).hookSpecificOutput.permissionDecisionReason
    expect(reason).toContain('records predate version 2 — refresh:')
    expect(reason).toContain('wt-run-gate.mjs" --record test')
  })

  // Integration reason: two independent hook processes must read the same real declaration file.
  it('uses the declaration as the one required-gate list shared with the commit guard', () => {
    const root = repo(false)
    configureReleaseRemote(root)
    write(root, '.wt-gates.json', JSON.stringify({
      gates: [
        { name: 'test', command: 'pnpm test', cwd: 'toolkit' },
        { name: 'typecheck', command: 'pnpm typecheck', cwd: 'toolkit' },
      ],
      paths: ['plugin/', 'toolkit/'],
    }))
    write(root, 'plugin/thing.mjs', '// staged\n')
    git(root, 'add', '.wt-gates.json', 'plugin/thing.mjs')

    expect(run(root).stdout).toContain('typecheck: MISSING')
    expect(runReleasePush(root).stdout).toContain('typecheck: MISSING')
  })
