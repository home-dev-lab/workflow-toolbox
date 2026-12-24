// Unit: admission validation, worker events and request integrity use explicit dependencies and clocks.
import { lotMemoryFiles } from './helpers/lot10-memory-files.js'
import * as realPath from 'node:path'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { admissionWorkerUnit } from './helpers/admission-worker-unit.mjs'
import { opencodeAdmissionUnit } from './helpers/opencode-admission-unit.js'
import { privateModule } from '../../../test-support/private-module.mjs'
import { hostDirectory } from '../../../test-support/host-volume.mjs'

const realFs = lotMemoryFiles()
const { mkdtempSync, mkdirSync, readFileSync, rmSync } = realFs
const tmpdir = () => hostDirectory('/fixture/tmp')

it.each([
  { verdict: null, expected: null },
  { verdict: 'policy refuses', expected: 'policy refuses' },
  { code: 7, expected: 'WT_FIXTURE_ADMISSION: admission worker exited with code 7' },
  { expected: 'WT_FIXTURE_ADMISSION: admission worker exited without a verdict' },
  { verdict: null, error: 'late failure', expected: 'WT_FIXTURE_ADMISSION: admission worker failed: late failure' },
  { timeout: true, expected: 'WT_FIXTURE_ADMISSION: timed out after 100 ms' },
])('worker verdict waits for clean exit: $expected', async ({ expected, ...options }) => {
  const result = await admissionWorkerUnit(options)
  expect(result.value).toBe(expected)
  expect(result.calls[0]).toEqual(['worker', {
    workerData: { repo: '/fixture/repo', request: '/fixture/request', env: { FIXTURE: 'env' }, moduleVariable: 'WT_FIXTURE_ADMISSION', admission: { path: '/fixture/policy.mjs' } },
    env: { FIXTURE: 'env' }, execArgv: ['--unhandled-rejections=strict'], stdout: true, stderr: true,
  }])
  expect(result.calls.slice(1)).toEqual([['stdout'], ['stderr'], ['timer', 100], ['clear', 1], ['terminate']])
})

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const modes = ['fan-out', 'generated', 'reduce', 'verifier'] as const
const request = { repo: '/fixture/repo', request: '/fixture/request' }
const policy = { path: '/fixture/policy.mjs' }
function variable(mode: string) { return mode === 'verifier' ? 'WT_OPENCODE_VERIFY_ADMISSION' : 'WT_OPENCODE_ENVELOPE_ADMISSION' }

for (const mode of modes) {
  it.each(['', './relative.mjs'])('fails closed for invalid module path %s in ' + mode, async value => {
    const name = variable(mode), unit = opencodeAdmissionUnit()
    expect(await unit.bounded(request, {}, { moduleVariable: name, timeoutVariable: `${name}_TIMEOUT_MS`, admission: { path: value } }))
      .toContain('absolute ES module path')
    expect(unit.calls).toEqual([])
  })
  it.each(['0', '-1', '1.5', 'NaN', '2147483648', ''])('fails closed for invalid timeout %s in ' + mode, async timeout => {
    const name = variable(mode), unit = opencodeAdmissionUnit()
    expect(await unit.bounded(request, { [`${name}_TIMEOUT_MS`]: timeout }, {
      moduleVariable: name, timeoutVariable: `${name}_TIMEOUT_MS`, admission: policy,
    })).toContain('must be a positive integer no greater than 2147483647')
    expect(unit.calls).toEqual([])
  })
  it('refuses before launch and flattens refusal newlines in ' + mode, async () => {
    const name = variable(mode), unit = opencodeAdmissionUnit()
    unit.state.verdict = `${name}: policy refuses\r\nsecond line\nthird line\rfourth line`
    await expect(unit.requireOpencodeAdmission(request, {}, name, policy))
      .rejects.toThrow(`OPENCODE_REFUSED: ${name}: policy refuses second line third line fourth line`)
    expect(unit.calls).toEqual([['admission', request, {}, {
      moduleVariable: name, timeoutVariable: `${name}_TIMEOUT_MS`, silent: true, admission: policy,
    }]])
  })
  it('checks admitted bytes on the first launch and again before retry in ' + mode, () => {
    const name = variable(mode), unit = opencodeAdmissionUnit()
    expect(() => unit.requireUnchangedRequest('/fixture/task', 'admitted', name, policy)).not.toThrow()
    unit.state.digest = 'changed'
    expect(() => unit.requireUnchangedRequest('/fixture/task', 'admitted', name, policy))
      .toThrow(`OPENCODE_REFUSED: ${name}: request changed after admission: /fixture/task`)
    expect(unit.calls).toEqual([['digest', '/fixture/task'], ['digest', '/fixture/task']])
  })
  it.each(['missing', 'unreadable'])('refuses a %s admitted request in ' + mode, reason => {
    const unit = opencodeAdmissionUnit()
    unit.state.error = new Error(reason)
    expect(() => unit.requireUnchangedRequest('/fixture/task', 'admitted', variable(mode), policy))
      .toThrow('request changed after admission')
  })
  it('does not read request bytes when admission is unset in ' + mode, () => {
    const unit = opencodeAdmissionUnit()
    unit.state.error = new Error('must not read')
    expect(() => unit.requireUnchangedRequest('/fixture/task', 'admitted', variable(mode), null)).not.toThrow()
    expect(unit.calls).toEqual([])
  })
}

it('returns absolute fallback request paths with a relative TMPDIR after an output permission denial', () => {
  const root = mkdtempSync(join(tmpdir(), 'request-fallback-')); roots.push(root)
  mkdirSync(join(root, 'relative-temp'))
  const out = join(root, 'output')
  const calls: string[] = []
  const fs = { ...realFs, mkdtempSync(prefix: string) {
    calls.push(prefix)
    if (prefix.startsWith(out)) throw Object.assign(Error('output denied'), { code: 'EACCES' })
    return realFs.mkdtempSync(prefix)
  } }
  const module = privateModule(new URL('../../../../plugin/bin/lib/host/opencode-request-files.mjs', import.meta.url), root, {}, undefined, {
    'node:fs': fs, 'node:os': { tmpdir: () => 'relative-temp' },
    'node:path': { ...realPath, resolve: (...args: string[]) => resolve(root, ...args) },
  }) as { renderEnvelopeRequests: (tasks: object[], out: string) => { request: string; taskfiles: { taskfile: string }[] } }
  const rendered = module.renderEnvelopeRequests([{ id: 'task', prompt: 'fallback prompt' }], out)
  expect(calls).toEqual([join(out, 'requests-'), join(root, 'relative-temp', 'opencode-requests-')])
  expect(isAbsolute(rendered.request)).toBe(true)
  expect(dirname(rendered.request)).toBe(join(root, 'relative-temp'))
  expect(rendered.taskfiles).toHaveLength(1)
  for (const { taskfile } of rendered.taskfiles) {
    expect(isAbsolute(taskfile)).toBe(true)
    expect(dirname(taskfile)).toBe(rendered.request)
    expect(readFileSync(taskfile, 'utf8')).toBe('fallback prompt')
  }
})
