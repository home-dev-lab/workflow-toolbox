import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import { mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'
import { fileURLToPath } from 'node:url'

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(), execFileSync: vi.fn(),
}))
vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:os')>()
  return { ...original, tmpdir: vi.fn(original.tmpdir) }
})
const execute = vi.mocked(execFileSync)
const wait = vi.fn(() => 'timed-out')
const loaded = moduleSandbox({
  'node:fs': fs, 'node:os': { tmpdir }, 'node:child_process': { execFileSync },
  'node:crypto': { randomUUID: () => 'fixture-nonce' },
  '../suite-lock.mjs': { spawnNeedsShell: () => false },
  '../resolved-binary.mjs': { resolvedBinary: (name: string, env: object) => {
    expect([name, env]).toEqual(['git', {}])
    return '/fixture/bin/git'
  } },
}, { process: { env: {}, platform: 'linux' }, Atomics: { wait }, SharedArrayBuffer, Int32Array })
  .load(fileURLToPath(new URL('../../../../plugin/bin/lib/host/integration-quality.mjs', import.meta.url)))
const certifiedIndexDifference = loaded.certifiedIndexDifference as (options: object) => string
const cleanupCertification = loaded.cleanupCertification as (options: object) => void
const prepareCertification = loaded.prepareCertification as (root: string, runner: (...args: never[]) => unknown, base: string) => { checkout: string }
const roots: string[] = []
afterEach(() => {
  execute.mockReset()
  wait.mockClear()
  vi.mocked(tmpdir).mockClear()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it('uses the same absolute Git executable for every certified index operation', () => {
  execute.mockReturnValueOnce('tree\n').mockReturnValueOnce('').mockReturnValueOnce('changed.mjs\0')
  const result = certifiedIndexDifference({ into: tmpdir(), certification: { temp: tmpdir() } })
  expect(result).toBe('changed.mjs\0')
  const calls = execute.mock.calls
  expect(calls).toHaveLength(3)
  expect(calls.map(([program]) => program)).toEqual(['/fixture/bin/git', '/fixture/bin/git', '/fixture/bin/git'])
  expect(new Set(calls.map(([program]) => program)).size).toBe(1)
  expect(calls.map(([, args]) => args?.at(-1))).toEqual(['write-tree', 'tree', '-z'])
  expect(calls[1]?.[2]).toMatchObject({ env: { GIT_INDEX_FILE: join(tmpdir(), 'index'), GIT_NO_LAZY_FETCH: '1' } })
})

it('uses the resolved absolute Git executable for worktree cleanup including retries', () => {
  const temp = mkdtempSync(join(tmpdir(), 'wt-quality-cleanup-')); roots.push(temp)
  const checkout = join(temp, 'target'); mkdirSync(checkout)
  execute.mockImplementationOnce(() => { throw new Error('temporary lock') }).mockReturnValueOnce('')
  cleanupCertification({ certification: { root: temp, checkout, temp, registered: true } })
  expect(wait).toHaveBeenCalledExactlyOnceWith(expect.any(Int32Array), 0, 0, 100)
  expect(execute.mock.calls).toHaveLength(2)
  const [first, second] = execute.mock.calls
  expect(isAbsolute(String(first?.[0]))).toBe(true)
  expect(second).toEqual(first)
  expect(first?.[1]?.slice(-4)).toEqual(['worktree', 'remove', '--force', checkout])
  expect(first?.[2]).toMatchObject({ encoding: 'utf8', stdio: 'pipe', timeout: 120000 })
})

it('removes the allocated directory and rethrows the original error when canonicalizing it fails', () => {
  const base = mkdtempSync(join(tmpdir(), 'wt-quality-realpath-')); roots.push(base)
  const root = join(base, 'repository'); mkdirSync(root)
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { quality: 'node quality.mjs' } }))
  const failure = Object.assign(new Error('EACCES: realpath denied'), { code: 'EACCES' })
  vi.mocked(tmpdir).mockReturnValueOnce(base)
  const native = vi.spyOn(realpathSync, 'native').mockImplementationOnce(() => { throw failure })
  const runner = vi.fn()
  try {
    expect(() => prepareCertification(root, runner, 'HEAD')).toThrow(failure)
  } finally { native.mockRestore() }
  expect(readdirSync(base).filter((name) => name.startsWith('wt-certification-')), 'the allocated directory must not leak').toEqual([])
  expect(runner).not.toHaveBeenCalled()
})
