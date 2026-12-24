// Integration: each case's purpose is a real process (two installers racing, or an installed shim run by node).
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { spawn, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { privateAdoptCli, privateAdoptEnv } from './helpers/private-adopt-cli.js'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const SCRIPT = join(REPO_ROOT, 'plugin/skills/adopt/scripts/install.mjs')
const ENV_ROOT = mkdtempSync(join(tmpdir(), 'wt-adopt-installer-int-env-'))
const INSTALLER_ENV: NodeJS.ProcessEnv = privateAdoptEnv(ENV_ROOT, { CLAUDE_PLUGIN_ROOT: join(REPO_ROOT, 'plugin') })
const RULE = 'wt-delegation-ladder.md'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
afterAll(() => rmSync(ENV_ROOT, { recursive: true, force: true }))
function mkDir(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wt-adopt-int-')))
  roots.push(root)
  return root
}
function install(args: string[], dir: string): void {
  const res = privateAdoptCli(process.execPath, [SCRIPT, ...args, '--dir', dir], { encoding: 'utf8', env: INSTALLER_ENV })
  expect(res.status, res.stderr).toBe(0)
}

// Same aging as the unit file: older version, older body, fingerprint restamped so the copy is unedited.
function ageRuleCopy(file: string): void {
  const body = readFileSync(join(REPO_ROOT, 'plugin/rules', RULE), 'utf8') + '\nA PARAGRAPH SINCE REWRITTEN UPSTREAM\n'
  const fp = createHash('sha256').update(body, 'utf8').digest('hex').slice(0, 12)
  const banner = readFileSync(file, 'utf8').split('\n').find((line) => line.includes('installed from workflow-toolbox'))!
    .replace(/v\d+\.\d+\.\d+/, 'v0.0.1').replace(/content sha256:[0-9a-f]{12}/, `content sha256:${fp}`)
    .replace(/ (?:head sha256:[0-9a-f]{12}|kept sha256:[0-9a-f]{12} spec sha256:[0-9a-f]{12})(?= by the adopt skill)/, '')
  writeFileSync(file, `${banner}\n\n${body}`)
}

function refreshChild(dir: string): Promise<{ status: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, '--install', '--refresh-only', '--file', RULE, '--dir', dir], {
      env: INSTALLER_ENV, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (chunk) => { output += chunk })
    child.stderr.on('data', (chunk) => { output += chunk })
    child.once('error', reject)
    child.once('close', (status) => resolve({ status, output }))
  })
}

describe('adopt installer — concurrent publication', () => {
  it('concurrent refresh-only processes publish complete identical files without temp leftovers', async () => {
    const dir = mkDir()
    install(['--install'], dir)
    const rule = join(dir, RULE)
    const expected = readFileSync(rule, 'utf8')
    for (let iteration = 0; iteration < 5; iteration++) {
      ageRuleCopy(rule)
      const children = await Promise.all([refreshChild(dir), refreshChild(dir)])
      expect(children.map((child) => child.status), children.map((child) => child.output).join('\n---\n')).toEqual([0, 0])
      expect(readFileSync(rule, 'utf8')).toBe(expected)
      expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([])
    }
  })
})

describe('adopt installer — installed scripts run', () => {
  it('the installed wt-lane launcher and its waiter answer --help', () => {
    const d = mkDir()
    install(['--set', 'scripts', '--install'], d)
    const help = spawnSync(process.execPath, [join(d, 'wt-lane.mjs'), '--help'], { encoding: 'utf8', env: INSTALLER_ENV })
    expect(help.status, help.stderr).toBe(0)
    const waitHelp = spawnSync(process.execPath, [join(d, 'wt-lane-wait.mjs'), '--help'], { encoding: 'utf8', env: INSTALLER_ENV })
    expect(waitHelp.status, waitHelp.stderr).toBe(0)
  })

  it('an adopted shim without a usable plugin answers --help and refuses execution on both streams', () => {
    const d = mkDir()
    install(['--set', 'scripts', '--install'], d)
    const olderRoot = mkDir()
    const env = { ...INSTALLER_ENV, CLAUDE_PLUGIN_ROOT: olderRoot, WT_PLUGIN_ROOT: undefined }
    const help = spawnSync(process.execPath, [join(d, 'wt-lane.mjs'), '--help'], { encoding: 'utf8', env })
    expect(help.stderr).not.toContain('ERR_MODULE_NOT_FOUND')
    expect(help.status, help.stderr).toBe(0)
    expect(help.stdout).toContain('plugin not found')
    const brief = join(d, 'brief.md')
    writeFileSync(brief, '# brief\n')
    const launch = spawnSync(process.execPath, [join(d, 'wt-lane.mjs'), '--dir', d, '--model', 'openai/gpt-5.6-luna', '--brief', brief, '--allow-no-git'], { encoding: 'utf8', env })
    expect(launch.stderr).not.toContain('ERR_MODULE_NOT_FOUND')
    expect(launch.status).toBe(2)
    expect(launch.stdout).toBe(launch.stderr)
    expect(launch.stderr).toContain(olderRoot)
    expect(launch.stderr).toContain('manifest missing or invalid')
  })
})
