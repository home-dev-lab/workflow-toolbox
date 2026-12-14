// Hermetic real-git selftests: the guard's evidence is the index and tree, not a mocked diff.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { requiredGateProblems } from '../../../../plugin/bin/lib/gate-evidence.mjs'
import { gateEvidenceUnit } from './helpers/gate-evidence-unit.js'

describe('gate record decisions without git or machine state', () => {
  const gate = { name: 'test' }
  const green = { version: 2, exit: 0, tree: 'tree', head: 'commit', dirty: false }
  it.each([
    [null, 'MISSING'],
    [{ ...green, exit: 7 }, 'RED (exit 7)'],
    [{ ...green, version: 1 }, 'STALE (record predates version 2)'],
    [{ ...green, head: 'other' }, 'STALE (recorded tree does not match pushed commit)'],
    [{ ...green, dirty: true }, 'STALE (recorded tree does not match pushed commit)'],
  ])('classifies pushed record %j', (record, status) => {
    const unit = gateEvidenceUnit(record)
    expect(unit.problems('/selected', { gates: [gate] }, { pushedCommit: 'commit' })).toEqual([{ gate, status }])
    expect(unit.reads).toHaveLength(1)
  })
  it('accepts the exact clean pushed commit without querying the index', () => {
    expect(gateEvidenceUnit(green).problems('/selected', { gates: [gate] }, { pushedCommit: 'commit' })).toEqual([])
  })
  it('accepts an equal tree with no staged paths', () => {
    expect(gateEvidenceUnit(green).problems('/selected', { gates: [gate] }, { signature: 'tree' })).toEqual([])
  })
  it('refuses a different tree even with no staged paths', () => {
    expect(gateEvidenceUnit(green).problems('/selected', { gates: [gate] }, { signature: 'other' }))
      .toEqual([{ gate, status: 'STALE (signature differs or staged file changed after gate)' }])
  })
})

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const HOOK = join(REPO_ROOT, 'plugin/bin/wt-gate-evidence-guard-hook.mjs')
const RELEASE_PUSH_HOOK = join(REPO_ROOT, 'plugin/bin/wt-release-push-evidence-guard-hook.mjs')
const RUN_GATE = join(REPO_ROOT, 'plugin/bin/wt-run-gate.mjs')
const PLUGIN_MANIFEST = join(REPO_ROOT, 'plugin/.claude-plugin/plugin.json')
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

  it('is silent without a declaration or when staged files are outside declared paths', () => {
    const undeclared = repo(false)
    write(undeclared, 'plugin/thing.mjs', '// changed\n')
    git(undeclared, 'add', 'plugin/thing.mjs')
    expect(run(undeclared).stdout).toBe('')

    const outside = repo()
    write(outside, 'outside.txt', 'changed\n')
    git(outside, 'add', 'outside.txt')
    expect(run(outside).stdout).toBe('')
  })

  it('is silent for a fresh green record and records the wrapper exit and signature', () => {
    const root = repo()
    write(root, 'plugin/thing.mjs', '// changed\n')
    git(root, 'add', 'plugin/thing.mjs')
    record(root)
    expect(run(root).stdout).toBe('')
    expect(JSON.parse(readFileSync(recordFile(root), 'utf8'))).toMatchObject({ name: 'test', exit: 0, command: expect.stringContaining(process.execPath), tree: expect.any(String) })
  })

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

  it('accepts unchanged staged bytes after a forward-dated touch', () => {
    const root = repo()
    write(root, 'plugin/thing.mjs', '// gated\n')
    git(root, 'add', 'plugin/thing.mjs')
    record(root)
    const finished = Date.parse(JSON.parse(readFileSync(recordFile(root), 'utf8')).finishedAt)
    utimesSync(join(root, 'plugin/thing.mjs'), new Date(finished + 60_000), new Date(finished + 60_000))
    expect(run(root).stdout).toBe('')
  })

  it('still refuses a plain edit after the gate', () => {
    const root = repo()
    write(root, 'plugin/thing.mjs', '// gated\n')
    git(root, 'add', 'plugin/thing.mjs')
    record(root)
    write(root, 'plugin/thing.mjs', '// later edit\n')
    expect(run(root).stdout).toContain('test: STALE')
  })

  it('accepts untracking a gated file kept on disk', () => {
    const root = repo()
    record(root)
    git(root, 'rm', '--cached', '-q', '--', 'plugin/thing.mjs')
    expect(run(root).stdout).toBe('')
  })

  it('refuses a file deleted from index and disk before the gate and restored after it', () => {
    const root = repo()
    git(root, 'rm', '-q', '--', 'plugin/thing.mjs')
    record(root)
    write(root, 'plugin/thing.mjs', '// base\n')
    expect(run(root).stdout).toContain('test: STALE')
  })

  it('accepts an unchanged staged set with over 40,000 characters of literal pathspecs in batches', () => {
    const root = '/selected'
    const paths = Array.from({ length: 600 }, (_, index) => `plugin/${String(index).padStart(4, '0')}-${'long-filename-'.repeat(5)}.mjs`)
    expect(paths.map((file) => `:(literal)${file}`).join('').length).toBeGreaterThan(40_000)
    const signature = 'gated-tree'
    const calls: string[][] = []
    const unit = gateEvidenceUnit({ version: 2, exit: 0, tree: signature })
    const problems = unit.problems(root, { gates: [{ name: 'test' }] }, {
      signature,
      paths,
      gitRunner: (cwd: string, args: string[], options: { env: Record<string, string> }) => {
        expect(cwd).toBe('/selected')
        expect(options).toEqual({ env: {} })
        const batch = Math.floor(calls.length / 2)
        const prefix = calls.length % 2 === 0 ? ['ls-files', '-v', '-z'] : ['diff', '--no-ext-diff', '--no-textconv', '--binary']
        expect(args).toEqual([...prefix, '--', ...paths.slice(batch * 100, (batch + 1) * 100).map((file) => `:(literal)${file}`)])
        calls.push(args)
        return args[0] === 'ls-files' ? paths.slice(batch * 100, (batch + 1) * 100).map((file) => `H ${file}\0`).join('') : ''
      },
    })
    expect(problems).toEqual([])
    expect(calls.length).toBeGreaterThan(1)
    expect(calls.every((args) => args.slice(args.indexOf('--') + 1).length <= 100)).toBe(true)
    expect(calls).toHaveLength(12)
  })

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

  it.skipIf(process.platform === 'win32')('refuses an index-only mode change after the gate', () => {
    const root = repo()
    git(root, 'config', 'core.filemode', 'true')
    record(root)
    git(root, 'update-index', '--chmod=+x', '--', 'plugin/thing.mjs')
    expect(run(root).stdout).toContain('test: STALE')
  })

  it.skipIf(process.platform === 'win32')('honors core.filemode=false for an executable worktree file', () => {
    const root = repo()
    git(root, 'update-index', '--chmod=+x', '--', 'plugin/thing.mjs')
    git(root, 'config', 'core.filemode', 'false')
    chmodSync(join(root, 'plugin/thing.mjs'), 0o644)
    record(root)
    expect(run(root).stdout).toBe('')
  })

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
  it('refuses on the twentieth firing and ignores prose heredocs mentioning git commit', () => {
    const root = repo()
    write(root, 'plugin/thing.mjs', '// changed\n')
    git(root, 'add', 'plugin/thing.mjs')
    for (let i = 0; i < 19; i++) {
      const output = JSON.parse(run(root).stdout).hookSpecificOutput
      expect(output.additionalContext).toContain(`Probation: ${19 - i} firing(s) remain before refusal.`)
      expect(output.permissionDecision).toBeUndefined()
    }
    expect(JSON.parse(run(root).stdout).hookSpecificOutput.permissionDecision).toBe('deny')
    expect(JSON.parse(run(root).stdout).hookSpecificOutput.permissionDecision).toBe('deny')
    const journal = readFileSync(join(states.get(root)!, '2026-W36.ndjson'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    expect(journal).toHaveLength(21)
    expect(journal.slice(0, 19).every((event) => event.decision === 'warned' && event.class === 'gate-evidence-missing')).toBe(true)
    expect(journal.slice(19).every((event) => event.decision === 'blocked' && event.class === 'gate-evidence-missing')).toBe(true)
    expect(run(root, "cat <<'EOF'\ngit commit -m x\nEOF").stdout).toBe('')
  })

  it('records a failing gate command exit code', () => {
    const root = repo()
    record(root, 9)
    expect(JSON.parse(readFileSync(recordFile(root), 'utf8'))).toMatchObject({ exit: 9, name: 'test', tree: expect.any(String) })
  })

})

