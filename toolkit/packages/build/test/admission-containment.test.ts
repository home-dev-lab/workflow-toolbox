import { afterEach, beforeEach, expect, it, vi } from 'vitest'
// @ts-expect-error Runtime ESM module.
import { admissionContainmentRefusal, finishAdmissionContainer, startAdmissionContainer } from '../../../../plugin/bin/lib/host/admission-containment.mjs'
import { admissionOwner } from './helpers/admission-owner.js'
import { basename, posix, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { moduleSandbox } from './helpers/module-sandbox.js'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

it.each(['darwin', 'win32', 'unknown'])('refuses unsupported containment before launching on %s', platform => {
  expect(admissionContainmentRefusal({ platform })).toBe(`containment unknown (${platform}): admission policy was not started; a native descendant container is unavailable`)
})
it('supports Linux containment', () => { expect(admissionContainmentRefusal({ platform: 'linux' })).toBeNull() })
it('starts an isolated Python owner with exact descriptors and environment', () => {
  const env = { SENTINEL: 'λ' }, fork = vi.fn(() => 'owner')
  expect(startAdmissionContainer(env, { fork })).toBe('owner')
  const [file, args, options] = fork.mock.calls[0] as unknown as [string, string[], Record<string, unknown>]
  expect(basename(file)).toBe('admission-process.mjs')
  expect(args).toEqual([process.execPath])
  expect(options).toMatchObject({ env, execPath: '/usr/bin/python3', serialization: 'advanced', detached: true,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc', 'pipe'] })
  expect((options.execArgv as string[]).slice(0, 2)).toEqual(['-I', '-c'])
})

it.each([['posix', posix], ['win32', win32]] as const)('preserves the admission owner filename with native separators (%s)', (_name, paths) => {
  const fork = vi.fn(() => 'owner')
  const entry = fileURLToPath(new URL('../../../../plugin/bin/lib/host/admission-containment.mjs', import.meta.url))
  const api = moduleSandbox({ 'node:child_process': { fork }, 'node:url': {
    fileURLToPath: (url: URL) => paths.join(paths.sep === '\\' ? 'D:\\fixture' : '/fixture', url.pathname.split('/').at(-1)!),
  } }, { process: { execPath: '/fixture/node' } }).load(entry)
  ;(api.startAdmissionContainer as typeof startAdmissionContainer)({}, { fork })
  const [file] = fork.mock.calls[0] as unknown as [string]
  expect(paths.basename(file)).toBe('admission-process.mjs')
})

it('waits for owner exit rather than inherited stdout closure', async () => {
  const f = admissionOwner(), pending = finishAdmissionContainer(f.child, f.exited)
  let done = false; void pending.then(() => { done = true })
  await vi.advanceTimersByTimeAsync(1499)
  expect(done).toBe(false); expect(f.kill).not.toHaveBeenCalled()
  expect(f.shutdown.destroyed).toBe(true); expect(f.stdout.destroyed).toBe(true); expect(f.stderr.destroyed).toBe(true)
  f.exit(); expect(await pending).toBeNull()
  await vi.advanceTimersByTimeAsync(5000); expect(f.kill).not.toHaveBeenCalled()
})
it('allows a closing owner to exit without a late shutdown-error signal', async () => {
  const f = admissionOwner()
  f.shutdown.end = (() => {
    queueMicrotask(() => f.shutdown.emit('error', new Error('peer already closing')))
    return f.shutdown
  }) as typeof f.shutdown.end
  const pending = finishAdmissionContainer(f.child, f.exited)
  try {
    await vi.advanceTimersByTimeAsync(200)
    expect(f.kill, 'a late pipe error must not signal an owner already completing cleanup').not.toHaveBeenCalled()
    f.exit()
    expect(await pending, 'a closing owner must not produce a cleanup failure').toBeFalsy()
  } finally { f.exit(); await pending }
})
it.each(['exits', 'hangs', 'denied'])('bounds TERM and KILL escalation exactly (%s)', async mode => {
  const f = admissionOwner()
  f.kill.mockImplementation(signal => {
    if (mode === 'denied') throw Error('signal denied')
    if (mode === 'exits' && signal === 'SIGKILL') f.exit()
    return true
  })
  const pending = finishAdmissionContainer(f.child, f.exited)
  await vi.advanceTimersByTimeAsync(1499); expect(f.kill.mock.calls).toEqual([])
  await vi.advanceTimersByTimeAsync(1); expect(f.kill.mock.calls).toEqual([['SIGTERM']])
  await vi.advanceTimersByTimeAsync(1499); expect(f.kill.mock.calls).toEqual([['SIGTERM']])
  await vi.advanceTimersByTimeAsync(1); expect(f.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']])
  await vi.advanceTimersByTimeAsync(250)
  expect(await pending).toBe(`containment unknown: owner shutdown exceeded its cleanup deadline; ${mode === 'exits' ? 'owner stopped by kill fallback' : 'owner exit could not be verified after kill fallback'}`)
  expect(f.unref.mock.calls).toHaveLength(mode === 'exits' ? 0 : 1)
  f.exit()
})
