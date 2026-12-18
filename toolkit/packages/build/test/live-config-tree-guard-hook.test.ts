// Unit coverage of the complete hook entry: real fs in owned temporary directories, with
// explicit process, environment and clock doubles supplied to the shared module loader.

import * as files from 'node:fs'
import { tmpdir } from 'node:os'
import * as unitHostModule from './helpers/unit-host.mjs'
import { process } from './helpers/hook-unit-host.mjs'
const { existsSync, mkdtempSync, mkdirSync, rmSync } = files
import * as nativePath from 'node:path'
const { join, sep, join: nativeJoin } = nativePath
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error -- plain .mjs host module without type declarations
import { foldsPathCase, nativeDrivePath } from '../../../../plugin/bin/lib/host/live-config-tree-host.mjs'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const HOOK = nativeJoin(REPO_ROOT, 'plugin/bin/wt-live-config-tree-guard-hook.mjs')
interface NativeHost {
  path: typeof nativePath
  process: { cwd: () => string }
}
// The shared declaration predates nativeFs/runEntry; describe only the fields used here.
const { unitHost, runEntry } = unitHostModule as unknown as {
  unitHost(options: { nativeFs: typeof files; env: NodeJS.ProcessEnv }): NativeHost
  runEntry(host: NativeHost, file: string, input: string, argv: string[]): { status: number; stdout: string; stderr: string }
}

function spawnSync(binary: string, args: string[], options: {
  input?: string; encoding: string; env?: NodeJS.ProcessEnv; cwd?: string; timeout?: number
}) {
  expect(binary).toBe('/node')
  expect(args[0]).toBe(HOOK)
  expect(options.encoding).toBe('utf8')
  const supplied = options.env ?? gitFixture('default-input').env
  const env = { HOME: supplied.CLAUDE_CONFIG_DIR, ...supplied }
  const host = unitHost({ nativeFs: files, env })
  host.path = nativePath
  host.process.cwd = () => options.cwd ?? '/fixture'
  return runEntry(host, HOOK, options.input ?? '', args.slice(1))
}

// On Windows the commands run in Git Bash, which reads an unquoted backslash as an escape: a
// command spells a Windows path with forward slashes, the form Git Bash passes through intact.
const gitBashPath = (p: string): string => p.replace(/\\/g, '/')

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

// The REAL host environment this test runs in sets CLAUDE_CONFIG_DIR (this repo is itself
// worked on inside a Claude Code session) — and CLAUDE_CONFIG_DIR wins over the HOME-based
// `.claude*` heuristic. Every fixture must scrub it, or a fixture's HOME override is silently
// ignored and the hook resolves the REAL live rules directory instead of the fixture's.
// The same holds for the guard's own settings: a host that runs the guard in deny mode (or pins
// its platform) exports them to every child, and a fixture that inherits them tests that host's
// posture instead of the default one. Each row sets the mode or platform it needs.
function withoutRealConfigDir(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env }
  delete clean.CLAUDE_CONFIG_DIR
  delete clean.WT_LIVE_CONFIG_TREE_GUARD_MODE
  delete clean.WT_LIVE_CONFIG_TREE_GUARD_PLATFORM
  return clean
}

/** A fixture with `<home>/.claude/rules` present as a real git working tree (a `.git` dir). */
function gitFixture(tag: string) {
  const root = mkdtempSync(join(tmpdir(), `wt-live-tree-${tag}-`))
  roots.push(root)
  const home = join(root, 'home')
  const rulesDir = join(home, '.claude', 'rules')
  mkdirSync(join(rulesDir, '.git'), { recursive: true })
  return { root, home, rulesDir: gitBashPath(rulesDir), env: withoutRealConfigDir({ ...process.env, HOME: home, USERPROFILE: home }) }
}

/** A fixture where `<home>/.claude/rules` exists but is NOT a git working tree. */
function nonGitFixture(tag: string) {
  const root = mkdtempSync(join(tmpdir(), `wt-live-tree-nogit-${tag}-`))
  roots.push(root)
  const home = join(root, 'home')
  const rulesDir = join(home, '.claude', 'rules')
  mkdirSync(rulesDir, { recursive: true })
  return { root, home, rulesDir: gitBashPath(rulesDir), env: withoutRealConfigDir({ ...process.env, HOME: home, USERPROFILE: home }) }
}

function runHook(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  extraArgv: string[] = [],
  agentId?: string,
): { status: number | null; stdout: string; decision: string | null; systemMessage: string | null } {
  const res = spawnSync(process.execPath, [HOOK, ...extraArgv], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd, ...(agentId ? { agent_id: agentId } : {}) }),
    encoding: 'utf8',
    env,
  })
  const stdout = (res.stdout ?? '').trim()
  let decision: string | null = null
  let systemMessage: string | null = null
  try {
    const parsed = stdout ? (JSON.parse(stdout) as Record<string, unknown>) : null
    const out = parsed?.['hookSpecificOutput'] as Record<string, unknown> | undefined
    decision = (out?.['permissionDecision'] as string | undefined) ?? null
    systemMessage = (parsed?.['systemMessage'] as string | undefined) ?? null
  } catch {
    /* leave both null */
  }
  return { status: res.status, stdout, decision, systemMessage }
}

function registerLiveWarningCases() {
  it('warns (does not deny) on a plain git switch to the live rules dir, by default', () => {
    const f = gitFixture('switch')
    const r = runHook(`git -C ${f.rulesDir} switch some-branch`, f.root, f.env)
    expect(r.decision).toBeNull()
    expect(r.systemMessage, 'must not be silent').toBeTruthy()
    expect(r.systemMessage).toContain('LIVE CONFIG TREE')
  })

  it('delivers the same warning to a subagent as additionalContext only', () => {
    const f = gitFixture('subagent-warn')
    const command = `git -C ${f.rulesDir} switch some-branch`
    const main = runHook(command, f.root, f.env)
    const r = runHook(command, f.root, f.env, [], 'a1')
    expect(r.status).toBe(0)
    expect(main.systemMessage).toContain('LIVE CONFIG TREE')
    expect(r.stdout).toBe(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: main.systemMessage } }))
  })

  it('catches the exact near-miss: cd into the live dir then reset --hard, split across &&', () => {
    const f = gitFixture('split-cd')
    const r = runHook(`cd ${f.rulesDir} && git reset --hard origin/main`, f.root, f.env)
    expect(r.systemMessage, 'must not be silent — this is the pattern that defeated the first draft').toBeTruthy()
  })

}

