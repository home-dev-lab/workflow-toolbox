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

import { fixtureFs as fs, fixtureTmpdir as tmpdir } from './helpers/lot-memory-fs.js'
const { existsSync, mkdirSync, mkdtempSync, rmSync } = fs
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it, expect } from 'vitest'
// @ts-expect-error shared ESM evaluator has no declaration file
import { runPlugin } from '../../../test-support/in-process-plugin.mjs'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { declaredHookPaths } from '../../../../plugin/bin/lib/hook-manifest.mjs'

type HookPathEntry = { event: string; rel: string }

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const PLUGIN_ROOT = join(REPO_ROOT, 'plugin')
const MANIFEST = join(PLUGIN_ROOT, '.claude-plugin/plugin.json')

function sealedPluginCliEnv(root: string): NodeJS.ProcessEnv {
  return { HOME: join(root, 'home'), CLAUDE_CONFIG_DIR: join(root, 'config') }
}

const process = { execPath: 'node' }
function spawnSync(binary: string, args: string[], options: {
  input: string; encoding: string; cwd: string; env: NodeJS.ProcessEnv
}) {
  expect(binary).toBe('node')
  expect(args).toHaveLength(1)
  expect(options.encoding).toBe('utf8')
   return runPlugin(args[0], { ...options, fs, realFilesystem: true })
}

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

  it('produces the SAME stdout as the current hook, and says it is deprecated on stderr', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-hook-paths-'))
    try {
      const cwd = join(root, 'project')
      mkdirSync(cwd)
      const env = sealedPluginCliEnv(root)
      mkdirSync(env.HOME!)
      mkdirSync(env.CLAUDE_CONFIG_DIR!)
      const payload = JSON.stringify({ session_id: 'test', cwd, tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: { stdout: '' } })
      const shim = spawnSync(process.execPath, [OLD], { input: payload, encoding: 'utf8', cwd, env })
      const current = spawnSync(process.execPath, [NEW], { input: payload, encoding: 'utf8', cwd, env })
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
