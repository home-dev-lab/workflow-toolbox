// Integration: each case's purpose is what only a real process shows: exec, signals, inherited streams, interpreter options.
import { spawn, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { privateAdoptCli, privateAdoptEnv } from './helpers/private-adopt-cli.js'
// @ts-expect-error dependency-free Node locks are also run directly before the suite
import { processLocks, runFixLock } from './helpers/adopt-shim-fix-locks.mjs'

const REPO = fileURLToPath(new URL('../../../..', import.meta.url))
const INSTALLER = process.env.WT_SHIM_INSTALLER ?? join(REPO, 'plugin/skills/adopt/scripts/install.mjs')
const FILES = ['wt-lane.mjs', 'wt-lane-wait.mjs', 'wt-arc-watch.mjs', 'wt-quota-watch.mjs']
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wt-script-shim-'))); roots.push(root)
  const config = join(root, 'config'), project = join(root, 'project'), scripts = join(config, 'scripts')
  mkdirSync(join(config, 'plugins'), { recursive: true }); mkdirSync(project)
  const env = privateAdoptEnv(root, { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: config, CLAUDE_PROJECT_DIR: project })
  const plugin = fakePlugin(root, 'installed')
  cpSync(join(REPO, 'plugin/bin/lib'), join(plugin, 'bin/lib'), { recursive: true })
  registry(config, [{ scope: 'user', installPath: plugin }])
  return { root, config, project, scripts, plugin, env }
}
function fakePlugin(root: string, label: string, name = 'workflow-toolbox') {
  const plugin = join(root, label)
  mkdirSync(join(plugin, '.claude-plugin'), { recursive: true }); mkdirSync(join(plugin, 'bin'))
  writeFileSync(join(plugin, '.claude-plugin/plugin.json'), JSON.stringify({ name, version: '1.0.0' }))
  for (const file of FILES) writeFileSync(join(plugin, 'bin', file), `process.stdout.write(${JSON.stringify(label)});`)
  return plugin
}
function registry(config: string, entries: object | object[], wrapped = true) {
  const plugins = { 'workflow-toolbox@fixture': entries }
  writeFileSync(join(config, 'plugins/installed_plugins.json'), JSON.stringify(wrapped ? { plugins } : plugins))
}
function install(f: ReturnType<typeof fixture>, ...extra: string[]) {
  return privateAdoptCli(process.execPath, [INSTALLER, '--set', 'scripts', '--install', '--dir', f.scripts, ...extra], { env: f.env, cwd: f.project, encoding: 'utf8' })
}
function adopt(f: ReturnType<typeof fixture>) {
  const result = install(f); expect(result.status, result.stdout + result.stderr).toBe(0)
}
function run(f: ReturnType<typeof fixture>, file: string, args: string[] = []) {
  return spawnSync(process.execPath, [join(f.scripts, file), ...args], { env: f.env, cwd: f.project })
}

// A private home by default: a lock that passes none must not let the child resolve the account's home.
const realProcess = (args: string[], options: { env: NodeJS.ProcessEnv }) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'wt-shim-home-'))); roots.push(home)
  return spawnSync(process.execPath, args, {
    ...options, timeout: 15_000,
    env: { PATH: process.env.PATH, ...options.env, HOME: options.env.HOME ?? home, CLAUDE_CONFIG_DIR: options.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude') },
  })
}

describe('adopted script review regression locks, on a real interpreter', () => {
  for (const name of processLocks as string[]) {
    it.skipIf(process.platform === 'win32' && name === 'non executable interpreter preflight')(name, () => { runFixLock(name, { host: realProcess }) })
  }
})

describe('adopted script shim passthrough', () => {
  it.each(FILES)('preserves argv, bytes, cwd, env, and exit codes through %s', (file) => {
    const f = fixture(); adopt(f)
    writeFileSync(join(f.plugin, 'bin', file), `import fs from 'node:fs'; fs.writeSync(1, Buffer.from([0,255,10])); fs.writeSync(2, Buffer.from([254,0,10])); fs.writeSync(1, JSON.stringify({argv:process.argv.slice(2), target:process.argv[1], cwd:process.cwd(), env:process.env.SHIM_SENTINEL})); process.exit(Number(process.argv[2]));`)
    f.env.SHIM_SENTINEL = 'verbatim value'
    for (const code of [0, 7]) {
      const args = [String(code), '', 'a b', '--quoted="x"', 'λ']
      const actual = run(f, file, args)
      const direct = spawnSync(process.execPath, [join(f.plugin, 'bin', file), ...args], { env: f.env, cwd: f.project })
      expect(actual.status).toBe(code); expect(actual.stdout).toEqual(direct.stdout); expect(actual.stderr).toEqual(direct.stderr)
    }
  })
})