function registerLiveModeCases() {
  it('denies when WT_LIVE_CONFIG_TREE_GUARD_MODE=deny is set', () => {
    const f = gitFixture('deny-mode')
    const r = runHook(`git -C ${f.rulesDir} checkout other-branch`, f.root, {
      ...f.env,
      WT_LIVE_CONFIG_TREE_GUARD_MODE: 'deny',
    })
    expect(r.decision).toBe('deny')
  })

  it('still denies a subagent when deny mode is enabled', () => {
    const f = gitFixture('subagent-deny')
    const r = runHook(`git -C ${f.rulesDir} checkout other-branch`, f.root, {
      ...f.env,
      WT_LIVE_CONFIG_TREE_GUARD_MODE: 'deny',
    }, [], 'a1')
    expect(r.decision).toBe('deny')
  })

  it('is silenced entirely when WT_LIVE_CONFIG_TREE_GUARD_MODE=off is set', () => {
    const f = gitFixture('off-mode')
    const r = runHook(`git -C ${f.rulesDir} reset --hard`, f.root, {
      ...f.env,
      WT_LIVE_CONFIG_TREE_GUARD_MODE: 'off',
    })
    expect(r.stdout).toBe('')
  })

  it('honors an explicit CLAUDE_CONFIG_DIR for an arbitrarily-named config directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-live-tree-customdir-'))
    roots.push(root)
    const configDir = join(root, 'srv', 'claude-config')
    mkdirSync(join(configDir, 'rules', '.git'), { recursive: true })
    const r = runHook(`git -C ${gitBashPath(join(configDir, 'rules'))} checkout -b work`, root, {
      ...withoutRealConfigDir(process.env),
      CLAUDE_CONFIG_DIR: configDir,
    })
    expect(r.systemMessage, 'must not be silent — CLAUDE_CONFIG_DIR names this as the rules root').toBeTruthy()
  })
}

describe('wt-live-config-tree-guard-hook — CATCHES the near-miss pattern (default warn posture)', () => {
  registerLiveWarningCases()
  registerLiveModeCases()
})

const caseSeam = (platform: string) => ({ WT_LIVE_CONFIG_TREE_GUARD_PLATFORM: platform })
const FOLDING_PLATFORMS = [['win32'], ['darwin']]

/** A git rules directory spelled `<root>/<parts...>` literally, so it exists on a case-sensitive
 *  volume too: the injected platform alone decides whether the guard folds case. */
function literalCaseFixture(tag: string, ...parts: string[]) {
  const root = mkdtempSync(join(tmpdir(), `wt-live-tree-case-${tag}-`))
  roots.push(root)
  mkdirSync(join(root, ...parts, '.git'), { recursive: true })
  const home = join(root, 'home')
  return { root, env: withoutRealConfigDir({ ...process.env, HOME: home, USERPROFILE: home }) }
}

/** Does the temporary directory's volume fold case? Probed once, on a real directory. */
function tmpFoldsCase(): boolean {
  const probe = mkdtempSync(join(tmpdir(), 'wt-live-tree-case-probe-'))
  try {
    mkdirSync(join(probe, 'lower'))
    return existsSync(join(probe, 'LOWER'))
  } finally {
    rmSync(probe, { recursive: true, force: true })
  }
}
const CASE_INSENSITIVE_HOST = (process.platform === 'win32' || process.platform === 'darwin') && tmpFoldsCase()

describe('wt-live-config-tree-guard-hook — case-insensitive filesystems', () => {
  it('folds case on win32 and darwin only', () => {
    expect(foldsPathCase('win32')).toBe(true)
    expect(foldsPathCase('darwin')).toBe(true)
    expect(foldsPathCase('linux')).toBe(false)
  })

  it.each(FOLDING_PLATFORMS)('reads a .Claude/Rules spelling as the live rules dir under the %s seam', (platform) => {
    const f = literalCaseFixture('segment', 'home', '.Claude', 'Rules')
    const r = runHook(`git -C ${gitBashPath(f.root)}/home/.Claude/Rules switch x`, f.root, { ...f.env, ...caseSeam(platform) })
    expect(r.systemMessage).toContain('LIVE CONFIG TREE')
  })

  // One capital per row, so each row isolates one comparison: the parent segment, then the last one.
  it.each([['.Claude', 'rules'], ['.claude', 'Rules']])('keeps %s/%s case-sensitive under the linux seam', (parent, last) => {
    const f = literalCaseFixture('segment-linux', 'home', parent, last)
    const r = runHook(`git -C ${gitBashPath(f.root)}/home/${parent}/${last} switch x`, f.root, { ...f.env, ...caseSeam('linux') })
    expect(r.status).toBe(0)
    expect(r.systemMessage).toBeNull()
  })

  it.each(FOLDING_PLATFORMS)('matches CLAUDE_CONFIG_DIR whatever its case under the %s seam', (platform) => {
    const f = literalCaseFixture('configdir', 'CFG', 'RULES')
    const env = { ...f.env, ...caseSeam(platform), CLAUDE_CONFIG_DIR: join(f.root, 'cfg'), WT_LIVE_CONFIG_TREE_GUARD_MODE: 'deny' }
    expect(runHook(`git -C ${gitBashPath(f.root)}/CFG/RULES reset --hard`, f.root, env).decision).toBe('deny')
  })

  // A lowercase `rules` passes the last-segment check, so only the CLAUDE_CONFIG_DIR equality decides.
  it('keeps the CLAUDE_CONFIG_DIR comparison case-sensitive under the linux seam', () => {
    const f = literalCaseFixture('configdir-linux', 'CFG', 'rules')
    const env = { ...f.env, ...caseSeam('linux'), CLAUDE_CONFIG_DIR: join(f.root, 'cfg'), WT_LIVE_CONFIG_TREE_GUARD_MODE: 'deny' }
    const r = runHook(`git -C ${gitBashPath(f.root)}/CFG/rules reset --hard`, f.root, env)
    expect(r.status).toBe(0)
    expect(r.decision).toBeNull()
  })

  it.runIf(CASE_INSENSITIVE_HOST)('denies git -C ~/.Claude/Rules reset --hard on a case-insensitive volume', () => {
    const f = gitFixture('case-e2e')
    const env: NodeJS.ProcessEnv = { ...f.env, WT_LIVE_CONFIG_TREE_GUARD_MODE: 'deny' }
    delete env.WT_LIVE_CONFIG_TREE_GUARD_PLATFORM
    expect(existsSync(join(f.home, '.Claude', 'Rules', '.git')), 'the volume folds case').toBe(true)
    expect(runHook('git -C ~/.Claude/Rules reset --hard', f.root, env).decision).toBe('deny')
  })
})

