// plugin-hook-paths.test.ts — every hook entry point the plugin manifest REGISTERS must exist
// on disk, and a renamed entry point must leave a working shim behind.
//
// WHY. A session's hook registration is a SNAPSHOT taken at session start. Rename a hook file
// and every session already running keeps spawning the old path; node then dies in the module
// loader before a single line of hook code runs, so the hook cannot even emit the plugin's own
// FAILED OPEN trace. The only visible symptom is a console line per tool call that names no
// hook at all.
//
// Measured 2026-08-04: 725 such failures inside one long-running session after
// `feat(plugin)!: rename adopt-rules to adopt` renamed wt-adopt-rules-check-hook.mjs. It took
// roughly an hour to attribute, because every reproduction attempt invoked the file that
// EXISTS while the failing invocation named the one that does not.
//
// The first test is the INVARIANT — over every hook the manifest declares, not over a list of
// names someone remembered to add. A manifest entry added tomorrow is covered without editing
// this file; an enumerating lock would go green the day a new hook is registered wrong.
//
// ⚠ HONEST SCOPE. This lock catches a manifest that points at a missing file. It does NOT and
// CANNOT catch the failure that motivated it — the rename commit updated the manifest and the
// file together, so a static check over one revision stays green while running sessions break.
// What closes that gap is the shim, and the second test is what keeps the shim honest. Saying
// so here because a reader who assumed the first test covered the incident would delete the
// shim as redundant.

import * as fs from 'node:fs'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Script } from 'node:vm'
import ts from 'typescript'
import { describe, it, expect } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { declaredHookPaths } from '../../../../plugin/bin/lib/hook-manifest.mjs'

type HookPathEntry = { event: string; rel: string }

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const PLUGIN_ROOT = join(REPO_ROOT, 'plugin')
const MANIFEST = join(PLUGIN_ROOT, '.claude-plugin/plugin.json')

async function runHook(entry: string, payload: string, cwd: string, home: string, config: string, delegate?: () => void) {
  let stdout = '', stderr = ''
  const process = { env: { HOME: home, CLAUDE_CONFIG_DIR: config }, argv: ['node', entry],
    execPath: '/runtime/node', pid: 42, platform: 'linux', cwd: () => cwd, exitCode: 0,
    stdout: { write: (text: string) => { stdout += text } },
    stderr: { write: (text: string) => { stderr += text } } }
  const unexpected = () => { throw new Error('unexpected child process') }
  const adapter = { ...fs, readFileSync: (file: Parameters<typeof fs.readFileSync>[0], encoding: 'utf8') =>
    file === 0 ? payload : fs.readFileSync(file, encoding) }
  const sandbox = moduleSandbox({ 'node:fs': adapter, 'node:os': { homedir: () => home },
    'node:child_process': { spawnSync: unexpected, execFileSync: unexpected, spawn: unexpected },
    ...(delegate ? { './wt-adopt-check-hook.mjs': { main: delegate } } : {}) },
  { process, Date: HookDate })
  if (basename(entry) === 'wt-adopt-check-hook.mjs') {
    return loadCurrentHook(sandbox, entry, () => ({ stdout, stderr, status: process.exitCode }))
  }
  const source = fs.readFileSync(entry, 'utf8').replaceAll('import.meta.url', JSON.stringify(pathToFileURL(entry).href))
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText.replace(/^#![^\n]*\n/, '')
  const modules = { exports: {} }
  const require = (name: string) => name === './wt-adopt-check-hook.mjs' && delegate
    ? { main: delegate } : sandbox.load(resolve(dirname(entry), name))
  await new Script(`(async function(require,module,exports,process){${code}\n})`, { filename: entry })
    .runInThisContext()(require, modules, modules.exports, process)
  return { stdout, stderr, status: process.exitCode }
}

function loadCurrentHook<T>(sandbox: ReturnType<typeof moduleSandbox>, entry: string, result: () => T) {
  sandbox.load(entry)
  return result()
}

class HookDate extends Date {
  constructor(value: string | number = 1_800_000_000_000) { super(value) }
  static override now() { return 1_800_000_000_000 }
}

it('the deprecated entry invokes its delegate once and preserves its output', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wt-hook-delegation-'))
  const calls: string[] = []
  try {
    const result = await runHook(join(PLUGIN_ROOT, 'bin/wt-adopt-rules-check-hook.mjs'), '{}', root, root, root,
      () => { calls.push('main') })
    expect(calls).toEqual(['main'])
    expect(result.stdout).toBe('')
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('wt-adopt-rules-check-hook.mjs: DEPRECATED name, delegating to wt-adopt-check-hook.mjs — start a new session to pick up the current registration (this shim is removed one release after the rename)\n')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

describe('plugin manifest — every registered hook entry point resolves', () => {
  it('declares at least one hook (guards against a manifest that silently stopped parsing)', () => {
    // Without this, an extraction bug yields an empty list and the invariant below passes
    // vacuously — the check would report health precisely when it had measured nothing.
    expect((declaredHookPaths(MANIFEST) as HookPathEntry[]).length).toBeGreaterThan(0)
  })

  it('every ${CLAUDE_PLUGIN_ROOT} path in the manifest exists on disk', () => {
    const missing = (declaredHookPaths(MANIFEST) as HookPathEntry[])
      .filter(({ rel }: HookPathEntry) => !existsSync(join(PLUGIN_ROOT, rel)))
      .map(({ event, rel }: HookPathEntry) => `${event}: ${rel}`)
    expect(missing).toEqual([])
  })
})

describe('deprecated hook names keep a working shim for already-running sessions', () => {
  const OLD = join(PLUGIN_ROOT, 'bin/wt-adopt-rules-check-hook.mjs')
  const NEW = join(PLUGIN_ROOT, 'bin/wt-adopt-check-hook.mjs')

  it('the deprecated path still exists', () => {
    expect(existsSync(OLD)).toBe(true)
  })

  it('produces the SAME stdout as the current hook, and says it is deprecated on stderr', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-hook-paths-'))
    try {
      const cwd = join(root, 'project')
      mkdirSync(cwd)
      const home = join(root, 'home'), config = join(root, 'config')
      mkdirSync(home)
      mkdirSync(config)
      const payload = JSON.stringify({ session_id: 'test', cwd, tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: { stdout: '' } })
      const shim = await runHook(OLD, payload, cwd, home, config)
      const current = await runHook(NEW, payload, cwd, home, config)
      // stdout is the hook's actual contract — what the session consumes. Comparing it to the
      // current hook's, rather than to a hard-coded string, means the shim cannot drift as the
      // real hook evolves.
      expect(shim.stdout).toBe(current.stdout)
      expect(shim.status).toBe(current.status)
      expect(shim.stderr).toContain('DEPRECATED')
      expect(shim.stderr).toContain('wt-adopt-check-hook.mjs')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
