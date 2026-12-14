import { afterEach, beforeEach, expect, it, vi } from 'vitest'
// @ts-expect-error Runtime ESM module.
import { boundedAdmission } from '../../../../plugin/bin/lib/host/admission.mjs'
import { admissionOwner } from './helpers/admission-owner.js'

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