/** A git rules fixture under `<root>/<parent>`. On POSIX a parent `a\b` is one directory literally
 *  named so, on Windows it is `a` then `b`; either way a command spelling `a\b` unquoted names `ab`. */
function spelledFixture(tag: string, parent: string) {
  const root = mkdtempSync(join(tmpdir(), `wt-live-tree-spelled-${tag}-`))
  roots.push(root)
  mkdirSync(join(root, parent, '.claude', 'rules', '.git'), { recursive: true })
  const home = join(root, 'home')
  return { root, env: withoutRealConfigDir({ ...process.env, HOME: home, USERPROFILE: home }) }
}

const WINDOWS_SEAM = { WT_LIVE_CONFIG_TREE_GUARD_PLATFORM: 'win32' }

function registerWindowsSpellingCases() {
  it.each([['the host', {}], ['the Windows seam', WINDOWS_SEAM]])(
    'reads an unquoted backslash as an escape, as Git Bash does, under %s', (_label, seam) => {
      const f = spelledFixture('escape', 'a\\b')
      const r = runHook(`git -C ${gitBashPath(f.root)}/a\\b/.claude/rules switch x`, f.root, { ...f.env, ...seam })
      expect(r.systemMessage, 'a\\b names the directory ab: the live tree is not reached').toBeNull()
    })

  it.runIf(process.platform === 'win32')('an unquoted native Windows path does not reach the tree in Git Bash', () => {
    const f = spelledFixture('native', 'w')
    const r = runHook(`git -C ${join(f.root, 'w', '.claude', 'rules')} switch x`, f.root, f.env)
    expect(r.systemMessage, 'Git Bash turns C:\\Users\\x into C:Usersx').toBeNull()
  })

  it.each([['the host', {}], ['the Windows seam', WINDOWS_SEAM]])(
    'an escaped letter inside the live path still reaches it, under %s', (_label, seam) => {
      const f = spelledFixture('escaped-letter', 'w')
      const r = runHook(`git -C ${gitBashPath(f.root)}/w/.cl\\aude/rules switch x`, f.root, { ...f.env, ...seam })
      expect(r.systemMessage, '.cl\\aude is .claude once the shell drops the backslash').toContain('LIVE CONFIG TREE')
    })

  it('denies an escaped letter in deny mode on Windows', () => {
    const f = spelledFixture('escaped-deny', 'w')
    const env = { ...f.env, ...WINDOWS_SEAM, WT_LIVE_CONFIG_TREE_GUARD_MODE: 'deny' }
    expect(runHook(`git -C ${gitBashPath(f.root)}/w/.claude/r\\ules reset --hard`, f.root, env).decision).toBe('deny')
  })

  it('reads an escaped letter inside a shell -c script on Windows', () => {
    const f = spelledFixture('escaped-script', 'w')
    const command = `bash -c "git -C ${gitBashPath(f.root)}/w/.cl\\aude/rules reset --hard"`
    expect(runHook(command, f.root, { ...f.env, ...WINDOWS_SEAM }).systemMessage).toContain('LIVE CONFIG TREE')
  })

  it('keeps a backslash before a blank an escape on Windows', () => {
    const f = spelledFixture('win-blank', 'a b')
    const r = runHook(`git -C ${gitBashPath(f.root)}/a\\ b/.claude/rules switch x`, f.root, { ...f.env, ...WINDOWS_SEAM })
    expect(r.systemMessage).toContain('LIVE CONFIG TREE')
  })

  it.runIf(process.platform === 'win32')('resolves a Git Bash drive path (/c/...) to its drive', () => {
    const f = spelledFixture('msys', 'm')
    const native = join(f.root, 'm', '.claude', 'rules')
    const msys = `/${native.charAt(0).toLowerCase()}${native.slice(2).replace(/\\/g, '/')}`
    expect(runHook(`git -C ${msys} switch x`, f.root, f.env).systemMessage).toContain('LIVE CONFIG TREE')
  })
}

describe('wt-live-config-tree-guard-hook — Windows path spellings', () => {
  registerWindowsSpellingCases()

  it('maps a Git Bash drive path to a Windows drive only on Windows', () => {
    expect(nativeDrivePath('/c/Users/x/.claude/rules', 'win32')).toBe('C:/Users/x/.claude/rules')
    expect(nativeDrivePath('/cygdrive/d/w', 'win32')).toBe('D:/w')
    expect(nativeDrivePath('/c', 'win32')).toBe('C:/')
    expect(nativeDrivePath('/cc/x', 'win32')).toBe('/cc/x')
    expect(nativeDrivePath('/c/Users/x', 'linux')).toBe('/c/Users/x')
  })
})

