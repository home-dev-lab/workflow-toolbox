import { afterEach, beforeEach, expect, it, vi } from 'vitest'
// @ts-expect-error Runtime ESM module.
import { boundedAdmission } from '../../../../plugin/bin/lib/host/admission.mjs'
import { admissionOwner } from './helpers/admission-owner.js'
// @ts-expect-error Runtime ESM module.
import { admissionCleanupLimitation } from '../../../../plugin/bin/lib/host/admission-process.mjs'
// @ts-expect-error Runtime ESM module.
import { OpencodeAdmissionRefusal } from '../../../../plugin/bin/lib/opencode-admission.mjs'
import { isolatedModule } from './helpers/isolated-module.js'
import { memoryFiles } from './helpers/memory-files.js'
import path from 'node:path'
import { processEnds } from './helpers/process-ends.mjs'

function virtualHost(platform: string, launcher: string) {
  const { fs } = memoryFiles(), repo = '/fixture/repo', out = '/fixture/out.log'
  fs.mkdirSync(repo, { recursive: true })
  fs.writeFileSync('/fixture/request.md', 'Review this repository.')
  fs.writeFileSync('/fixture/tasks.json', '[{"id":"task","prompt":"Review this repository."}]')
  const variable = launcher === 'second-opinion' ? 'WT_SECOND_OPINION_ADMISSION' : `WT_OPENCODE_${launcher.toUpperCase()}_ADMISSION`
  const env = { [variable]: '/fixture/policy.mjs', WT_ENVELOPE_WORKDIR: '/fixture/envelope' }
  let stdout = '', stderr = '', status = 0, exited = false, completed!: () => void
  const done = new Promise<void>(resolve => { completed = resolve })
  const args = launcher === 'envelope' ? ['/fixture/tasks.json', '--dir', repo]
    : launcher === 'verify' ? ['--id', 'task', '--task-file', '/fixture/request.md', '--dir', repo]
      : ['--request', '/fixture/request.md', '--out', out, '--repo', repo]
  const process = processEnds({ env, argv: ['node', 'fixture-entry', ...args], platform, pid: 42, execPath: '/fixture/node',
    cwd: () => repo, once() {}, removeListener() {},
    stdout: { write: (text: string) => { if (!exited) stdout += text } }, stderr: { write: (text: string) => { if (!exited) stderr += text } },
    exit: (code: number) => { if (!exited) status = code; exited = true; completed() },
    set exitCode(code: number) { status = code; completed() }, get exitCode() { return status } }, code => { status = code; completed() })
  const host = { platform, fork: vi.fn(() => { throw Error('unsupported hosts must not spawn') }) }
  const admission = { path: '/fixture/policy.mjs', source: 'env' }
  const admit = (options: object, environment: object, settings: object = {}) => boundedAdmission(options, environment,
    { ...settings, moduleVariable: variable, timeoutVariable: `${variable}_TIMEOUT_MS`, host, admission })
  const realpathSync = Object.assign((file: string) => file, { native: (file: string) => file })
  return { fs: { ...fs, realpathSync }, repo, out, env, process, done, host, admission, admit,
    result: () => ({ status, stdout, stderr }) }
}
async function virtualImports(f: ReturnType<typeof virtualHost>) {
  const forbidden = () => { throw Error('unexpected model launch') }
  const snapshot = { repo: f.repo, root: f.repo, signal: new AbortController().signal, rewrite: (text: string) => text, dispose() {} }
  const opencodeAdmission = async (options: object, env: object) => f.admit(options, env)
  return {
    './lib/natural-exit.mjs': await isolatedModule(new URL('../../../../plugin/bin/lib/natural-exit.mjs', import.meta.url), {}, { process: f.process }),
    'node:fs': f.fs, 'node:path': path.posix, 'node:os': { homedir: () => '/fixture/home' },
    'node:crypto': { randomBytes: () => Buffer.from('seed'), randomUUID: () => 'fixture' },
    'node:child_process': { spawn: forbidden, spawnSync: () => ({ status: 0 }) },
    './wt-verifier-cli-guard-hook.mjs': {}, './lib/opencode-envelope-tasks.mjs': {},
    './lib/opencode-skill-fence.mjs': { verifyOpencodeSkillFence: () => ({ ok: true }), verifyEffectiveOpencodeSkillDiscovery: () => ({ ok: true }),
      opencodeChildEnv: () => f.env, spawnOpencode: () => ({ status: 0 }) },
    './lib/external-model-env.mjs': { providerCredentialNames: () => [] }, './lib/resolved-binary.mjs': { resolvedBinary: () => '/fixture/opencode' },
    './lib/host/process-signal-boundary.mjs': {}, './lib/host/entry-guard.mjs': { isInvokedDirectly: () => true },
    './lib/plugin-options.mjs': { resolveWorkflowToolboxOption: () => ({ value: 'fixture' }) },
    './lib/model-setting-value.mjs': {}, './lib/executor-defaults.mjs': { COMPONENT_MODEL_DEFAULTS: {} },
    './lib/host/opencode-request-files.mjs': { canonicalOpencodeDirectory: (repo: string) => repo, requestDigest: () => 'digest',
      requireWritableEnvelopeOutput() {}, cleanupEnvelopeRequests() {}, renderEnvelopeRequests: () => ({ request: {}, taskfiles: [] }) },
    './lib/opencode-admission.mjs': { OpencodeAdmissionRefusal, resolveOpencodeAdmission: () => f.admission,
      freezeOpencodeSnapshot() {}, opencodeSnapshot: () => snapshot, opencodeAdmission,
      requireOpencodeAdmission: async (options: object, env: object) => { throw new OpencodeAdmissionRefusal(await opencodeAdmission(options, env)) } },
    './lib/host/admission-snapshot.mjs': { absoluteSnapshotSpelling: (repo: string) => repo, snapshotEnvironment: (_snapshot: object, env: object) => env },
    './lib/host/second-opinion-filesystem.mjs': f.fs, './lib/second-opinion-core.mjs': { runSecondOpinion: forbidden },
    './lib/host/adapter.mjs': { hostAdapter: { platform: f.host.platform } },
    './lib/host/admission.mjs': { boundedAdmission: f.admit }, './lib/host/admission-options.mjs': { resolveAdmissionModule: () => f.admission },
    './lib/host/second-opinion-snapshot.mjs': { withSecondOpinionSnapshot: (options: object, run: (options: object) => unknown) => run({ ...options, snapshot }) },
  }
}
it.each(['envelope', 'verify', 'second-opinion'].flatMap(launcher => ['darwin', 'win32'].flatMap(platform => [1, 2].map(descriptor => ({ launcher, platform, descriptor })))))
  ('unsupported descriptor protocol: $launcher $platform fd=$descriptor', async ({ launcher, platform }) => {
    const f = virtualHost(platform, launcher)
    await isolatedModule(new URL(`../../../../plugin/bin/wt-${launcher === 'second-opinion' ? launcher : `opencode-${launcher}`}.mjs`, import.meta.url),
      await virtualImports(f), { process: f.process, AbortController, Buffer, Error, Date: class extends Date { static now() { return 0 } } })
    await f.done
    const refusal = `${launcher === 'second-opinion' ? 'WT_SECOND_OPINION_ADMISSION' : `WT_OPENCODE_${launcher.toUpperCase()}_ADMISSION`}: containment unknown (${platform}): admission policy was not started; a native descendant container is unavailable`
    expect(f.result()).toEqual({ status: 3, stdout: launcher === 'second-opinion' ? '' : `OPENCODE_REFUSED: ${refusal}\n`,
      stderr: launcher === 'second-opinion' ? `wt-second-opinion: ${refusal}\n` : '' })
    if (launcher === 'second-opinion') expect(f.fs.readFileSync(f.out, 'utf8')).toBe(`REFUSED: ${refusal}\nEXIT=3\n`)
    expect(f.host.fork).not.toHaveBeenCalled()
  })

