// Integration: real Git configuration must not execute planted fsmonitor hooks, and its default adapter must harden every call.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
// @ts-expect-error runtime .mjs helper
import { withRepositoryInstructions } from '../../../../plugin/bin/lib/sdk-role-profile.mjs'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'repository-default-')); roots.push(root)
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' }
  writeFileSync(env.GIT_CONFIG_GLOBAL, '')
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', ...args], { cwd: root, env, encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    return result.stdout.trim()
  }
  git('init', '-q')
  writeFileSync(join(root, 'CLAUDE.md'), 'G\n')
  git('add', 'CLAUDE.md'); git('commit', '-qm', 'base')
  return { root, git }
}

it.skipIf(process.platform === 'win32')('F5 the hardened git flags keep a planted core.fsmonitor from running (POSIX sh fsmonitor script)', () => {
  const { root, git } = fixture()
  const sentinel = join(root, 'fsmonitor-ran'), script = join(root, 'fsmonitor.sh')
  writeFileSync(script, `#!/bin/sh\ntouch ${JSON.stringify(sentinel)}\nprintf '\\0'\n`); chmodSync(script, 0o755)
  git('config', 'core.fsmonitor', script)
  git('config', 'core.hooksPath', join(root, 'hooks'))
  expect(withRepositoryInstructions(root, 'THE BRIEF')).toContain('BEGIN repository guide')
  expect(existsSync(sentinel)).toBe(false)
})

it.skipIf(process.platform === 'win32')('F5 every host git call carries the hardening flags (POSIX sh PATH shim)', () => {
  const { root } = fixture()
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
  const shimDir = join(root, 'shim'); mkdirSync(shimDir)
  const log = join(root, 'git-argv.log')
  writeFileSync(join(shimDir, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(realGit)} "$@"\n`); chmodSync(join(shimDir, 'git'), 0o755)
  const previous = process.env.PATH
  process.env.PATH = `${shimDir}:${previous}`
  try { expect(withRepositoryInstructions(root, 'THE BRIEF')).toContain('BEGIN repository guide') }
  finally { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous }
  const calls = readFileSync(log, 'utf8').trim().split('\n')
  expect(calls.length).toBeGreaterThanOrEqual(4)
  expect(calls.every((call) => call.startsWith('-c core.fsmonitor=false -c core.hooksPath=/dev/null '))).toBe(true)
})