describe('wt-live-config-tree-guard-hook — does NOT block legitimate work', () => {
  it('never touches the recommended remedy: git worktree add', () => {
    const f = gitFixture('worktree-add')
    const r = runHook(`git -C ${f.rulesDir} worktree add ../elsewhere -b fix`, f.root, f.env)
    expect(r.stdout).toBe('')
  })

  it('never touches an ordinary commit', () => {
    const f = gitFixture('commit')
    const r = runHook(`git -C ${f.rulesDir} commit -m "edit a rule"`, f.root, f.env)
    expect(r.stdout).toBe('')
  })

  it('never touches git status', () => {
    const f = gitFixture('status')
    const r = runHook(`git -C ${f.rulesDir} status`, f.root, f.env)
    expect(r.stdout).toBe('')
  })

  it('never touches a pathspec checkout (`checkout -- <file>`), only a branch-shaped one', () => {
    const f = gitFixture('checkout-pathspec')
    const r = runHook(`git -C ${f.rulesDir} checkout -- some-rule.md`, f.root, f.env)
    expect(r.stdout).toBe('')
  })
})

describe('wt-live-config-tree-guard-hook — does NOT block legitimate work elsewhere', () => {
  it('never touches a git command targeting an unrelated project worktree', () => {
    const f = gitFixture('other-dir')
    const otherDir = join(f.root, 'projects', 'my-repo')
    mkdirSync(otherDir, { recursive: true })
    const r = runHook(`git -C ${gitBashPath(otherDir)} switch feature-branch`, f.root, f.env)
    expect(r.stdout).toBe('')
  })

  it('is fully INERT when the resolved rules directory is not a git working tree', () => {
    const f = nonGitFixture('inert')
    const r = runHook(`git -C ${f.rulesDir} reset --hard`, f.root, f.env)
    expect(r.stdout).toBe('')
  })

  it('does not guess at an unresolvable target (a shell variable)', () => {
    const f = gitFixture('unresolvable')
    const r = runHook(`git -C "$RULES_DIR" checkout other`, f.root, f.env)
    expect(r.stdout).toBe('')
  })

  it('fails safe on malformed stdin', () => {
    const res = spawnSync(process.execPath, [HOOK], { input: '{not valid JSON', encoding: 'utf8' })
    expect(res.status).toBe(0)
    expect((res.stdout ?? '').trim()).toBe('')
  })
})

describe('wt-live-config-tree-guard-hook — --diagnose is legible', () => {
  it('reports active:true and isGitRepo:true for a fixture with a live git rules dir', () => {
    const f = gitFixture('diag-active')
    const res = spawnSync(process.execPath, [HOOK, '--diagnose'], { encoding: 'utf8', env: f.env })
    const parsed = JSON.parse((res.stdout ?? '').trim())
    expect(parsed.isGitRepo).toBe(true)
    expect(parsed.active).toBe(true)
  })

  it('reports active:false and isGitRepo:false for a fixture with a non-git rules dir', () => {
    const f = nonGitFixture('diag-inert')
    const res = spawnSync(process.execPath, [HOOK, '--diagnose'], { encoding: 'utf8', env: f.env })
    const parsed = JSON.parse((res.stdout ?? '').trim())
    expect(parsed.isGitRepo).toBe(false)
    expect(parsed.active).toBe(false)
  })
})

// ---- Parity with the retired private guard -------------------------------------------------
// The private copy this one replaces carried a table of verdicts. Every row runs here under
// deny mode, against a fixture whose rules directory is a git working tree (this guard acts only
// on a git working tree), and must give the same verdict. Command strings are hook INPUT only:
// the only executable launched for a row is Node.

type Verdict = 'deny' | 'warn' | 'silent'
type Row = [string, string] | [string, string, Verdict]

const PARITY_HOME = mkdtempSync(join(tmpdir(), 'wt-live-tree-parity-'))
const home = gitBashPath(PARITY_HOME)
// join() spells its result with the host separator, so the Git Bash spelling is applied last.
const live = gitBashPath(join(home, '.claude', 'rules'))
// The same directory in the host's native spelling: on Windows, with backslashes.
const liveNative = join(PARITY_HOME, '.claude', 'rules')
mkdirSync(join(PARITY_HOME, '.claude', 'rules', '.git'), { recursive: true })
// A live tree whose path holds two adjacent spaces: collapsing them names a directory with no `.git`.
mkdirSync(join(PARITY_HOME, 'a  b', '.claude', 'rules', '.git'), { recursive: true })
afterAll(() => rmSync(PARITY_HOME, { recursive: true, force: true }))

const PARITY_ROWS: { name: string; command: string; expected: Verdict; cwd: string }[] = []
function checkRows(prefix: string, rows: Row[], cwd: string = home): void {
  for (const [name, command, expected = 'deny'] of rows) {
    PARITY_ROWS.push({ name: `${prefix}: ${name}`, command, expected, cwd })
  }
}

function parityEnv(): NodeJS.ProcessEnv {
  return { ...withoutRealConfigDir(process.env), HOME: home, USERPROFILE: home, WT_LIVE_CONFIG_TREE_GUARD_MODE: 'deny' }
}

function parityVerdict(command: string, cwd: string, extra: Record<string, unknown> = {}, timeout = 10_000) {
  const res = spawnSync(process.execPath, [HOOK], {
    cwd,
    encoding: 'utf8',
    timeout,
    env: parityEnv(),
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd, tool_input: { command }, ...extra }),
  })
  const out = res.stdout ? (JSON.parse(res.stdout) as Record<string, unknown>) : {}
  const decision = (out['hookSpecificOutput'] as Record<string, unknown> | undefined)?.['permissionDecision']
  const verdict: Verdict = res.stdout ? (typeof decision === 'string' ? (decision as Verdict) : 'warn') : 'silent'
  return { verdict, status: res.status, out }
}

const git = `git -C ${live}`
const reset = `${git} reset --hard`
const large = `cat <<EOF\n${'$(:)'.repeat(130000)}\nEOF\ngit -C ~/.claude/rules reset --hard`
const exactLarge = large.padEnd(520063, ' ')
function nest(start: string, count = 9, prefix = 'echo '): string {
  let command = start
  for (let i = 0; i < count; i += 1) command = `${prefix}$(${command})`
  return command
}

