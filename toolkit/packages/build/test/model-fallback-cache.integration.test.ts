// Integration: concurrent OS processes and atomic cache publication are the purpose of this case.
import { spawn, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { privateRuntime, mkdtempSync } from './helpers/private-fs-cli.js'

const hook = fileURLToPath(new URL('../../../../plugin/bin/wt-model-fallback-hook.mjs', import.meta.url))
const structured = (i: number) => ({ type: 'system', subtype: 'model_refusal_fallback', originalModel: 'claude-opus-5-5', fallbackModel: 'claude-opus-4-8', apiRefusalCategory: 'cyber', requestId: `req-${i}`, timestamp: `2026-10-01T00:00:${String(i % 60).padStart(2, '0')}Z` })
const noise = (i: number) => ({ type: 'user', message: { content: 'n'.repeat(i % 11 * 50) } })
const input = (file: string) => JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Agent', transcript_path: file, tool_input: { model: 'opus' }, tool_response: { resolvedModel: 'claude-opus-4-8' } })
const statsOf = (stderr: string): { fallbacks: number; hit: boolean } => JSON.parse(stderr.split('\n').find((line) => line.startsWith('model-fallback-cache '))!.slice('model-fallback-cache '.length))

function reference(runtime: ReturnType<typeof privateRuntime>, file: string) {
  const core = runtime.load(fileURLToPath(new URL('../../../../plugin/bin/lib/model-fallback-core.mjs', import.meta.url))) as { createModelTracker: () => { observe: (record: unknown) => void; result: () => { fallbacks: unknown[] } } }
  const tracker = core.createModelTracker()
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (!line.trim() || !line.includes('fallback')) continue
    try { tracker.observe(JSON.parse(line)) } catch { /* matches the original whole-file oracle */ }
  }
  return tracker.result()
}

function runHook(file: string, env: NodeJS.ProcessEnv) {
  return new Promise<{ stdout: string; stderr: string; status: number | null }>((done) => {
    const child = spawn(process.execPath, [hook], { env })
    let stdout = '', stderr = ''
    child.stdout.on('data', (data) => { stdout += data })
    child.stderr.on('data', (data) => { stderr += data })
    child.on('close', (status) => done({ stdout, stderr, status }))
    child.stdin.end(input(file))
  })
}

it('I5 concurrent instances on a growing parent answer consistently and leave a valid entry', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wt-cache-concurrent-'))
  try {
    const file = join(root, 'parent.jsonl')
    const env = { PATH: process.env.PATH, HOME: join(root, 'home'), XDG_STATE_HOME: join(root, 'xdg'), CLAUDE_CONFIG_DIR: join(root, 'config'), WT_MODEL_FALLBACK_CACHE_DIR: join(root, 'cache'), WT_MODEL_FALLBACK_CACHE_DEBUG: '1' }
    for (const dir of [env.HOME, env.XDG_STATE_HOME, env.CLAUDE_CONFIG_DIR]) mkdirSync(dir)
    writeFileSync(file, Array.from({ length: 300 }, (_, i) => JSON.stringify([0, 150, 296].includes(i) ? structured(i) : noise(i + 7))).join('\n') + '\n')
    spawnSync(process.execPath, [hook], { input: input(file), env, encoding: 'utf8' })
    const runs = Array.from({ length: 6 }, () => runHook(file, env))
    for (let i = 0; i < 20; i++) appendFileSync(file, `${JSON.stringify(structured(700 + i))}\n${JSON.stringify(noise(i))}\n`)
    const results = await Promise.all(runs)
    const stats = results.map((run) => statsOf(run.stderr))
    for (const [i, run] of results.entries()) {
      expect(run.status).toBe(0)
      expect(JSON.parse(run.stdout).systemMessage).toContain('session fallback target')
      expect(stats[i]!.fallbacks).toBeGreaterThanOrEqual(3)
      expect(stats[i]!.fallbacks).toBeLessThanOrEqual(23)
    }
    expect(stats.some((entry) => entry.hit)).toBe(true)
    const runtime = privateRuntime(root)
    const cache = runtime.load(fileURLToPath(new URL('../../../../plugin/bin/lib/model-fallback-cache.mjs', import.meta.url))) as { cachedTargets: (file: string, options: object) => object }
    const names = readdirSync(env.WT_MODEL_FALLBACK_CACHE_DIR)
    expect(names.length).toBeGreaterThan(0)
    for (const name of names) JSON.parse(readFileSync(join(env.WT_MODEL_FALLBACK_CACHE_DIR, name), 'utf8'))
    const expected = reference(runtime, file)
    expect(cache.cachedTargets(file, { stateDir: env.WT_MODEL_FALLBACK_CACHE_DIR })).toEqual(expected)
    expect(expected.fallbacks).toHaveLength(23)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