vi.mock('node:os', () => ({ homedir: () => '/fixture/home' }))
beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })
const variable = 'WT_FIXTURE_ADMISSION', timeoutVariable = `${variable}_TIMEOUT_MS`
function request(platform = 'linux') {
  const f = admissionOwner(), send = vi.spyOn(f.child, 'send').mockReturnValue(true)
  const host = { platform, fork: vi.fn(() => f.child) }
  const env = { [variable]: '/fixture/policy.mjs', [timeoutVariable]: '1200' }
  const options = { repo: '/fixture/repo', request: { prompt: '/fixture/request' } }
  const stdout = vi.spyOn(f.stdout, 'resume'), stderr = vi.spyOn(f.stderr, 'resume')
  const diagnostic = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  return { ...f, send, host, env, options, stdout, stderr, diagnostic }
}

it.each([1, 2])('drains descriptor %i without forwarding policy output and waits for cleanup', async descriptor => {
  const f = request(), pending = boundedAdmission(f.options, f.env, { moduleVariable: variable, timeoutVariable, host: f.host, silent: true })
  let done = false; void pending.then(() => { done = true })
  const pipe = descriptor === 1 ? f.child.stdout! : f.child.stderr!
  pipe.emit('data', Buffer.from('policy import output\npolicy call output\npolicy drain output\n'))
  f.child.emit('message', { refusal: `${variable}: policy refuses` })
  await vi.advanceTimersByTimeAsync(0)
  expect(done, 'a verdict cannot finish before the owner reaps its children').toBe(false)
  f.exit(); expect(await pending).toBe(`${variable}: policy refuses`)
  expect(f.stdout).toHaveBeenCalledTimes(1); expect(f.stderr).toHaveBeenCalledTimes(1)
  expect(f.diagnostic.mock.calls.map(call => String(call[0])).join('')).not.toContain('policy import output')
  expect(f.send.mock.calls).toEqual([[{ options: f.options, env: f.env, timeout: 1200, moduleVariable: variable, silent: true, admission: { path: '/fixture/policy.mjs', source: 'env' } }]])
})
it.each(['darwin', 'win32'])('refuses on %s before starting any descriptor owner', async platform => {
  const f = request(platform)
  expect(await boundedAdmission(f.options, f.env, { moduleVariable: variable, timeoutVariable, host: f.host })).toBe(`${variable}: containment unknown (${platform}): admission policy was not started; a native descendant container is unavailable`)
  expect(f.host.fork).not.toHaveBeenCalled(); expect(f.send).not.toHaveBeenCalled()
})
it('expires exactly at the whole-call deadline and reaps before returning', async () => {
  const f = request(), pending = boundedAdmission(f.options, f.env, { moduleVariable: variable, timeoutVariable, host: f.host })
  let done = false; void pending.then(() => { done = true })
  await vi.advanceTimersByTimeAsync(1199)
  expect(f.shutdown.destroyed).toBe(false); expect(done).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(f.shutdown.destroyed).toBe(true); expect(done).toBe(false)
  f.exit(); expect(await pending).toBe(`${variable}: timed out after 1200 ms`)
})

it('emits the cleanup limitation even for a silent admitting call', async () => {
  const f = request(), pending = boundedAdmission(f.options, f.env, { moduleVariable: variable, timeoutVariable, host: f.host, silent: true })
  f.child.emit('message', { refusal: null }); f.exit()
  expect(await pending).toBeNull()
  expect(f.diagnostic.mock.calls.map(call => String(call[0])).join('')).toContain(`cleanup limitation (${process.platform})`)
})
it.each(['linux', 'darwin', 'win32'])('states the %s containment limitation explicitly', platform => {
  expect(admissionCleanupLimitation(platform)).toContain(`cleanup limitation (${platform})`)
  expect(admissionCleanupLimitation(platform)).toMatch(/can escape|can survive/)
})
it('preserves refusal using only the injected admission owner', async () => {
  const f = request(), pending = boundedAdmission(f.options, f.env, { moduleVariable: variable, timeoutVariable, host: f.host, silent: true })
  f.child.emit('message', { refusal: `${variable}: policy refuses` }); f.exit()
  expect(await pending).toBe(`${variable}: policy refuses`)
  expect(f.host.fork).toHaveBeenCalledTimes(1)
})