checkRows('regression', [
  ['R1 eval', `eval '${reset}'`],
  ['R2 bash -c', `bash -c '${reset}'`],
  ['R2 env bash -c', `env bash -c '${reset}'`],
  ['R2 ANSI quoted bash -c', `bash -c $'${reset}'`],
  ['R2 sh stash', `sh -c 'git -C ${live} stash'`, 'warn'],
  ['R2 zsh -c', `zsh -c '${reset}'`],
  ['R3 shell heredoc', `bash <<EOF\n${reset}\nEOF`],
  ['R3 quoted shell heredoc', `bash <<'EOF'\n${reset}\nEOF`],
  ['R5 appended reset quotes', `git -C ${live} reset'' --hard`],
  ['R5 appended switch quotes', `git -C ${live} switch'' x`],
  ['R6 cd substitution', `cd "$(${reset}; printf /)"`],
  ['R7 literal quotes in expanding heredoc', `cat <<EOF\n'$(${reset})'\nEOF`],
  ['R8 nine nested substitutions', nest(reset, 9, '')],
  ['R9 bare process substitution', `<(${reset})`],
  ['R10 large heredoc', exactLarge],
  ['F1 subshell cwd isolation', `(cd ${live}); git reset --hard`, 'silent'],
  ['F2 echo is data', `echo ${reset}`],
  ['F3 unreachable branch retained', `false && ${reset}`],
  ['control env git', `env ${reset}`],
  ['control process substitution', `cat <(${reset})`],
  ['control bare switch', `${git} switch x`],
  ['control sed data', `sed -i "s#old#CMD='${git} switch x'#" file`],
  ['control quoted git subcommand', `git -C ${live} 'reset' --hard`, 'silent'],
  ['control quoted git and option', `'git' '-C' ${live} reset --hard`, 'silent'],
  ['R4 here-string followed by reset', `cat <<<'data'\n${reset}`],
])

checkRows('differential', [
  ['timeout', `timeout 30 ${git} checkout main`],
  ['absolute git', `/usr/bin/${git} checkout main`],
  ['setsid', `setsid ${reset}`],
  ['time', `time ${git} switch main`],
  ['command separator', 'command -- git reset --hard'],
  ['brace group', '{ git reset --hard; }'],
  ['else branch', 'if false; then :; else git reset --hard; fi'],
  ['multiline printf data', "printf %s 'note\ngit reset --hard\nend'"],
  ['echo data', 'echo git reset --hard'],
  ['bare control', `${git} switch main`],
  ['nice', `nice -n 5 ${reset}`],
  ['stdbuf', `stdbuf -oL ${reset}`],
  ['flock', `flock /tmp/example.lock ${reset}`],
  ['xargs', `xargs ${reset}`],
  ['env clean', `env -i ${reset}`],
  ['exec', `exec ${reset}`],
  ['negation', `! ${reset}`],
  ['until', `until ${reset}; do :; done`],
  ['while', `while ${reset}; do :; done`],
  ['case arm', `case x in x) ${reset};; esac`],
  ['and chain', `true && ${reset}`],
  ['or chain', `false || ${reset}`],
  ['dollar substitution', `echo $(${reset})`],
  ['backtick substitution', `echo \`${reset}\``],
  ['process substitution', `cat <(${reset})`],
  ['sudo options', `sudo -u nobody ${reset}`],
  ['unknown wrapper', `custom-runner ${reset}`],
  ['busybox', `busybox ${reset}`],
  ['ionice', `ionice -c 3 ${reset}`],
  ['assignment', `MODE=x ${reset}`],
  ['nohup', `nohup ${reset}`],
  ['elif', `if false; then :; elif ${reset}; then :; fi`],
  ['function body', `f() { ${reset}; }; f`],
  ['quoted command pieces', `g''it -C ${live} re''set --hard`, 'silent'],
  ['quoted sed data', `sed -i "s#old#CMD='${git} switch x'#" file`],
  ['grep data', `grep '${reset}' file`],
  ['awk retains base', `awk 'BEGIN { print "${reset}" }'`],
  ['tee quoted argument', `tee '${reset}'`],
  ['quoted nonshell heredoc', `tee <<'EOF'\n${reset}\nEOF`],
  ['unknown heredoc consumer retains base', `custom-reader <<'EOF'\n${reset}\nEOF`],
  ['wrapped shell heredoc retains base', `timeout 30 bash <<'EOF'\n${reset}\nEOF`],
  ['data followed by unknown wrapper', `echo '${reset}'; custom-runner ${reset}`],
  ['unknown quoted argument retains base', `custom-runner '${reset}'`],
  ['git text in unknown git arguments retains base', `git log '${reset}'`],
  ['glob-shaped subcommand retains base', `git reset? --hard`],
  ['substitution-suffixed subcommand retains base', `git reset$(printf '') --hard`],
  ['base cwd inside subshell retained', `cd ${live}; (cd /elsewhere; git reset --hard); git status`],
  ['base cwd inside data-command substitution retained', `echo $(cd /elsewhere; git reset --hard)`],
  ['global config option before reset', 'git -c color.ui=false reset --hard'],
  ['repeated directory resolves to the last absolute one', `git -C /elsewhere -C ${live} reset --hard`],
], live)

