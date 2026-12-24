// Fixtures shared by adopt-check-hook.test.ts and adopt-check-hook.integration.test.ts. Nothing here starts a process:
// the installer and the hook run in-process on real files in roots the caller removes with cleanupRoots.
import { cpSync, mkdtempSync, mkdirSync, realpathSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect } from 'vitest'
import { privateAdoptCli, privateAdoptEnv } from './private-adopt-cli.js'
import { privateNodeRun } from './private-adopt-run.js'
// @ts-expect-error read-only JS plugin renderer has no TypeScript declaration
import { frontmatter } from '../../../../../plugins/wt-rules-on-demand/scripts/rule-lifecycle-lib.mjs'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { quoteRemedyWord } from '../../../../../plugin/bin/lib/remedy-quote.mjs'

export const REPO_ROOT = fileURLToPath(new URL('../../../../..', import.meta.url))
export const HOOK = join(REPO_ROOT, 'plugin/bin/wt-adopt-check-hook.mjs')
export const INSTALL_RULES = join(REPO_ROOT, 'plugin/skills/adopt/scripts/install.mjs')
export const ACT = 'wt-task-tracking-at-act.md'
export const remedyWord = (value: string) => quoteRemedyWord(value, true)
function specHead() {
  const spec = JSON.parse(readFileSync(join(REPO_ROOT, 'plugin/rules/wt-task-tracking-at-act.spec.json'), 'utf8'))
  return frontmatter({ ...spec, triggers: spec['on-demand'].triggers })
}
export function specCopy(dir: string, script = INSTALL_RULES) {
  installInto(dir, script)
  const file = join(dir, ACT)
  const text = readFileSync(file, 'utf8')
  if (!text.startsWith('---\n')) writeFileSync(file, specHead() + text)
  privateAdoptCli(process.execPath, [script, '--set', 'rules', '--install', '--file', ACT, '--dir', dir], { cwd: join(REPO_ROOT, 'toolkit'), encoding: 'utf8', env: privateAdoptEnv(dir) })
}

const roots: string[] = []
export function cleanupRoots(): void {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
}
export function mkRoot(tag: string): string {
  const r = realpathSync(mkdtempSync(join(tmpdir(), `wt-adopt-check-${tag}-`)))
  roots.push(r)
  return r
}

/** An isolated fixture: a `proj` dir (the hook's `cwd`) plus an isolated HOME/
 *  CLAUDE_CONFIG_DIR so the global-dir check never touches the real ~/.claude. */
export function fixture(tag: string, projectDirName = 'proj') {
  const root = mkRoot(tag)
  const proj = join(root, projectDirName)
  mkdirSync(proj, { recursive: true })
  const home = join(root, 'home')
  const cfg = join(root, 'cfg')
  mkdirSync(home, { recursive: true })
  mkdirSync(cfg, { recursive: true })
  return { root, proj, cfg, env: privateAdoptEnv(root, { HOME: home, CLAUDE_CONFIG_DIR: cfg, CLAUDE_PROJECT_DIR: proj }) }
}

export function installInto(dir: string, script = INSTALL_RULES): void {
  const res = privateAdoptCli(process.execPath, [script, '--install', '--set', 'rules', '--dir', dir], {
    cwd: join(REPO_ROOT, 'toolkit'),
    encoding: 'utf8',
    env: privateAdoptEnv(dir),
  })
  if (res.status !== 0) throw new Error(`fixture install failed: ${res.stdout}${res.stderr}`)
}

const DESTRUCTIVE_REMEDY = /\brm\s+(?:-\S+\s+)*--?\s|\bremove (?:one|the misplaced) copy|\bremoving the misplaced/i

export function runHook(cwd: string, env: NodeJS.ProcessEnv, hook = HOOK): { stdout: string; context: string } {
  const res = privateNodeRun(process.execPath, [hook], {
    input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', cwd }),
    encoding: 'utf8',
    env,
  })
  expect(res.status, res.stderr).toBe(0)
  const stdout = (res.stdout ?? '').trim()
  // Invariant over EVERY hook run: a partial scan cannot prove a delete safe, so no remedy deletes.
  expect(stdout).not.toMatch(DESTRUCTIVE_REMEDY)
  let context = ''
  try {
    const parsed = stdout ? (JSON.parse(stdout) as Record<string, unknown>) : null
    const hso = parsed?.['hookSpecificOutput'] as Record<string, unknown> | undefined
    context = (hso?.['additionalContext'] as string | undefined) ?? ''
  } catch {
    context = ''
  }
  return { stdout, context }
}

export function makeHookCopy(version = '1.0.0'): { hook: string; installer: string; rulesDir: string } {
  const root = mkRoot('shipped')
  const plugin = join(root, 'plugin')
  mkdirSync(join(plugin, '.claude-plugin'), { recursive: true })
  writeFileSync(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ version }))
  for (const dir of ['rules', 'agents', 'agent-templates']) {
    cpSync(join(REPO_ROOT, 'plugin', dir), join(plugin, dir), { recursive: true })
  }
  cpSync(join(REPO_ROOT, 'plugin/CHANGELOG.md'), join(plugin, 'CHANGELOG.md'))
  const scriptDir = join(plugin, 'skills', 'adopt', 'scripts')
  mkdirSync(scriptDir, { recursive: true })
  const installer = join(scriptDir, 'install.mjs')
  cpSync(INSTALL_RULES, installer)
  const binDir = join(plugin, 'bin')
  mkdirSync(binDir, { recursive: true })
  cpSync(join(REPO_ROOT, 'plugin/bin/lib'), join(binDir, 'lib'), { recursive: true })
  const hook = join(binDir, 'wt-adopt-check-hook.mjs')
  cpSync(HOOK, hook)
  return { hook, installer, rulesDir: join(plugin, 'rules') }
}