describe('wt-gate-evidence-guard-hook seeded denial', () => {
  it('emits a schema-valid denial from isolated seeded probation state', () => {
    const root = repo()
    write(root, 'plugin/thing.mjs', '// changed\n')
    git(root, 'add', 'plugin/thing.mjs')
    const entry = { guard: 'wt-gate-evidence-guard-hook.mjs', decision: 'warned', class: 'gate-evidence-missing', origin: 'test' }
    writeFileSync(join(states.get(root)!, '2026-W36.ndjson'), Array.from({ length: 19 }, () => JSON.stringify(entry)).join('\n') + '\n')
    const result = run(root)
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    const output = JSON.parse(result.stdout).hookSpecificOutput
    expect(output.permissionDecision).toBe('deny')
    expect(output.permissionDecisionReason).toContain('test: MISSING')
  })

})

describe('wt-gate-evidence-guard-hook eligibility', () => {
  it('preserves no-stage and merge exemptions, eligibility, observe mode and fail-open', () => {
    const root = repo()
    expect(run(root).stdout).toBe('')
    write(root, 'plugin/thing.mjs', '// changed\n')
    git(root, 'add', 'plugin/thing.mjs')
    for (const payload of [{ tool_name: 'Read' }, { hook_event_name: 'PostToolUse' }, { agent_id: 'child' }, { tool_input: {} }]) {
      expect(run(root, undefined, {}, payload).stdout).toBe('')
    }
    expect(run(root, 'git status').stdout).toBe('')
    expect(run(root, undefined, { WT_GUARD_MODE: 'observe' }).stdout).toBe('')
    const invalid = run(root, undefined, {}, '{')
    expect(invalid).toMatchObject({ status: 0, stdout: '' })
    expect(invalid.stderr).toContain('FAILED OPEN')
    write(root, '.git/MERGE_HEAD', git(root, 'rev-parse', 'HEAD'))
    expect(run(root).stdout).toBe('')
  })
})