checkRows('round 4', [
  ['sed execute command', `sed 'e ${reset}' file`],
  ['sed execute substitution flag', `sed 's#old#${reset}#e' file`],
  ['awk system', `awk 'BEGIN { system("${reset}") }'`],
  ...['bash', 'sh', 'zsh'].map((shell): Row =>
    [`cat heredoc piped to ${shell}`, `cat <<'EOF' | ${shell}\n${reset}\nEOF`]),
  ...['.', 'source'].map((source): Row =>
    [`tee heredoc then ${source}`, `tee payload <<'EOF'; ${source} payload\n${reset}\nEOF`]),
  ...['true', ':', 'false'].map((builtin): Row =>
    [`ignored stdin ${builtin}`, `${builtin} <<'EOF'\n${reset}\nEOF`]),
  ['sed control', `sed -i "s#old#CMD='${git} switch x'#" file`],
  ['plain printf control', `printf '%s' '${reset}'`],
  ['grep control', `grep '${reset}' file`],
  ['cat unsourced file control', `cat <<'EOF' > payload\n${reset}\nEOF`],
  ['printf piped to shell', `printf '%s' '${reset}' | bash`],
  ['printf output process substitution shell', `printf '%s' '${reset}' > >(bash)`],
  ['printf output process substitution eval', `printf '%s' '${reset}' > >(eval)`],
  ['printf piped unsafe sed', `printf '%s' '${reset}' | sed e`],
  ['printf piped awk system input', `printf '%s' '${reset}' | awk '{ system($0) }'`],
  ['substitution supplying executable', `$(printf '%s' '${reset}')`],
  ['quoted shell executable pipe', `echo '${reset}' | '/bin/bash'`],
  ['echo piped to eval', `echo '${reset}' | eval`],
  ['printf redirected then sourced', `printf '%s' '${reset}' > payload; . payload`],
  ['cat process substitution shell', `bash <(cat <<'EOF'\n${reset}\nEOF\n)`],
  ['cat output substitution eval', `eval "$(cat <<'EOF'\n${reset}\nEOF\n)"`],
  ['cat redirection then source after document', `cat > payload <<'EOF'\n${reset}\nEOF\nsource payload`],
  ['tee argument then source', `tee '${reset}'; source payload`],
  ['sed write substitution flag', `sed 's#old#${reset}#w payload' file`],
  ['sed read command', `sed 'r ${reset}' file`],
  ['sed write command', `sed 'w ${reset}' file`],
  ['sed multiple safe substitutions', `sed -e 's#old#${reset}#g; s#x#y#' file`],
  ['sed separate scripts unsafe', `sed -e 's#x#y#' -e 'e ${reset}' file`],
  ['sed script file conservative', `sed -f script '${reset}'`],
], live)

// These lexical limitations are inherited from the base, without a new parser or exemption.
checkRows('lexical limits', [
  ['depth quote removal', nest(`git -C ${live} re''set --hard`), 'silent'],
  ['ANSI hexadecimal escape', `bash -c $'git -C ${live} \\x72eset --hard'`, 'silent'],
  ['ANSI hexadecimal hard flag', `bash -c $'git reset --ha\\x72d'`, 'silent'],
  ['ANSI octal escape', `bash -c $'git -C ${live} \\162eset --hard'`, 'silent'],
  ['ANSI Unicode escape', `bash -c $'git -C ${live} \\u0072eset --hard'`, 'silent'],
  ['ANSI wide Unicode escape', `bash -c $'git -C ${live} \\U00000072eset --hard'`, 'silent'],
  ['multiline quoted fake heredoc', `printf %s 'note\nbash <<EOF\n${reset}\nEOF\nend'`],
  ['shell noexec heredoc', `bash -n <<'EOF'\n${reset}\nEOF`],
  ['shell command ignores stdin heredoc', `bash -c 'printf ok' <<'EOF'\n${reset}\nEOF`],
  ['here-string preserves following mutation', `cat <<<'data'\n${reset}`],
  ['nine nested data', nest(`echo '${reset}'`)],
  ['shell script containing only data', `bash -c 'echo "${reset}"'`],
  ['eval script containing only data', `eval 'echo "${reset}"'`],
  ['shell script unknown wrapper', `bash -c 'unfamiliar ${reset}'`],
  ['nested quotes before comment-looking prose', `echo "$(printf " #"; ${reset})"`],
  ['deep boundary remains conservative', nest(reset, 40)],
  ['deep boundary quote removal', nest(`git -C ${live} re''set --hard`, 40), 'silent'],
  ['unknown wrapper after cd', `cd ${live}; unfamiliar git reset --hard`],
], live)

checkRows('former data exemption', [
  ['reported double-quoted sed argument', `sed -i "s#old#CMD='${git} switch x'#" file`],
  ['single-quoted argument', `printf '%s' '${git} switch x'`],
  ['double-quoted argument with separators', `printf '%s' "note; ${git} switch x && done"`],
  ['single-quoted argument with double quotes', `printf '%s' 'note; git -C "${live}" switch x'`],
  ['escaped quotes inside double quotes', `printf '%s' "note; git -C \"${live}\" switch x"`],
  ['multiline quoted data', `printf '%s' "note\n${reset}\nend"`],
  ['quoted heredoc', `cat <<'TEXT'\n${git} switch x\nTEXT`],
  ['double-quoted heredoc', `cat <<"TEXT"\n${git} checkout x\nTEXT`],
  ['unquoted heredoc prose', `cat <<TEXT\n${reset}\nTEXT`],
  ['tab-stripped heredoc', `cat <<-'TEXT'\n\t${git} switch x\n\tTEXT`],
  ['unterminated heredoc', `cat <<'TEXT'\n${git} switch x`],
  ['multiple heredocs', `cat <<FIRST <<'SECOND'\n${git} switch x\nFIRST\n${reset}\nSECOND`],
  ['heredoc cd is data', `cat <<'TEXT'\ncd ${live}\nTEXT\ngit switch x`],
  ['comment', `true # ${git} switch x`],
  ['quoted warning text', `printf '%s' '${git} merge main'`, 'warn'],
  ['quoted heredoc substitution is literal', `cat <<'TEXT'\n$(${git} switch x)\nTEXT`],
  ['quoted heredoc marker is data', `printf '%s' '<<TEXT'\nprintf '%s' '${git} switch x'`],
  ['nested cd stays in substitution', `printf '%s' "$(cd ${live})"; git switch x`, 'silent'],
  ['quoted reset prose is data', `${git} reset --soft 'description mentions --hard here'`],
])

