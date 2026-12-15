import { join } from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, prepareFiles, readFileSync, tempRoot, writeFileSync } from '../../../test-support/memory-hook-files.js'
vi.mock('node:fs', async (original) => {
  const files = (await import('../../../test-support/memory-hook-files.js')).memoryFiles
  return { ...await original<typeof import('node:fs')>(), ...files, default: files }
})
vi.mock('node:os', () => ({ default: { homedir: () => '/fixture/home' } }))
// @ts-expect-error runtime module
import { runSecondOpinion } from '../../../../plugin/bin/lib/second-opinion-core.mjs'
beforeEach(prepareFiles)

function fixture(consented: boolean) {
  const root = mkdtempSync(join(tempRoot(), 'opinion-')), repo = join(root, 'repo'), config = join(root, 'config')
  mkdirSync(repo); mkdirSync(config)
  writeFileSync(join(config, 'settings.json'), JSON.stringify({ pluginConfigs: { 'workflow-toolbox@test': { options: { executor_lane_consent: consented } } } }))
  const request = join(root, 'request.md'), out = join(root, 'answer.log')
  writeFileSync(request, 'Question with facts and sources.')
  return { root, repo, out, env: { CLAUDE_CONFIG_DIR: config }, options: { request, out, repo, effort: 'medium', requestRendered: true } }
}
function dependencies(overrides: Record<string, unknown> = {}) {
  return { resolveCodexCompanion: vi.fn(() => '/fake/codex-companion.mjs'),
    runCodex: vi.fn(() => ({ status: 0, stdout: 'astra answer\n', stderr: '' })),
    resolveSdkQuery: vi.fn(() => async function* () { yield { type: 'result', result: 'opus answer' } }), ...overrides }
}
const lines = (file: string) => readFileSync(file, 'utf8').trimEnd().split('\n')

it.each(['auto', 'astra'])('uses %s exactly once when consented', async (route) => {
  const f = fixture(true), deps = dependencies()
  expect(await runSecondOpinion({ ...f.options, route }, deps, f.env)).toBe(0)
  expect(lines(f.out)).toEqual(['ROUTE=gpt-astra', 'astra answer', 'EXIT=0'])
  expect(deps.runCodex).toHaveBeenCalledExactlyOnceWith({ companion: '/fake/codex-companion.mjs', cwd: f.repo,
    effort: 'medium', request: 'Question with facts and sources.', namedPaths: [], env: f.env, signal: undefined })
  expect(deps.resolveSdkQuery).not.toHaveBeenCalled()
})
it('refuses forced Astra without consent', async () => {
  const f = fixture(false), deps = dependencies()
  expect(await runSecondOpinion({ ...f.options, route: 'astra' }, deps, f.env)).toBe(1)
  expect(lines(f.out)).toEqual(['REFUSED: Astra requires active GPT lane consent.', 'EXIT=1'])
  expect(deps.runCodex).not.toHaveBeenCalled(); expect(deps.resolveSdkQuery).not.toHaveBeenCalled()
})
it('automatic routing names the user and account remedy without falling back to Opus', async () => {
  const f = fixture(false), deps = dependencies()
  expect(await runSecondOpinion(f.options, deps, f.env)).toBe(1)
  expect(readFileSync(f.out, 'utf8')).toBe('REFUSED: no consented external lane is available for an independent second opinion; GPT lane consent is off for this account. A same-family consult cannot counter this session\'s own biases, so ask the user for the second opinion instead. To route it to GPT-6 Astra, run: wt-lane-consent --on\nEXIT=1\n')
  expect(deps.runCodex).not.toHaveBeenCalled(); expect(deps.resolveSdkQuery).not.toHaveBeenCalled()
})
it('refuses an unknown route', async () => {
  const f = fixture(true), deps = dependencies()
  expect(await runSecondOpinion({ ...f.options, route: 'Astra' }, deps, f.env)).toBe(2)
  expect(lines(f.out)).toEqual(['REFUSED: unknown route "Astra"; use auto, astra, or opus.', 'EXIT=2'])
})
it('refuses missing companion without falling back', async () => {
  const f = fixture(true), deps = dependencies({ resolveCodexCompanion: () => null })
  expect(await runSecondOpinion(f.options, deps, f.env)).toBe(1)
  expect(lines(f.out)).toEqual(['REFUSED: GPT lane consent is active, but the Codex companion runtime is not installed; install the openai-codex plugin.', 'EXIT=1'])
  expect(deps.resolveSdkQuery).not.toHaveBeenCalled()
})
it('preserves nonzero companion status, diagnostics and final marker', async () => {
  const f = fixture(true), deps = dependencies({ runCodex: () => ({ status: 7, stdout: 'partial answer\n', stderr: 'companion failed\n', cleanup: ['cleanup unavailable'] }) })
  expect(await runSecondOpinion(f.options, deps, f.env)).toBe(7)
  expect(lines(f.out)).toEqual(['ROUTE=gpt-astra', 'partial answer', 'companion failed', 'cleanup unavailable', 'EXIT=7'])
})
it.each([['SIGHUP', 129], ['SIGINT', 130], ['SIGQUIT', 131], ['SIGTERM', 143]] as const)('retains %s exit numbering', async (signal, code) => {
  const f = fixture(true), deps = dependencies({ runCodex: () => ({ status: 1, stdout: '', stderr: '', interrupted: signal }) })
  expect(await runSecondOpinion(f.options, deps, f.env)).toBe(code)
  expect(lines(f.out)).toEqual(['ROUTE=gpt-astra', `EXIT=${code}`])
})
it('passes cancellation into the SDK without sleeping', async () => {
  const f = fixture(false), controller = new AbortController()
  let received: AbortController | undefined
  const deps = dependencies({ resolveSdkQuery: () => ({ options }: { options: { abortController: AbortController } }) => {
    received = options.abortController
    return (async function* () {
      await new Promise((resolve) => options.abortController.signal.addEventListener('abort', resolve, { once: true }))
      yield { type: 'result', is_error: true, result: 'query aborted' }
    })()
  } })
  const running = runSecondOpinion({ ...f.options, route: 'opus', abortController: controller }, deps, f.env)
  expect(received).toBe(controller); controller.abort()
  expect(await running).toBe(1)
  expect(lines(f.out)).toEqual(['ROUTE=claude-opus', 'query aborted', 'EXIT=1'])
})
