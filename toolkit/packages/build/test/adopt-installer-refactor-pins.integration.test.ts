// Integration: the case's purpose is that a live installer process streams its lines before it finishes.
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { privateAdoptCli, privateAdoptEnv } from './helpers/private-adopt-cli.js'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const SCRIPT = process.env.WT_ADOPT_PIN_SCRIPT ?? join(REPO_ROOT, 'plugin/skills/adopt/scripts/install.mjs')
const PLUGIN = join(REPO_ROOT, 'plugin')
const ENV_ROOT = mkdtempSync(join(tmpdir(), 'wt-adopt-refactor-pins-env-'))
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
afterAll(() => rmSync(ENV_ROOT, { recursive: true, force: true }))

function tempDir(prefix = 'wt-adopt-refactor-pin-'): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

function env(config: string, plugin = PLUGIN): NodeJS.ProcessEnv {
  return privateAdoptEnv(ENV_ROOT, { CLAUDE_CONFIG_DIR: config, CLAUDE_PLUGIN_ROOT: plugin })
}

function run(
  args: string[],
  options: { cwd?: string; config?: string; plugin?: string; script?: string } = {},
) {
  const config = options.config ?? tempDir('wt-adopt-refactor-config-')
  const result = privateAdoptCli(process.execPath, [options.script ?? SCRIPT, ...args], {
    cwd: options.cwd,
    encoding: 'utf8',
    env: env(config, options.plugin),
  })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function mutateScript(replacements: Array<[string, string]>): string {
  const root = tempDir('wt-adopt-refactor-mutant-')
  const script = join(root, 'skills/adopt/scripts/install.mjs')
  mkdirSync(join(root, 'skills/adopt/scripts'), { recursive: true })
  mkdirSync(join(root, 'bin/lib'), { recursive: true })
  cpSync(join(REPO_ROOT, 'plugin/bin/lib/remedy-quote.mjs'), join(root, 'bin/lib/remedy-quote.mjs'))
  mkdirSync(join(root, 'bin/lib/host'))
  cpSync(join(REPO_ROOT, 'plugin/bin/lib/host/adopt-placement.mjs'), join(root, 'bin/lib/host/adopt-placement.mjs'))
  cpSync(join(REPO_ROOT, 'plugin/bin/lib/host/adopted-script-shim.mjs'), join(root, 'bin/lib/host/adopted-script-shim.mjs'))
  let source = readFileSync(SCRIPT, 'utf8')
  for (const [from, to] of replacements) {
    expect(source).toContain(from)
    source = source.replace(from, to)
  }
  writeFileSync(script, source)
  return script
}

type StreamedRun = { status: number | null; stdout: string; stderr: string; movedWhileRunning: boolean }

// Releases the pinned second move only once the first MOVED line has arrived from the still-running installer.
function streamMigration(mutant: string, wt: string, first: string, release: string, config: string): Promise<StreamedRun> {
  return new Promise<StreamedRun>((resolve) => {
    const child = spawn(process.execPath, [mutant, '--migrate', '--execute', '--dir', wt, '--ignore-secondary'], {
      env: env(config),
    })
    let stdout = ''
    let stderr = ''
    let movedWhileRunning = false
    let released = false
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      if (!released && stdout.includes(`MOVED ${first}`)) {
        movedWhileRunning = child.exitCode === null
        released = true
        writeFileSync(release, '')
      }
    })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const timeout = setTimeout(() => child.kill('SIGKILL'), 5_000)
    child.on('close', (status) => {
      clearTimeout(timeout)
      resolve({ status, stdout, stderr, movedWhileRunning })
    })
  })
}

function expectedTranscript(flat: string, wt: string, files: string[]): string {
  return `[migrate --execute] flat root=${flat}  →  new location=${wt}\n` +
    `  MOVED ${files[0]}: ${join(flat, files[0]!)} -> ${join(wt, files[0]!)}\n` +
    `  FAILED ${files[1]}: PINNED MOVE FAILURE\n\n` +
    'adopt:migrate --execute: 1 of 3 planned file(s) moved, 1 of 3 confirmed present at destination and absent from origin.\n' +
    `1 file(s) NOT REACHED (a prior move failed; stopped):\n  NOT REACHED ${files[2]}\n` +
    `destination: ${wt}\n` +
    'adopt:migrate --execute: EXITING NON-ZERO — not every planned move is confirmed.\n'
}

describe('adopt installer refactor pins', () => {
  it('P1 streams truthful recovery state before a middle migration move can continue', async () => {
    const root = tempDir()
    const flat = join(root, 'rules')
    const wt = join(flat, 'wt')
    const config = tempDir('wt-adopt-refactor-config-')
    const files = readdirSync(join(PLUGIN, 'rules')).filter((file) => file.endsWith('.md') && file !== 'README.md').sort().slice(0, 3)
    mkdirSync(flat)
    for (const file of files) {
      expect(run(['--set', 'rules', '--install', '--file', file, '--dir', flat], { config }).status).toBe(0)
    }
    const mutant = mutateScript([
      [
        'function moveFileVerified(from, to) {',
        `function moveFileVerified(from, to) {\n  if (path.basename(from) === ${JSON.stringify(files[1])}) {\n    while (!fs.existsSync(${JSON.stringify(join(root, 'release-second-move'))})) {}\n    throw new Error('PINNED MOVE FAILURE')\n  }`,
      ],
    ])

    const release = join(root, 'release-second-move')
    const result = await streamMigration(mutant, wt, files[0]!, release, config)

    expect(result.movedWhileRunning).toBe(true)
    expect(result.status).toBe(1)
    expect(result.stderr).toBe('')
    expect(result.stdout).toBe(expectedTranscript(flat, wt, files))
    expect(existsSync(join(wt, files[0]!))).toBe(true)
    expect(existsSync(join(flat, files[1]!))).toBe(true)
    expect(existsSync(join(flat, files[2]!))).toBe(true)
  })
})