checkRows('executable command', [
  ['cd and switch', `cd ${live} && git switch x`],
  ['quoted cd and reset', `cd "${live}"; git reset --hard`],
  ['single-quoted cd and checkout', `cd '${live}'\ngit checkout x`],
  ['data then switch', `printf '%s' 'safe; git -C /elsewhere switch x'; ${git} switch x`],
  ['heredoc then switch', `cat <<'TEXT'\nsafe prose\nTEXT\n${git} switch x`],
  ['switch before heredoc', `cat <<'TEXT'; ${git} switch x\nsafe prose\nTEXT`],
  ['deny beats warn', `${git} merge main; ${git} switch x`],
  ['quoted path with spaces', `git -C "${join(home, '.claude shared', 'rules')}" switch x`, 'silent'],
  ['quoted substitution', `printf '%s' "$(${git} switch x)"`],
  ['unquoted substitution', `printf '%s' $(${git} switch x)`],
  ['backtick substitution', `printf '%s' \`${git} switch x\``],
  ['heredoc substitution', `cat <<TEXT\n$(${git} switch x)\nTEXT`],
  ['heredoc backticks', `cat <<TEXT\n\`${git} switch x\`\nTEXT`],
  ['cd then heredoc substitution', `cd ${live}; cat <<TEXT\n$(git switch x)\nTEXT`],
  ['substitution cd', `printf '%s' "$(cd ${live}; git switch x)"`, 'silent'],
  ['single-quoted hard flag', `${git} reset '--hard'`],
  ['double-quoted hard flag', `${git} reset "--hard"`],
])

// git's global options never hide the subcommand, `-C` chains resolve as git resolves them, and
// an option-led checkout that moves HEAD is a checkout.
checkRows('global options', [
  ['-c then -C then switch', `git -c core.quotePath=false -C ${live} switch main`],
  ['--no-pager before reset', `git --no-pager -C ${live} reset --hard`],
  ['-C chain relative to the one before', `git -C ${home} -C .claude/rules reset --hard`],
  ['-C chain leaving the live tree', `git -C ${live} -C ../../other reset --hard`, 'silent'],
  ['--git-dir and --work-tree name the live tree', `git --git-dir=${live}/.git --work-tree=${live} checkout main`],
  ['separate-word --work-tree and --git-dir', `git --work-tree ${live} --git-dir ${live}/.git reset --hard`],
  ['--git-dir with a read-only subcommand', `git --git-dir ${live}/.git status`, 'silent'],
  ['checkout --detach', `git -C ${live} checkout --detach main`],
  ['checkout -f with a ref', `git -C ${live} checkout -f main`],
  ['checkout -q with a ref', `git -C ${live} checkout -q main`],
  ['checkout -f alone discards the tree', `git -C ${live} checkout -f`],
  ['checkout -p restores paths only', `git -C ${live} checkout -p`, 'silent'],
], '/')

function nestShell(script: string, levels: number): string {
  let command = script
  for (let i = 0; i < levels; i += 1) command = `bash -c ${JSON.stringify(command)}`
  return command
}

// A shell `-c` script is walked as a command of its own, with its own `cd`s, from the cwd its
// outer chain reached, three levels deep. A `cd` inside the script never moves the outer chain.
checkRows('shell script cwd', [
  ['cd inside bash -c', `bash -c 'cd ${live} && git reset --hard'`],
  ['cd inside sh -c with a semicolon', `sh -c 'cd ${live}; git switch x'`],
  ['relative cd inside the script from the outer cwd', `cd ${home} && bash -c 'cd .claude/rules && git reset --hard'`],
  ['warn-class subcommand inside the script', `bash -c 'cd ${live} && git merge x'`, 'warn'],
  ['a shell word that is only an argument', `echo bash -c 'cd ${live} && git reset --hard'`, 'silent'],
  ['three nested scripts', nestShell(`cd ${live} && git reset --hard`, 3)],
  ['a fourth level is past the depth bound', nestShell(`cd ${live} && git reset --hard`, 4), 'silent'],
], '/')

// The path length bound applies to the RESOLVED directory, never to the spelled chain: a long
// run of `cd .` or `-C .` resolves back to a short directory and must still reach the live tree.
checkRows('overlong spelled chains', [
  ['2100 cd . before the live cd', `cd ${home} && ${'cd . && '.repeat(2100)}cd .claude/rules && git reset --hard`],
  ['2100 -C . after the live -C', `git -C ${live} ${'-C . '.repeat(2100)}reset --hard`],
  ['2100 -C . leaving the live tree', `git -C ${live} ${'-C . '.repeat(2100)}-C .. reset --hard`, 'silent'],
], '/')

// Option values are quote-aware shell words: attached `-C<dir>`, `--name="dir"`, inner spaces.
checkRows('quote-aware option values', [
  ['attached -C<dir>', `git -C${live} reset --hard`],
  ['quoted --work-tree= beside a foreign --git-dir', `git --git-dir=${home}/repo/.git --work-tree="${live}" reset --hard`],
  ['quoted -C with two inner spaces', `git -C "${home}/a  b/.claude/rules" reset --hard`],
  ['quoted -C with inner spaces outside the live tree', `git -C "${home}/a  b" reset --hard`, 'silent'],
], '/')

// Quoted, the native spelling reaches the tree in Git Bash too: its backslashes stay separators.
const QUOTED_NATIVE = [`'${liveNative}'`, `"${liveNative}"`, `${home}/'.claude${sep}rules'`, `${home}/".claude${sep}rules"`]
for (const target of [live, '~/.claude/rules', `'${live}'`, `"${live}"`, ...QUOTED_NATIVE]) {
  checkRows(`target ${target}`, ['switch x', 'checkout x', 'checkout -b x', 'reset --hard']
    .map((operation): Row => [operation, `git -C ${target} ${operation}`]))
}


