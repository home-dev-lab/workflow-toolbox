import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
// @ts-expect-error Node ESM host module
import { certifiedIndexDifference, cleanupCertification, prepareCertification } from '../../../../plugin/bin/lib/host/integration-quality.mjs'

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(), execFileSync: vi.fn(),
}))
vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:os')>()
  return { ...original, tmpdir: vi.fn(original.tmpdir) }
})
const execute = vi.mocked(execFileSync)
const roots: string[] = []
afterEach(() => {
  execute.mockReset()
  vi.mocked(tmpdir).mockClear()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it('canonicalizes an aliased temporary directory before registering and removing its own certification checkout', () => {
  const temp = mkdtempSync(join(tmpdir(), 'wt-quality-alias-')); roots.push(temp)
  const actual = join(temp, 'actual'); mkdirSync(actual)
  const alias = join(temp, 'alias'); symlinkSync(actual, alias, 'junction')
  const root = join(temp, 'repository'); mkdirSync(root)
  const manifest = JSON.stringify({ scripts: { quality: 'node quality.mjs' } })
  writeFileSync(join(root, 'package.json'), manifest)
  vi.mocked(tmpdir).mockReturnValueOnce(alias)
  const additions: string[] = []
  const runner = (_program: string, args: string[]) => {
    const checkout = args.at(-2)!
    mkdirSync(checkout)
    additions.push(checkout)
    writeFileSync(join(checkout, 'package.json'), manifest)
    return { status: 0, stdout: '' }
  }
  const certification = prepareCertification(root, runner, 'HEAD')
  const canonicalCheckout = (realpathSync.native ?? realpathSync)(certification.checkout)
  execute.mockReturnValue('')
  cleanupCertification({ certification })
  expect(additions, 'Git registration must receive the canonical checkout spelling').toEqual([canonicalCheckout])
  expect(execute.mock.calls[0]?.[1]?.at(-1), 'Git removal must use the same canonical checkout').toBe(canonicalCheckout)
})

it('uses the same absolute Git executable for every certified index operation', () => {
  execute.mockReturnValueOnce('tree\n').mockReturnValueOnce('').mockReturnValueOnce('changed.mjs\0')
  const result = certifiedIndexDifference({ into: tmpdir(), certification: { temp: tmpdir() } })
  expect(result).toBe('changed.mjs\0')
  const calls = execute.mock.calls
  expect(calls).toHaveLength(3)
  expect(calls.every(([program]) => isAbsolute(String(program)))).toBe(true)
  expect(new Set(calls.map(([program]) => program)).size).toBe(1)
  expect(calls.map(([, args]) => args?.at(-1))).toEqual(['write-tree', 'tree', '-z'])
  expect(calls[1]?.[2]).toMatchObject({ env: { GIT_INDEX_FILE: join(tmpdir(), 'index'), GIT_NO_LAZY_FETCH: '1' } })
})

it('uses the resolved absolute Git executable for worktree cleanup including retries', () => {
  const temp = mkdtempSync(join(tmpdir(), 'wt-quality-cleanup-')); roots.push(temp)
  const checkout = join(temp, 'target'); mkdirSync(checkout)
  execute.mockImplementationOnce(() => { throw new Error('temporary lock') }).mockReturnValueOnce('')
  cleanupCertification({ certification: { root: temp, checkout, temp, registered: true } })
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