describe('wt-release-push-evidence-guard-hook', () => {
  it('allows a release push without a gate declaration', () => {
    const root = repo(false)
    configureReleaseRemote(root)
    const output = JSON.parse(runReleasePush(root).stdout).hookSpecificOutput
    expect(output.additionalContext).toContain('no .wt-gates.json declaration')
    expect(output.permissionDecision).toBeUndefined()
  })

})

describe('wt-release-push-evidence-guard-hook unresolved branches', () => {
  it.each(['git push', 'git push public HEAD:feature', 'git push public missing-object:main'])('warns once for unresolved push %s', (command) => {
    const root = repo()
    git(root, 'remote', 'add', 'public', root)
    const output = JSON.parse(runReleasePush(root, command, { WT_RELEASE_BRANCH: '' }).stdout).hookSpecificOutput
    expect(output.additionalContext).toContain('Could not resolve the release branch')
    expect(output.permissionDecision).toBeUndefined()
    expect(runReleasePush(root, command, { WT_RELEASE_BRANCH: '' }).stdout).toBe('')
  })

})

describe('wt-release-push-evidence-guard-hook literal fallback', () => {
  it.each(['main', 'master'])('uses literal %s fallback and refuses missing/red evidence without a skipped-trailer exemption', (branch) => {
    const root = repo()
    git(root, 'remote', 'add', 'public', root)
    const command = `git push public HEAD:${branch}`
    const missing = JSON.parse(runReleasePush(root, command, { WT_RELEASE_BRANCH: '' }).stdout).hookSpecificOutput
    expect(missing.permissionDecision).toBe('deny')
    expect(missing.permissionDecisionReason).toContain('literal main/master fallback')
    expect(missing.permissionDecisionReason).toContain('test: MISSING')
    expect(missing.permissionDecisionReason).toContain('does not accept a gates: skipped trailer')
    record(root, 7)
    const red = JSON.parse(runReleasePush(root, command, { WT_RELEASE_BRANCH: '' }).stdout).hookSpecificOutput
    expect(red.permissionDecision).toBe('deny')
    expect(red.permissionDecisionReason).toContain('test: RED (exit 7)')
  })

})

