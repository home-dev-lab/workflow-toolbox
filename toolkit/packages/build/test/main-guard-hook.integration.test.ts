// integration: real concurrent processes must atomically claim one filesystem allowance.
import { spawn, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'main-guard-race-')); roots.push(home)
  const state = join(home, '.local/state/wt-main-guard'); mkdirSync(state, { recursive: true })
  const command = 'git push origin --delete stale-branch'
  writeFileSync(join(state, 'allow-once.json'), JSON.stringify({ command, reason: 'branch owner approved this exact deletion' }))
  const run = (id: string) => {
    const child = spawn(process.execPath, [resolve(import.meta.dirname, '../../../../plugin/bin/wt-main-guard-hook.mjs')], {
      stdio: ['pipe', 'pipe', 'pipe'], env: sealedPluginCliEnv(home, { HOME: home, CLAUDE_CONFIG_DIR: undefined,
        CLAUDE_PLUGIN_DATA: undefined, XDG_STATE_HOME: join(home, '.local/state'), NODE_ENV: 'test', WT_MAIN_GUARD_TEST_AFTER_READ_MS: '200' }),
    })
    let stdout = '', stderr = ''
    child.stdout.on('data', (chunk) => { stdout += String(chunk) }); child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    child.stdin.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: home, tool_use_id: id }))
    return new Promise((resolve) => child.once('exit', (status) => resolve({ denied: stdout.includes('"deny"'), stdout, stderr, status })))
  }
  return { run }
}

it('atomically lets exactly one of two different concurrent tool calls claim one allowance', async () => {
  const f = fixture()
  const results = await Promise.all([f.run('call-a'), f.run('call-b')]) as Array<{ denied: boolean }>
  expect(results.filter((result) => !result.denied), JSON.stringify(results)).toHaveLength(1)
  expect(results.filter((result) => result.denied), JSON.stringify(results)).toHaveLength(1)
})

it('lets duplicate concurrent registrations of the same tool call agree', async () => {
  const f = fixture()
  const results = await Promise.all([f.run('same-call'), f.run('same-call')])
  expect(results, JSON.stringify(results)).toEqual([
    expect.objectContaining({ denied: false, status: 0 }), expect.objectContaining({ denied: false, status: 0 }),
  ])
})

function repository() {
  const home = mkdtempSync(join(tmpdir(), 'main-guard-git-')); roots.push(home)
  const repo = join(home, 'repo'); mkdirSync(repo)
  const env = sealedPluginCliEnv(home, { HOME: home, CLAUDE_CONFIG_DIR: undefined,
    CLAUDE_PLUGIN_DATA: undefined, XDG_STATE_HOME: join(home, '.local/state'),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_PARAMETERS: undefined,
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' })
  const git = (args: string[]) => {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', env })
    expect(result.status, result.stderr).toBe(0)
  }
  git(['init', '-q', '-b', 'main']); writeFileSync(join(repo, 'f.txt'), 'x')
  git(['add', '.']); git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture'])
  const run = (command: string) => spawnSync(process.execPath,
    [resolve(import.meta.dirname, '../../../../plugin/bin/wt-main-guard-hook.mjs')], { encoding: 'utf8', env,
      input: JSON.stringify({ tool_name: 'Bash', cwd: repo, tool_input: { command } }) })
  return { home, repo, git, run }
}

it('does not execute repository hooks while inspecting a merge INTO main', () => {
  const f = repository(), marker = join(f.home, 'hook-ran'), hooks = join(f.repo, 'hooks')
  mkdirSync(hooks); writeFileSync(join(hooks, 'post-checkout'), `#!/bin/sh\n: > "${marker}"\n`)
  chmodSync(join(hooks, 'post-checkout'), 0o755)
  f.git(['config', 'core.hooksPath', hooks]); f.git(['branch', 'feature'])
  const result = f.run('git merge feature')
  expect(result.status).toBe(0); expect(result.stdout).toBe(''); expect(existsSync(marker)).toBe(false)
})

it('does not execute repository fsmonitor configuration while inspecting a dirty worktree', () => {
  const f = repository(), marker = join(f.home, 'fsmonitor-ran'), monitor = join(f.repo, 'monitor.sh')
  writeFileSync(monitor, `#!/bin/sh\n: > "${marker}"\n`); chmodSync(monitor, 0o755)
  f.git(['config', 'core.fsmonitor', monitor]); writeFileSync(join(f.repo, 'f.txt'), 'dirty')
  expect(f.run('git reset --hard HEAD').status).toBe(0)
  expect(existsSync(marker)).toBe(false)
})

it('never executes command-bearing repository configuration or attributes on any Git read path', () => {
  const f = repository(), marker = join(f.home, 'repository-command-ran'), command = join(f.home, 'mark.sh'), hooks = join(f.repo, 'hooks')
  writeFileSync(command, `#!/bin/sh\nprintf '%s\\n' "$1" >> "${marker}"\n`); chmodSync(command, 0o755)
  mkdirSync(hooks); writeFileSync(join(hooks, 'pre-commit'), `#!/bin/sh\n"${command}" hooksPath\n`); chmodSync(join(hooks, 'pre-commit'), 0o755)
  writeFileSync(join(f.repo, '.gitattributes'), 'f.txt filter=probe diff=probe\n')
  const configs: Array<[string, string]> = [
    ['core.fsmonitor', `${command} fsmonitor`], ['core.hooksPath', hooks],
    ['filter.probe.clean', `${command} clean`], ['filter.probe.smudge', `${command} smudge`], ['filter.probe.process', `${command} process`],
    ['diff.probe.textconv', `${command} textconv`], ['diff.probe.command', `${command} diff-command`],
    ['core.pager', `${command} pager`], ['core.sshCommand', `${command} ssh`],
    ['credential.helper', `!${command} credential`], ['gpg.program', `${command} gpg`],
  ]
  for (const [key, value] of configs) f.git(['config', key, value])
  writeFileSync(join(f.repo, 'f.txt'), 'y')
  const old = new Date(1_797_000_000_000); utimesSync(join(f.repo, 'f.txt'), old, old)
  expect(f.run('git merge feature').status).toBe(0)
  expect(f.run('git reset --hard HEAD').status).toBe(0)
  expect(existsSync(marker)).toBe(false)
})