async function liveShim(f: ReturnType<typeof fixture>, preload?: string) {
  const child = spawn(process.execPath, [...(preload ? ['--import', pathToFileURL(preload).href] : []), join(f.scripts, FILES[0]!)], { env: f.env, cwd: f.project, stdio: ['ignore', 'pipe', 'pipe'] })
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal }))
  })
  const ready = await new Promise<number>((resolve, reject) => {
    const timeout = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('shim readiness timed out')) }, 30_000)
    child.stdout.once('data', (data: Buffer) => { clearTimeout(timeout); resolve(Number(data.toString().trim())) })
    child.once('error', (error) => { clearTimeout(timeout); reject(error) })
  })
  const watchdog = setTimeout(() => { child.kill('SIGKILL'); try { process.kill(ready, 'SIGKILL') } catch { /* already reaped */ } }, 30_000)
  void closed.finally(() => clearTimeout(watchdog))
  return { child, closed, ready }
}
describe('shim process lifecycle', () => {
  it.skipIf(process.platform === 'win32' || typeof process.execve !== 'function')('execve keeps the pid and canonical argv[1], including after SIGKILL', async () => {
    const f = fixture(); adopt(f)
    writeFileSync(join(f.plugin, 'bin', FILES[0]!), 'process.stdout.write(String(process.pid)); setInterval(() => {}, 1000)')
    const { child, closed, ready } = await liveShim(f)
    try { expect(ready).toBe(child.pid) } finally {
      child.kill('SIGKILL')
      if (ready !== child.pid) { try { process.kill(ready, 'SIGKILL') } catch { /* already reaped */ } }
    }
    expect(await closed).toEqual({ code: null, signal: 'SIGKILL' })
    expect(() => process.kill(ready, 0)).toThrow()
  })
  it.each([0, 9])('fallback inherits output and preserves exit %s', (code) => {
    const f = fixture(); adopt(f); const preload = join(f.root, 'no-execve.mjs')
    writeFileSync(preload, 'process.execve = undefined')
    writeFileSync(join(f.plugin, 'bin', FILES[0]!), `process.stdout.write('fallback'); process.stderr.write('error'); process.exit(${code})`)
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, join(f.scripts, FILES[0]!)], { env: f.env })
    expect(result.status).toBe(code); expect(result.stdout.toString()).toBe('fallback'); expect(result.stderr.toString()).toBe('error')
  })
  it.skipIf(process.platform === 'win32').each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('fallback forwards %s, reaps the child, and re-raises without its handlers', async (signal) => {
    const f = fixture(); adopt(f); const preload = join(f.root, 'no-execve.mjs')
    writeFileSync(preload, 'process.execve = undefined')
    writeFileSync(join(f.plugin, 'bin', FILES[0]!), 'process.stdout.write(String(process.pid)); setInterval(() => {}, 1000)')
    const { child, closed, ready } = await liveShim(f, preload)
    try { expect(ready).not.toBe(child.pid); child.kill(signal); expect(await closed).toEqual({ code: null, signal }) }
    finally { try { process.kill(ready, 'SIGKILL') } catch { /* already reaped */ } child.kill('SIGKILL') }
    expect(() => process.kill(ready, 0)).toThrow()
  })
  it.skipIf(process.platform === 'win32')('fallback faithfully reports a child that kills itself with SIGTERM', () => {
    const f = fixture(); adopt(f); const preload = join(f.root, 'no-execve.mjs')
    writeFileSync(preload, 'process.execve = undefined')
    writeFileSync(join(f.plugin, 'bin', FILES[0]!), "process.kill(process.pid, 'SIGTERM')")
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, join(f.scripts, FILES[0]!)], { env: f.env })
    expect(result.status).toBe(null); expect(result.signal).toBe('SIGTERM')
  })
})