describe('wt-release-push-evidence-guard-hook eligibility', () => {
  it.each(['git push public HEAD:main', 'git push public --delete main', 'git push public --all', 'git status && git push public HEAD:main'])(
    'delivers delegate refusals for %s and records muted refusals as silent', (command) => {
      const root = repo()
      configureReleaseRemote(root)
      const denied = runReleasePush(root, command, {}, { agent_id: 'child' })
      expect(denied.status).toBe(0)
      expect(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
      expect(runReleasePush(root, command, { WT_GUARD_MODE: 'observe' }, { agent_id: 'child' }).stdout).toBe('')
      const journalFile = readdirSync(states.get(root)!).find((file) => file.endsWith('.ndjson'))!
      const entries = readFileSync(join(states.get(root)!, journalFile), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
      expect(entries.map((entry) => entry.decision)).toEqual(['blocked', 'silent'])
    },
  )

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

  it('is silent for a push to a non-release ref', () => {
    const root = repo()
    configureReleaseRemote(root)
    const result = runReleasePush(root, 'git push public HEAD:develop')
    expect(result).toMatchObject({ status: 0, stderr: '', stdout: '' })
  })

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

  it('uses the configured release branch when the remote default is unavailable', () => {
    const root = repo()
    git(root, 'remote', 'add', 'public', root)
    record(root)
    const result = runReleasePush(root, 'git push public HEAD:stable', { WT_RELEASE_BRANCH: 'stable' })
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain("Release branch 'stable' was resolved from workflow-toolbox release_branch option")
  })

  it.each(['-u', '--set-upstream', '--force-if-includes'])('recognizes the corrected %s flag form', (flag) => {
    const root = repo()
    configureReleaseRemote(root)
    const result = runReleasePush(root, `git push ${flag} public HEAD:main`)
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
  })

  it.each([
    'git push --repo public HEAD:main',
    'git push --repo=public HEAD:main',
    'git push --signed public HEAD:main',
  ])('does not lose the remote or refspec for option-bearing form %s', (command) => {
    const root = repo()
    configureReleaseRemote(root)
    const output = JSON.parse(runReleasePush(root, command).stdout).hookSpecificOutput
    expect(output.permissionDecision).toBe('deny')
    expect(output.permissionDecisionReason).toContain('test: MISSING')
  })

  it.each([
    ['git push public --all', '--all'],
    ['git push public --mirror', '--mirror'],
    ['git push public :', "matching refspec ':'"],
    ['git push public refs/heads/*:refs/heads/*', 'wildcard refspec'],
  ])('refuses release-capable non-literal form %s', (command, form) => {
    const root = repo()
    configureReleaseRemote(root)
    const output = JSON.parse(runReleasePush(root, command).stdout).hookSpecificOutput
    expect(output.permissionDecision).toBe('deny')
    expect(output.permissionDecisionReason).toContain(form)
    expect(output.permissionDecisionReason).toContain("release branch 'main'")
  })

  it.each([';', '&&', '||', '|', '\n'])('refuses a release push sharing a command across %s', (separator) => {
    const root = repo()
    configureReleaseRemote(root)
    const output = JSON.parse(runReleasePush(root, `true ${separator} git push public HEAD:main`).stdout).hookSpecificOutput
    expect(output.permissionDecision).toBe('deny')
    expect(output.permissionDecisionReason).toContain('must be the whole Bash command')
  })

  it('does not treat a quoted separator as a second shell segment', () => {
    const root = repo()
    configureReleaseRemote(root)
    const result = runReleasePush(root, 'git push public "HEAD:feature;one"')
    expect(result).toMatchObject({ status: 0, stderr: '', stdout: '' })
  })

  it.each(['git push public :main', 'git push --delete public main'])('refuses release deletion and states guard composition for %s', (command) => {
    const root = repo()
    configureReleaseRemote(root)
    const output = JSON.parse(runReleasePush(root, command).stdout).hookSpecificOutput
    expect(output.permissionDecision).toBe('deny')
    expect(output.permissionDecisionReason).toContain("Refused deletion of release branch 'main'")
    expect(output.permissionDecisionReason).toContain('main guard independently refuses remote deletion')
  })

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

  it('is registered as a PreToolUse Bash hook with its timeout', () => {
    const manifest = JSON.parse(readFileSync(PLUGIN_MANIFEST, 'utf8'))
    const group = (manifest.hooks?.PreToolUse ?? []).find((entry: { hooks?: Array<{ command?: string }> }) =>
      (entry.hooks ?? []).some((hook) => hook.command?.includes('wt-release-push-evidence-guard-hook.mjs')),
    )
    expect(group?.matcher).toBe('Bash')
    expect(group?.hooks).toContainEqual(expect.objectContaining({
      command: 'node "${CLAUDE_PLUGIN_ROOT}/bin/wt-release-push-evidence-guard-hook.mjs"',
      timeout: 5,
    }))
  })
it('release pushes with repeated release refspecs must serialize one JSON document', () => {
  const root = repo(false)
  configureReleaseRemote(root)
  const result = runReleasePush(root, 'git push public HEAD:main HEAD:main')
  expect(result).toMatchObject({ status: 0, stderr: '' })
  const single = JSON.parse(runReleasePush(root).stdout).hookSpecificOutput.additionalContext
  expect(JSON.parse(result.stdout)).toEqual({
    hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: `${single}\n${single}` },
  })
})

it.each([
  [false, 'HEAD:main :main', "Refused deletion of release branch 'main'"],
  [true, 'missing-object:main HEAD:main', 'test: MISSING'],
] as const)('release pushes discard earlier notices when a later target is refused (%s, %s)', (declared, refspecs, reason) => {
  const root = repo(declared)
  configureReleaseRemote(root)
  const result = runReleasePush(root, `git push public ${refspecs}`)
  expect(result).toMatchObject({ status: 0, stderr: '' })
  const output = JSON.parse(result.stdout).hookSpecificOutput
  expect(output).toEqual({
    hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining(reason),
  })
})

it('release pushes combine unresolved and fresh notices in target order and still warn only once', () => {
  const root = repo()
  configureReleaseRemote(root)
  record(root)
  const command = 'git push public HEAD:main missing-object:main HEAD:main'
  const single = JSON.parse(runReleasePush(root).stdout).hookSpecificOutput.additionalContext
  const output = JSON.parse(runReleasePush(root, command).stdout).hookSpecificOutput
  const messages = output.additionalContext.split('\n')
  expect(output.hookEventName).toBe('PreToolUse')
  expect(output.permissionDecision).toBeUndefined()
  expect(messages).toEqual([single, expect.stringContaining('Could not resolve the release branch'), single])
  const repeated = JSON.parse(runReleasePush(root, command).stdout).hookSpecificOutput
  expect(repeated.additionalContext).toBe(`${single}\n${single}`)
})

it('flushes one collected notice before a later target fails open', () => {
  const root = repo()
  configureReleaseRemote(root)
  const preload = join(root, 'later-target-error.mjs')
  writeFileSync(preload, `import fs from 'node:fs';
    const exists = fs.existsSync; let checks = 0;
    fs.existsSync = file => {
      if (String(file).endsWith('release-push-branch-unresolved.warned') && ++checks === 2) throw new Error('later target fixture');
      return exists(file);
    };`)
  const command = 'git push public missing-object:main missing-object:main'
  const extra = { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` }
  const result = runReleasePush(root, command, extra)
  expect(result.status).toBe(0)
  expect(result.stderr).toContain('FAILED OPEN - later target fixture')
  expect(result.stdout, 'the collected warning must survive the later target exception').not.toBe('')
  expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toContain('Could not resolve the release branch')
  expect(runReleasePush(root, command, extra).stdout).toBe('')
})

it('continues to a later refusal when the warn-once state directory is unwritable', () => {
  const root = repo()
  configureReleaseRemote(root)
  const dir = join(states.get(root)!, 'wt-main-guard')
  mkdirSync(dir)
  chmodSync(dir, 0o500)
  try {
    const result = runReleasePush(root, 'git push public missing-object:main :main')
    expect(result.stderr).toBe('')
    expect(result.stdout, 'marker bookkeeping must not drop the later refusal').not.toBe('')
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason).toContain('Refused deletion')
  } finally { chmodSync(dir, 0o700) }
})

it('collects the warning even when its marker cannot be written', () => {
  const root = repo()
  configureReleaseRemote(root)
  writeFileSync(join(states.get(root)!, 'wt-main-guard'), 'not a directory')
  const result = runReleasePush(root, 'git push public missing-object:main')
  expect(result.stderr).toBe('')
  expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toContain('Could not resolve the release branch')
})
