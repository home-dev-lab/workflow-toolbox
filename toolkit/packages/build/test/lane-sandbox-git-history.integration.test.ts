// Real Git directory discovery and Linux mount enforcement are the dependencies these cases verify.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
// @ts-expect-error ESM runtime module
import { resolveLaneSandbox } from '../../../../plugin/bin/lib/host/lane-sandbox.mjs'
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const bwrapWorks = process.platform === 'linux' && spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-all', '--', 'true'], { stdio: 'ignore' }).status === 0
function git(cwd: string, ...args: string[]) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-C', cwd, ...args], { encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(0); return result.stdout.trim()
}
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'history-integration-'))); roots.push(root)
  const repo = join(root, 'repo'), home = join(root, 'home'); mkdirSync(repo); mkdirSync(home)
  git(repo, 'init')
  const object = join(repo, '.git/objects/placeholder'); writeFileSync(object, 'placeholder history')
  return { root, repo, home, object }
}
function plan(f: ReturnType<typeof fixture>, cwd = f.repo, extra = {}) {
  const fs = {
    exists: (file: string) => file === '/usr/bin/bwrap' || file.endsWith('broker.sock') || existsSync(file),
    realpath: (file: string) => { try { return realpathSync(file) } catch { return null } },
    isFile: (file: string) => { try { return statSync(file).isFile() } catch { return false } },
    isDir: (file: string) => { try { return statSync(file).isDirectory() } catch { return false } },
    isExecutable: () => true,
    readText: (file: string) => { try { return file.startsWith(f.root) ? readFileSync(file, 'utf8') : null } catch { return null } },
    ensureDir: (file: string) => mkdirSync(file, { recursive: true }), ensureFile() {}, copy() {},
    identity: (file: string) => { const value = statSync(file); return `${value.dev}:${value.ino}` },
  }
  return resolveLaneSandbox({ profile: 'opencode', bin: process.execPath, cwd, readonlyCwd: true, hideGitHistory: true,
    platform: 'linux', bwrap: '/usr/bin/bwrap', socat: null, probe: () => ({ ok: true }), fs,
    env: { HOME: f.home, PATH: '/usr/bin:/bin' }, optionEnv: {}, runtimeParent: f.root,
    spawnFn: () => ({ kill() {}, once() {} }), ...extra })
}
it.skipIf(!bwrapWorks)('a real bubblewrap child cannot read objects or an explicitly named history file', ctx => {
  if (!bwrapWorks) ctx.skip('bubblewrap cannot create a sandbox on this host')
  const f = fixture(), p = plan(f)
  try {
    const [command, args] = p.wrap('/bin/cat', [f.object]), result = spawnSync(command, args, { encoding: 'utf8' })
    expect(result.status, result.stderr).not.toBe(0); expect(result.stdout).not.toContain('placeholder history')
    const [probe, probeArgs] = p.wrap('/bin/cat', [join(f.repo, '.git/config')])
    expect(spawnSync(probe, probeArgs, { encoding: 'utf8' }).status).not.toBe(0)
    expect(p.unreadable([[f.object]])).toEqual([{ path: f.object, reason: null }])
    expect(p.unreadable([[f.object]], { exempt: [f.object] })).toEqual([{ path: f.object, reason: null }])
  } finally { p.dispose() }
})
it.skipIf(!bwrapWorks)('a real linked-worktree probe cannot read either git directory or its pointer', () => {
  const f = fixture()
  git(f.repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '--allow-empty', '-m', 'fixture')
  const linked = join(f.root, 'linked'); git(f.repo, 'worktree', 'add', '--detach', linked)
  const gitdir = git(linked, 'rev-parse', '--absolute-git-dir'), p = plan(f, linked, { paths: { readable: [f.repo] } })
  try { for (const file of [f.object, join(gitdir, 'HEAD'), join(linked, '.git')]) expect(p.unreadable([[file]])).toEqual([{ path: file, reason: null }]) }
  finally { p.dispose() }
})
it.skipIf(!bwrapWorks)('late caller binds through an alias cannot reopen history', () => {
  const f = fixture(), alias = join(f.root, 'history-alias'); symlinkSync(join(f.repo, '.git'), alias, 'dir')
  const p = plan(f, f.repo, { paths: { readable: [alias] } })
  try {
    const args = p.wrap('/bin/true', [])[1]
    expect(args.some((flag: string, index: number) => flag === '--tmpfs' && args[index + 1] === alias && args[index + 2] === '--remount-ro')).toBe(true)
    expect(p.unreadable([[join(alias, 'objects/placeholder')]])).toEqual([{ path: join(alias, 'objects/placeholder'), reason: null }])
  } finally { p.dispose() }
})