describe('wt-live-config-tree-guard-hook — verdict parity with the retired private guard (deny mode)', () => {
  it('has the whole row table loaded', () => {
    expect(PARITY_ROWS.length).toBeGreaterThan(170)
  })

  it('spells the unquoted live target the way Git Bash passes it through', () => {
    expect(live, 'an unquoted backslash would be an escape').toBe(gitBashPath(live))
    expect(home).toBe(gitBashPath(home))
  })

  for (const row of PARITY_ROWS) {
    it(row.name, () => {
      const r = parityVerdict(row.command, row.cwd)
      expect(r.status).toBe(0)
      expect(r.verdict).toBe(row.expected)
    })
  }
})

// The `cd` inside a script must not move the outer chain, and the script's own `cd` must still
// reach its own git command: both halves in one test, so removing `-c` traversal turns it red.
describe('wt-live-config-tree-guard-hook — a shell script keeps its own cwd', () => {
  it('a cd inside the script does not move the outer chain, but moves the script', () => {
    expect(parityVerdict(`bash -c 'cd ${live}'; git reset --hard`, '/').verdict).toBe('silent')
    expect(parityVerdict(`bash -c 'cd ${live} && git reset --hard'`, '/').verdict).toBe('deny')
  })
})

describe('wt-live-config-tree-guard-hook — the refusal text routes DATA to Edit or Write', () => {
  const DENY = `sed -i "s#old#CMD='git -C ${live} switch x'#" file`

  it('the deny reason tells the reader to write git-as-data with the Edit or Write tool', () => {
    const r = parityVerdict(DENY, home)
    expect(r.verdict).toBe('deny')
    const reason = String((r.out['hookSpecificOutput'] as Record<string, unknown>)['permissionDecisionReason'])
    expect(reason).toContain('If the git text is DATA')
    expect(reason).toContain('Edit or Write tool')
    expect(reason).toContain('only reads Bash commands')
  })

  it('the warning text carries the same guidance', () => {
    const f = gitFixture('data-warn')
    const r = runHook(`git -C ${f.rulesDir} switch some-branch`, f.root, f.env)
    expect(r.systemMessage).toContain('Edit or Write tool')
  })
})

describe('wt-live-config-tree-guard-hook — a subagent refusal under deny mode', () => {
  it('a subagent payload (agent_id set) for a deny-class command still gets permissionDecision deny', () => {
    const r = parityVerdict(`git -C ${live} checkout other`, home, { agent_id: 'worker' })
    expect(r.verdict).toBe('deny')
  })

  it('a subagent warn-class command gets context only, never a decision', () => {
    const r = parityVerdict(`git -C ${live} merge main`, home, { agent_id: 'worker' })
    expect(r.verdict).toBe('warn')
    expect(JSON.stringify(r.out)).not.toContain('permissionDecision')
  })
})

it.each([
  ['PostToolUse', 'Bash'], ['PreToolUse', 'Write'], ['PreToolUse', 'BashSuffix'],
])('ignores %s/%s carrying an otherwise matching live-tree command', (event, tool) => {
  const f = gitFixture('tool-filter')
  const result = spawnSync(process.execPath, [HOOK], { encoding: 'utf8', env: { ...f.env, WT_LIVE_CONFIG_TREE_GUARD_MODE: 'deny' },
    input: JSON.stringify({ hook_event_name: event, tool_name: tool, cwd: f.root, tool_input: { command: `git -C ${f.rulesDir} reset --hard` } }) })
  expect(result).toEqual({ status: 0, stdout: '', stderr: '' })
})

it.each([undefined, '', 'warn', 'off', 'deny'])('keeps mode fallback semantics for %s', (mode) => {
  const f = gitFixture('mode-fallback')
  const result = runHook(`git -C ${f.rulesDir} reset --hard`, f.root,
    { ...f.env, ...(mode === undefined ? {} : { WT_LIVE_CONFIG_TREE_GUARD_MODE: mode }) })
  expect(result.status).toBe(0)
  expect(result.decision).toBe(mode === 'deny' ? 'deny' : null)
  expect(Boolean(result.systemMessage)).toBe(mode === undefined || mode === '' || mode === 'warn')
})

it.each([undefined, '', 'linux', 'not-a-platform'])('keeps the platform fallback for %s', (platform) => {
  const f = literalCaseFixture('platform-default', 'home', '.Claude', 'Rules')
  const env = { ...f.env, ...(platform === undefined ? {} : caseSeam(platform)) }
  expect(runHook(`git -C ${gitBashPath(f.root)}/home/.Claude/Rules switch x`, f.root, env).stdout).toBe('')
})

it.each([undefined, '', 'configured'])('diagnoses config-directory fallback for %s', (override) => {
  const f = gitFixture('config-fallback')
  const configDir = join(f.root, 'configured')
  mkdirSync(join(configDir, 'rules'), { recursive: true })
  const env = { ...f.env, ...(override === undefined ? {} : { CLAUDE_CONFIG_DIR: override === '' ? '' : configDir }) }
  const result = spawnSync('/node', [HOOK, '--diagnose'], { encoding: 'utf8', env })
  const parsed = JSON.parse(result.stdout)
  expect(parsed.rulesDir).toBe(override === 'configured' ? join(configDir, 'rules') : join(f.home, '.claude', 'rules'))
  expect(parsed.isGitRepo).toBe(override !== 'configured')
  expect(parsed.active).toBe(override !== 'configured')
})

it('executes the public entry and real journal append in its private home', () => {
  const f = gitFixture('journal-wiring')
  const result = runHook(`git -C ${f.rulesDir} reset --hard`, f.root, f.env)
  expect(result.status).toBe(0)
  expect(result.systemMessage).toContain('LIVE CONFIG TREE')
  const journal = join(f.home, '.local', 'state', 'wt-guard-journal', '2026-W03.ndjson')
  const event = JSON.parse(files.readFileSync(journal, 'utf8'))
  expect(event.guard).toBe('wt-live-config-tree-guard-hook.mjs')
  expect(event.decision).toBe('warned')
  expect(event.reason).toBe(`git -C ${f.rulesDir} reset --hard`)
  // The command spells the directory for Git Bash; the journal records it as the host resolves it (backslashes on Windows).
  expect(event.cwd).toBe(join(f.home, '.claude', 'rules'))
})
