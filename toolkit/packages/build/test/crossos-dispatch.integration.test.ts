import { appendTo } from '../../../test-support/captured-output.mjs'
// Integration: real Git repositories, the installed pre-push guard, printed shell recipes and the installed dispatcher are the dependency under test.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { copyFileSync, cpSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { parse } from 'yaml'
// @ts-expect-error JS quality scanner
import { scanHostPrimitives } from '../../../scripts/host-primitive-census.mjs'
// @ts-expect-error JS scheduling policy
import { spawningTestFiles } from '../../../scripts/spawning-test-files.mjs'
// @ts-expect-error host adapter is a JS module
import { commandIO } from '../../../../plugin/bin/lib/host/command-io.mjs'
// @ts-expect-error JS plugin entrypoint
import { dispatch as liveDispatch } from '../../../../plugin/bin/lib/crossos-dispatch.mjs'
// @ts-expect-error JS plugin module
import { ciBranchFor, matchesHostPath } from '../../../../plugin/bin/lib/crossos-verdict.mjs'
import { crossosGhDouble } from './helpers/crossos-gh-double.js'
// Real Git fixtures and hook installs are slow on shared runners; the whole file keeps the original bound.
vi.setConfig({ testTimeout: 120_000 })

const root = resolve(import.meta.dirname, '../../../..')
const temporary: string[] = []
const sealedHome = mkdtempSync(join(tmpdir(), 'crossos-seal-'))
const env = { ...process.env, HOME: sealedHome, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0' }
afterAll(() => rmSync(sealedHome, { recursive: true, force: true }))
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }) })
function git(cwd: string, ...args: string[]) {
  // This helper prepares fixture state. Product pushes use commandIO.push and
  // explicit guard probes use spawnSync, so setup can skip the installed hook.
  const argv = args[0] === 'push' ? ['push', '--no-verify', ...args.slice(1)] : args
  const result = spawnSync('git', argv, { cwd, env, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr)
  return result.stdout.trim()
}
const { dispatch, fakeGh: fakeGhWith } = crossosGhDouble((cwd) => git(cwd, 'rev-parse', 'public/main'))
const fakeGh = (f: Fixture, conclusion?: string, status?: string) => fakeGhWith(f, commandIO, conclusion, status)

// The fixture repository is reached through a NON-canonical path, the way macOS (/var -> /private/var) and Windows
// runners (8.3 short names in TEMP) present it: git reports the canonical path, the test holds the other spelling.
// On POSIX a symlink reproduces that on every runner; Windows runners already present a short-name TEMP.
function scratchDir() {
  const real = mkdtempSync(join(tmpdir(), 'crossos-')); temporary.push(real)
  if (process.platform === 'win32') return real
  const link = `${real}-link`; symlinkSync(real, link); temporary.unshift(link)
  return link
}
// The authorization path exactly as the dispatcher and the hook resolve it (git --absolute-git-dir), never a spelling
// built from the fixture directory.
function authPathOf(dir: string) {
  return join(git(dir, 'rev-parse', '--absolute-git-dir'), 'wt-push-authorized.json')
}
function correlatedWorkflow(source: string) {
  return JSON.stringify({ ...parse(source), 'run-name': '${{ inputs.wt_dispatch_id }}',
    on: { workflow_dispatch: { inputs: { wt_dispatch_id: { type: 'string' } } } } })
}
const matrixWorkflow = JSON.stringify({ jobs: { matrix: { 'runs-on': '${{ matrix.os }}', strategy: {
  matrix: { include: ['ubuntu-latest', 'windows-latest', 'macos-latest'].map((os) => ({ os })) },
} } } })
function commitAll(dir: string, message: string, flags = '-qm') {
  if (flags === '-qm') git(dir, 'add', '.')
  git(dir, 'commit', flags, message)
  return git(dir, 'rev-parse', 'HEAD')
}
function fixture(directory?: string) {
  const dir = directory ?? scratchDir()
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.name', 'Fixture')
  git(dir, 'config', 'user.email', 'fixture@example.test')
  git(dir, 'config', 'commit.gpgsign', 'false')
  mkdirSync(join(dir, '.github/workflows'), { recursive: true })
  copyFileSync(join(root, '.github/cross-os-host-layer.json'), join(dir, '.github/cross-os-host-layer.json'))
  writeFileSync(join(dir, '.github/workflows/cross-os.yml'), correlatedWorkflow(matrixWorkflow))
  writeFileSync(join(dir, 'README.md'), 'base')
  const base = commitAll(dir, 'base')
  git(dir, 'branch', 'develop', base)
  mkdirSync(join(dir, 'plugin/bin'), { recursive: true })
  writeFileSync(join(dir, 'plugin/bin/host.mjs'), 'host')
  const host = commitAll(dir, 'host change')
  writeFileSync(join(dir, 'README.md'), 'docs')
  const docs = commitAll(dir, 'documentation', '-qam')
  return { dir, base, host, docs }
}
type Fixture = ReturnType<typeof fixture>
function output() { const lines: string[] = []; return { lines, print: appendTo(lines) } }
function publicFixture() {
  const f = fixture(); const bare = join(f.dir, 'public.git')
  git(f.dir, 'init', '-q', '--bare', bare)
  git(f.dir, 'remote', 'add', 'public', bare)
  git(f.dir, 'push', 'public', `${f.base}:refs/heads/main`)
  git(f.dir, 'fetch', 'public', 'main')
  const installed = spawnSync(process.execPath, [join(root, 'plugin/bin/wt-push-guard-install.mjs'), '--install', '--repo', f.dir, '--guard-remote', 'public'], { cwd: f.dir, env, encoding: 'utf8' })
  if (installed.status !== 0) throw Error(`fixture guard installation failed: ${installed.stderr}`)
  return f
}
// Recovery scenarios stay entirely local, including the non-dry-run refusal path.
function localOnlyIO() {
  return { ...commandIO, run(program: string, args: string[], opts: { cwd: string }) {
    expect(program, 'ancestry checks must not call gh').toBe('git')
    expect(['fetch', 'push', 'ls-remote']).not.toContain(args[0])
    const result = spawnSync(program, args, { ...opts, env, encoding: 'utf8' })
    return { status: result.status ?? 2, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  }, push() { throw new Error('ancestry scenarios must not push') } }
}
function advanceDevelop(f: Fixture, from: string) {
  git(f.dir, 'checkout', '-q', '--detach', from)
  git(f.dir, 'commit', '--allow-empty', '-qm', 'advance develop')
  const tip = git(f.dir, 'rev-parse', 'HEAD')
  git(f.dir, 'branch', '-f', 'develop', tip)
  return tip
}
const shellArgument = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
function executeRecoveryRecipe(text: string, cwd: string, preview: string, branch: string) {
  const commands = text.split('\n').filter((line) => /^(?:# )?(?:git |node )/.test(line))
  expect(commands, 'refusal must print three executable recovery commands').toHaveLength(3)
  let finalOutput = ''
  for (const [index, printed] of commands.entries()) {
    const command = printed.replaceAll('<dir>', shellArgument(preview)).replaceAll('<branch>', shellArgument(branch))
    const result = spawnSync('bash', ['-c', command + (index === 2 ? ' --dry-run --repo-slug owner/repo' : '')], {
      cwd, env: { ...env, GIT_MERGE_AUTOEDIT: 'no' }, encoding: 'utf8',
    })
    expect(result.status, `${command}\n${result.stdout}\n${result.stderr}`).toBe(0)
    finalOutput = result.stdout
  }
  return finalOutput
}
function recoveryFixture(directory?: string) {
  const f = fixture(directory)
  const tip = advanceDevelop(f, f.base)
  git(f.dir, 'update-ref', 'refs/remotes/public/main', f.base)
  return { ...f, tip, outside: fixture().dir, preview: join(scratchDir(), 'preview merge') }
}

describe('cross-OS fixture publication', () => {
  it('prepares a completed-run branch without launching the installed push guard', () => {
    const f = publicFixture(); const auth = authPathOf(f.dir)
    const branch = ciBranchFor(f.host)
    writeFileSync(auth, JSON.stringify({ commits: [f.host] }))
    git(f.dir, 'push', 'public', `${f.host}:refs/heads/${branch}`)
    expect(git(f.dir, 'ls-remote', '--heads', 'public', `refs/heads/${branch}`)).toBe(`${f.host}\trefs/heads/${branch}`)
    expect(readdirSync(join(f.dir, '.git')).filter((name) => name.startsWith('wt-push-authorized.consumed-')),
      'fixture publication must not launch the installed push guard').toEqual([])
    expect(existsSync(auth), 'fixture publication must leave guard authorization unconsumed').toBe(true)
  })
})

describe('cross-OS recovery path bytes', () => {
  it.skipIf(process.platform === 'win32')('preserves a real repository root ending in carriage return', async () => {
    const directory = join(scratchDir(), 'selected\r'); mkdirSync(directory)
    const f = recoveryFixture(directory); const out = output(); const io = localOnlyIO()
    const rootOutput = io.run('git', ['rev-parse', '--show-toplevel'], { cwd: f.dir }).stdout
    expect(rootOutput.endsWith('\r\n')).toBe(true)
    expect(await liveDispatch(['decide', '--repo', f.dir, '--merge', f.host], { io, print: out.print })).toBe(2)
    const text = out.lines.join('\n')
    expect(text, 'printed root must retain the filename carriage return').toContain(`git -C ${shellArgument(rootOutput.slice(0, -1))} worktree add`)
    expect(executeRecoveryRecipe(text, f.outside, f.preview, f.host)).toContain('RESULT: dry-run')
    expect(git(f.preview, 'merge-base', '--is-ancestor', f.tip, 'HEAD')).toBe('')
  })
})

describe('cross-OS recovery without a worktree', () => {
  it.each(['bare', 'administrative'])('keeps the ancestry refusal and usable recipe for a %s repository', async (kind) => {
    const f = recoveryFixture(); const out = output()
    const selected = kind === 'bare' ? join(scratchDir(), 'selected.git') : join(f.dir, '.git')
    if (kind === 'bare') git(f.dir, 'clone', '-q', '--bare', f.dir, selected)
    expect(await liveDispatch(['decide', '--repo', selected, '--merge', f.host], { io: localOnlyIO(), print: out.print })).toBe(2)
    const text = out.lines.join('\n')
    expect(text).toContain(`commit ${f.host} does not contain current local develop tip ${f.tip}; refusing decide.`)
    expect(text).toContain('Cannot resolve selected repository root: fatal: this operation must be run in a work tree')
    expect(text).toContain('Replace <repository> with an absolute repository path, shell-quoted.')
    expect(text).toContain('git -C <repository> worktree add --detach <dir> develop')
    expect(out.lines.at(-1)).toBe('RESULT: error')
    expect(executeRecoveryRecipe(text.replaceAll('<repository>', shellArgument(f.dir)), f.outside, f.preview, f.host)).toContain('RESULT: dry-run')
  })
})

describe('cross-OS installed recovery', () => {
  it('executes recovery with the dispatcher installed under a shell-special path', () => {
    const f = recoveryFixture()
    const installed = join(scratchDir(), "installed ' $tool; &", 'bin')
    cpSync(join(root, 'plugin/bin'), installed, { recursive: true })
    const result = spawnSync(process.execPath, [join(installed, 'wt-crossos-dispatch.mjs'), 'decide', '--repo', f.dir, '--merge', f.host], {
      cwd: f.outside, env, encoding: 'utf8',
    })
    expect(result.status, result.stdout + result.stderr).toBe(2)
    expect(executeRecoveryRecipe(result.stdout, f.outside, f.preview, f.host), 'installed dispatcher must execute as one shell argument').toContain('RESULT: dry-run')
  })
})

describe('cross-OS printed recovery', () => {
  it.each(['absolute', 'relative'])('executes the printed recipe from another repository with a %s repo path', async (mode) => {
    const directory = join(scratchDir(), "target ' $repo; &" + (process.platform === 'win32' ? '' : ' '))
    mkdirSync(directory)
    const f = fixture(directory); const outside = fixture(); const out = output()
    const tip = advanceDevelop(f, f.base)
    const branch = "feature's-$topic"
    git(f.dir, 'branch', branch, f.host)
    git(f.dir, 'update-ref', 'refs/remotes/public/main', f.base)
    const preview = join(scratchDir(), "preview ' $merge; &")
    const before = git(outside.dir, 'worktree', 'list', '--porcelain')
    const previous = process.cwd()
    process.chdir(outside.dir)
    try {
      const repo = mode === 'absolute' ? f.dir : relative(outside.dir, f.dir)
      expect(await liveDispatch(['decide', '--repo', repo, '--merge', f.host], { io: localOnlyIO(), print: out.print })).toBe(2)
    } finally { process.chdir(previous) }
    const finalOutput = executeRecoveryRecipe(out.lines.join('\n'), outside.dir, preview, branch)
    expect(finalOutput, 'printed dispatcher must run the recovered preview').toContain('RESULT: dry-run')
    expect(git(preview, 'merge-base', '--is-ancestor', tip, 'HEAD')).toBe('')
    expect(git(preview, 'merge-base', '--is-ancestor', f.host, 'HEAD')).toBe('')
    expect(git(preview, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toHaveLength(3)
    expect(git(outside.dir, 'worktree', 'list', '--porcelain')).toBe(before)
  })
})

describe('cross-OS host layer against the tracked tree', () => {
  it('reconciles every primitive and spawning test with a live host-layer glob', () => {
    const entries = JSON.parse(readFileSync(join(root, '.github/cross-os-host-layer.json'), 'utf8')).entries
    const globs = entries.map((entry: { glob: string; why: string }) => entry.glob)
    expect(new Set(globs).size).toBe(globs.length)
    for (const entry of entries) expect(entry.why.trim().length).toBeGreaterThan(0)
    const tracked = [...git(root, 'ls-files').split('\n'), '.github/cross-os-host-layer.json']
    for (const glob of globs) expect(tracked.some((file) => matchesHostPath(file, glob)), glob).toBe(true)
    for (const finding of scanHostPrimitives().findings) {
      expect(globs.some((glob: string) => matchesHostPath(`plugin/${finding.file}`, glob)), finding.file).toBe(true)
    }
    for (const file of spawningTestFiles) {
      expect(globs.some((glob: string) => matchesHostPath(`toolkit/${file}`, glob)), file).toBe(true)
    }
    // Shipped secondary plugins run their hooks and scripts on every OS; a change to any of their files must
    // trigger the matrix, whose suite drives their own tests (shipped-rules-on-demand.integration.test.ts).
    for (const file of tracked.filter((path) => path.startsWith('plugins/'))) {
      expect(globs.some((glob: string) => matchesHostPath(file, glob)), file).toBe(true)
    }
  })

  it('reads command output larger than the default execFile buffer', () => {
    const result = commandIO.run(process.execPath, ['-e', "process.stdout.write('x'.repeat(3*1024*1024))"], { cwd: root })
    expect(result.status).toBe(0)
    expect(result.stdout.length).toBe(3 * 1024 * 1024)
  })
})

describe('cross-OS real pre-push guard', () => {
  it('checks the pinned hook installed from this source tree', () => {
    const f = publicFixture()
    expect(readFileSync(join(f.dir, '.git/hooks/pre-push'), 'utf8')).toContain('wt-push-scope-check')
    expect(existsSync(join(f.dir, '.git/hooks/wt-push-guard/manifest.json'))).toBe(true)
    const auth = authPathOf(f.dir)
    writeFileSync(auth, JSON.stringify({ commits: git(f.dir, 'rev-list', `public/main..${f.host}`).split('\n') }))
    const push = spawnSync('git', ['push', 'public', `${f.host}:refs/heads/card/ci-${f.host.slice(0, 12)}`], { cwd: f.dir, env, encoding: 'utf8' })
    expect(push.status, push.stderr).toBe(0)
    rmSync(auth, { force: true })
    const refused = spawnSync('git', ['push', 'public', `${f.docs}:refs/heads/card/ci-${f.docs.slice(0, 12)}`], { cwd: f.dir, env, encoding: 'utf8' })
    expect(refused.status).not.toBe(0)
    expect(refused.stderr).toContain('single-use authorization missing')
  })

  it('runs the real public pre-push hook with exclusive authorization, then rejects a missing authorization', () => {
    const f = publicFixture()
    const auth = authPathOf(f.dir)
    writeFileSync(auth, JSON.stringify({ commits: git(f.dir, 'rev-list', `public/main..${f.host}`).split('\n') }))
    const push = spawnSync('git', ['push', 'public', `${f.host}:refs/heads/card/ci-${f.host.slice(0, 12)}`], { cwd: f.dir, env, encoding: 'utf8' })
    expect(push.status, push.stderr).toBe(0)
    expect(push.stderr + push.stdout).toMatch(/wt-push-scope-check: .*— OK/)
    rmSync(auth, { force: true })
    const refused = spawnSync('git', ['push', 'public', `${f.docs}:refs/heads/card/ci-${f.docs.slice(0, 12)}`], { cwd: f.dir, env, encoding: 'utf8' })
    expect(refused.status).not.toBe(0)
    expect(refused.stderr).toContain('single-use authorization missing')
  })
})

describe('cross-OS dispatch through the real pre-push guard', () => {
  it('permits replaying an already-public commit with empty authorized commits', async () => {
    const f = publicFixture(); const auth = authPathOf(f.dir)
    writeFileSync(auth, JSON.stringify({ commits: [f.host] }))
    git(f.dir, 'push', 'public', `${f.host}:refs/heads/main`)
    rmSync(auth, { force: true })
    git(f.dir, 'fetch', 'public', 'main')
    const out = output()
    expect(await dispatch(['run', '--merge', f.host, '--repo', f.dir, '--repo-slug', 'owner/repo'], { io: fakeGh(f).io, print: out.print }), out.lines.join('\n')).toBe(0)
    expect(out.lines.at(-1)).toBe('RESULT: green')
  })

  it('pushes with the real hook, pins the dispatch repository, collects a red job full log and deletes the branch', async () => {
    const f = publicFixture(); const { io, calls } = fakeGh(f, 'failure'); const out = output()
    const code = await dispatch(['run', '--merge', f.host, '--repo', f.dir, '--repo-slug', 'owner/repo'], { io, print: out.print })
    expect(code, out.lines.join('\n')).toBe(1)
    expect(out.lines).toContain('FAILED TEST [gating step: Test (macOS shard 2/2)] packages/build/test/sdk-pilot-lifecycle-server.test.ts > runner-hosted SDK pilot lifecycle > the shipped launcher keeps ordinary descendants in the terminated lane group [requires POSIX process groups and modes]')
    expect(out.lines.join('\n')).toContain('BLOCKER: host-layer merge')
    expect(out.lines.at(-1)).toBe('RESULT: red')
    expect(calls.some((args) => args.includes('--job') && args.includes('--log'))).toBe(true)
    expect(git(f.dir, 'ls-remote', '--heads', 'public', `refs/heads/card/ci-${f.host.slice(0, 12)}`)).toBe('')
    expect(readFileSync(join(f.dir, '.git/wt-crossos', `${f.host}.card.md`), 'utf8')).toContain('matrix (macos-latest)')
    expect(() => readFileSync(authPathOf(f.dir))).toThrow()
  })
})

function recordedCollection() {
  const f = publicFixture(); const store = join(f.dir, '.git/wt-crossos'); mkdirSync(store)
  const path = join(store, `${f.host}.json`)
  const record = { sha: f.host, runId: 23, workflow: 'cross-os.yml', branch: ciBranchFor(f.host), url: 'https://github.com/owner/repo/actions/runs/23', status: 'timed_out' }
  writeFileSync(path, JSON.stringify(record))
  const io = { ...fakeGh(f).io, push() { return { status: 0, stdout: '', stderr: '' } } }
  return { f, path, io }
}
function recoveryArgv(text: string, cwd: string) {
  const command = text.split('\n').find((line) => line.startsWith('node '))
    ?? text.split('collect with ')[1]?.split('\n')[0]
  expect(command, 'timeout must print an executable recovery command').toBeTruthy()
  const capture = `node() { command node -e 'process.stdout.write(JSON.stringify(process.argv.slice(1)))' "$@"; }; ${command}`
  const result = spawnSync('bash', ['-c', capture], { cwd, env, encoding: 'utf8' })
  expect(result.status, result.stdout + result.stderr).toBe(0)
  return JSON.parse(result.stdout) as string[]
}

describe('cross-OS timeout recovery', () => {
  it.each(['absolute', 'relative'])('executes recovery from outside the selected worktree with a %s repo path', async (mode) => {
    const c = recordedCollection(); const out = output(); const outside = scratchDir()
    const selected = join(scratchDir(), "selected ' $repo; &")
    git(c.f.dir, 'worktree', 'add', '--detach', selected, c.f.host)
    const previous = process.cwd(); let clock = 0
    process.chdir(outside)
    try {
      const repo = mode === 'absolute' ? selected : relative(outside, selected)
      const io = { ...c.io, ...fakeGh(c.f, '', 'in_progress').io, now: () => clock += 1000 }
      expect(await dispatch(['collect', '--merge', c.f.host, '--repo', repo, '--repo-slug', 'owner/repo', '--workflow', 'cross-os.yml', '--timeout-min', '0.000001'], { io, print: out.print })).toBe(4)
      const argv = recoveryArgv(out.lines.join('\n'), outside)
      expect(isAbsolute(argv[0]!), 'recovery dispatcher path must be absolute').toBe(true)
      expect(existsSync(argv[0]!)).toBe(true)
      expect(argv[0]).toBe(join(root, 'plugin/bin/wt-crossos-dispatch.mjs'))
      const recoveredRepo = argv[argv.indexOf('--repo') + 1]!
      expect(isAbsolute(recoveredRepo), 'recovery repository path must be absolute').toBe(true)
      expect(git(recoveredRepo, 'rev-parse', '--absolute-git-dir'), 'recovery must pin the selected repository').toBe(git(selected, 'rev-parse', '--absolute-git-dir'))
      expect(argv[argv.indexOf('--repo-slug') + 1]).toBe('owner/repo')
      expect(argv[argv.indexOf('--workflow') + 1]).toBe('cross-os.yml')
      expect(out.lines.join('\n')).toContain('POSIX shell; Git Bash on Windows')
      const recovered = output()
      expect(await dispatch(argv.slice(1), { io: c.io, print: recovered.print }), recovered.lines.join('\n')).toBe(0)
      expect(recovered.lines.at(-1)).toBe('RESULT: green run=23')
      expect(JSON.parse(readFileSync(c.path, 'utf8')).branchDeleted).toBe(true)
      expect(existsSync(join(outside, '.git'))).toBe(false)
    } finally { process.chdir(previous) }
  })
})
