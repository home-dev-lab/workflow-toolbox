import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import { resolve } from 'node:path'
import { moduleSandbox } from './helpers/module-sandbox.js'
// @ts-expect-error runtime module
import { runSecondOpinion } from '../../../../plugin/bin/lib/second-opinion-core.mjs'
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture(consented: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'opinion-')), repo = join(root, 'repo'), config = join(root, 'config')
  roots.push(root)
  mkdirSync(repo); mkdirSync(config)
  writeFileSync(join(config, 'settings.json'), JSON.stringify({ pluginConfigs: { 'workflow-toolbox@test': { options: { executor_lane_consent: consented } } } }))
  const request = join(root, 'request.md'), out = join(root, 'answer.log')
  writeFileSync(request, 'Question with facts and sources.')
  return { root, repo, out, env: { HOME: root, CLAUDE_CONFIG_DIR: config }, options: { request, out, repo, effort: 'medium', requestRendered: true } }
}
function dependencies(overrides: Record<string, unknown> = {}) {
  return { resolveCodexCompanion: vi.fn(() => '/fake/codex-companion.mjs'),
    runCodex: vi.fn(codexAnswer),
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
  expect(deps.runCodex).not.toHaveBeenCalled(); expect(deps.resolveSdkQuery).not.toHaveBeenCalled()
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
import { codexAnswer } from '../../../test-support/agent-results.js'

function companionHarness() {
  vi.useFakeTimers()
  const child = Object.assign(new EventEmitter(), {
    pid: 1234, stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn(),
  })
  const stop = vi.fn(() => ['owned tree stopped'])
  const dispose = vi.fn(), writeBackAuth = vi.fn(), capture = vi.fn()
  const spawn = vi.fn(() => child)
  const runtime = moduleSandbox({ 'node:child_process': { spawn } }, {
    process, console, setInterval, clearInterval, setTimeout, clearTimeout,
  }).load(resolve(import.meta.dirname, '../../../../plugin/bin/lib/second-opinion-core.mjs'))
  const create = runtime.createSecondOpinionDependencies as (adapter: unknown, options: unknown) => Record<string, unknown>
  const deps = create({ platform: 'linux', createCodexBrokerOwnership: (env: unknown) => ({ env, stop, capture }) }, {
    resolveSandbox: () => ({ kind: 'none', line: 'sandbox', dispose, writeBackAuth,
      wrap: (bin: string, args: string[]) => [bin, args] }),
  })
  deps.resolveCodexCompanion = () => '/fake/codex-companion.mjs'
  const f = fixture(true)
  const running = runSecondOpinion(f.options, deps, f.env)
  const emit = (stream: 'stdout' | 'stderr', text: string) => child[stream].emit('data', Buffer.from(text))
  return { ...f, child, stop, dispose, writeBackAuth, capture, spawn, running, emit }
}

afterEach(() => vi.useRealTimers())

it('rejects a cut answer even when the companion closes successfully', async () => {
  const f = companionHarness()
  f.emit('stdout', 'cut answer\n')
  f.child.emit('close', 0, null)
  expect(await f.running).toBe(1)
  expect(lines(f.out)).toEqual(['ROUTE=gpt-astra', 'sandbox', 'cut answer',
    'INCOMPLETE: provider terminal event or non-empty answer missing.', 'owned tree stopped', 'EXIT=1'])
})

it.each(['stdout-first', 'stderr-first'])('ends an open companion after the final answer goes quiet (%s)', async (order) => {
  const f = companionHarness(), settled = vi.fn()
  void f.running.then(settled)
  if (order === 'stdout-first') f.emit('stdout', 'whole answer\n')
  f.emit('stderr', '[codex] Turn comp')
  f.emit('stderr', 'leted.\n')
  if (order === 'stderr-first') f.emit('stdout', 'whole answer\n')
  await vi.advanceTimersByTimeAsync(1999)
  expect(settled).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(settled).toHaveBeenCalledWith(0)
  expect(f.child.kill).toHaveBeenCalledWith('SIGTERM')
  expect(f.stop).toHaveBeenCalledOnce()
  expect(f.dispose).toHaveBeenCalledOnce()
  expect(f.writeBackAuth).toHaveBeenCalledOnce()
  expect(lines(f.out)).toEqual(['ROUTE=gpt-astra', 'sandbox', 'whole answer',
    '[codex] Turn completed.', 'owned tree stopped', 'EXIT=0'])
  f.child.emit('close', null, 'SIGTERM')
  expect(f.stop).toHaveBeenCalledOnce()
})

it.each([
  ['answer text', '[codex] Turn completed.\n', ''],
  ['captured message', 'answer\n', '[codex] Assistant message captured: [codex] Turn completed.\n'],
  ['inferred completion', 'answer\n', '[codex] Turn completion inferred after the main thread finished and subagent work drained.\n'],
  ['unterminated event', 'answer\n', '[codex] Turn completed.'],
  ['empty answer', '', '[codex] Turn completed.\n'],
  ['blank answer', ' \n', '[codex] Turn completed.\n'],
  ['failed turn', 'quota used up\n', '[codex] Turn failed.\n[codex] Codex error: quota used up\n'],
])('does not complete on %s', async (_name, stdout, stderr) => {
  const f = companionHarness()
  f.emit('stdout', stdout); f.emit('stderr', stderr)
  const settled = vi.fn(); void f.running.then(settled)
  await vi.advanceTimersByTimeAsync(2000)
  expect(settled).not.toHaveBeenCalled()
  f.child.emit('close', 0, null)
  expect(await f.running).toBe(1)
  const text = readFileSync(f.out, 'utf8')
  expect(text).toContain(stdout)
  expect(text).toContain(stderr)
  expect(text).toContain('\nINCOMPLETE: ')
})

it('ends at once on a terminal event that comes after the quiet period', async () => {
  const f = companionHarness(), settled = vi.fn()
  void f.running.then(settled)
  f.emit('stdout', 'whole answer\n')
  await vi.advanceTimersByTimeAsync(2000)
  expect(settled).not.toHaveBeenCalled()
  f.emit('stderr', '[codex] Turn completed.\n')
  await vi.advanceTimersByTimeAsync(0)
  expect(settled).toHaveBeenCalledWith(0)
})

it('restarts the quiet period on every complete line', async () => {
  const f = companionHarness(), settled = vi.fn()
  void f.running.then(settled)
  f.emit('stderr', '[codex] Turn completed.\n')
  f.emit('stdout', 'first\n')
  await vi.advanceTimersByTimeAsync(1500)
  f.emit('stdout', 'second\n')
  await vi.advanceTimersByTimeAsync(1999)
  expect(settled).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(settled).toHaveBeenCalledWith(0)
})

it('restarts the quiet period on stdout and waits for its final newline', async () => {
  const f = companionHarness(), settled = vi.fn()
  void f.running.then(settled)
  f.emit('stderr', '[codex] Turn completed.\n')
  f.emit('stdout', 'first\n')
  await vi.advanceTimersByTimeAsync(1500)
  f.emit('stdout', 'last')
  await vi.advanceTimersByTimeAsync(2000)
  expect(settled).not.toHaveBeenCalled()
  f.emit('stdout', '\n')
  await vi.advanceTimersByTimeAsync(1999)
  expect(settled).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(settled).toHaveBeenCalledWith(0)
  expect(readFileSync(f.out, 'utf8')).toContain('first\nlast\n')
})

it.each([0, 7])('requires a zero close status even with the terminal event (status %s)', async (code) => {
  const f = companionHarness()
  f.emit('stderr', '[codex] Turn completed.\n')
  f.emit('stdout', 'answer without newline')
  f.child.emit('close', code, null)
  expect(await f.running).toBe(code)
  expect(readFileSync(f.out, 'utf8').includes('INCOMPLETE:')).toBe(code !== 0)
})
