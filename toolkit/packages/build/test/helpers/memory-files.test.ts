import { expect, it } from 'vitest'
import { memoryFiles } from './memory-files.js'
import { win32, posix } from 'node:path'
import { isolatedModule } from './isolated-module.js'
import { createWalkMemory } from './walk-memory.js'
import { agentMemoryFs } from './agent-memory-fs.js'
import * as hooks from '../../../../test-support/memory-hook-files.js'
// @ts-expect-error standalone memory adapter
import { memoryFiles as unitMemoryFiles } from './unit-memory-files.mjs'
import { files as virtualFiles } from '../../../../test-support/virtual-file-operations.mjs'

const sharedMemory = new URL('../../../../test-support/memory-files.ts', import.meta.url)
type SharedMemory = typeof import('../../../../test-support/memory-files.js')

async function windowsMemory() {
  return await isolatedModule(sharedMemory, { 'node:path': { ...win32, posix } }, { Buffer }) as SharedMemory
}

it('keeps shared memory paths POSIX when the host path module is win32', async () => {
  const fs = await windowsMemory()
  expect(() => fs.mkdirSync('Z:/scratch/nested', { recursive: true })).not.toThrow()
  fs.mkdirSync('/scratch/nested', { recursive: true })
  fs.writeFileSync('/scratch/nested/file', 'portable')
  expect(fs.realpathSync('/scratch/nested/file')).toBe('/scratch/nested/file')
  expect(fs.readdirSync('/scratch/nested')).toEqual(['file'])
})

it('throws ENOENT instead of recursing when the shared memory root is absent', async () => {
  const fs = await windowsMemory()
  fs.rmSync('/', { recursive: true, force: true })
  expect(() => fs.mkdirSync('/missing/child', { recursive: true })).toThrowError(expect.objectContaining({ code: 'ENOENT' }))
})

it.each([
  ['hooks', () => { hooks.resetFiles(); return hooks.memoryFiles }],
  ['unit host', () => unitMemoryFiles(() => 1_800_000_000_000)],
  ['virtual host', () => virtualFiles],
  ['agent', () => agentMemoryFs],
] as const)('uses one POSIX key space in the %s memory double', (_name, create) => {
  const fs = create()
  const root = `/portable-${_name.replace(/ /g, '-')}`
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(`${root}/file`, 'same bytes')
  expect(fs.readFileSync(win32.join('Z:\\', root, 'file'), 'utf8')).toBe('same bytes')
  fs.rmSync(root, { recursive: true, force: true })
})

it('uses POSIX keys for the walk double while accepting native caller spellings', () => {
  const { fs } = createWalkMemory()
  const root = fs.mkdtempSync('Z:\\scratch\\walk-')
  fs.mkdirSync(win32.join(root, 'nested'))
  fs.writeFileSync(win32.join(root, 'nested', 'file'), 'walk bytes')
  expect(fs.opendirSync('/scratch/walk-1/nested').readSync()).toEqual({ name: 'file' })
  fs.rmSync(root, { recursive: true, force: true })
  expect(() => fs.statSync('/scratch/walk-1/nested/file')).toThrow('missing:')
})

it('requires a real parent, enforces exclusive creation and preserves descriptor identity', () => {
  const { fs } = memoryFiles()
  expect(() => fs.writeFileSync('/missing/child', 'x')).toThrow('ENOENT')
  fs.mkdirSync('/owned'); fs.writeFileSync('/owned/file', 'é')
  expect(fs.statSync('/owned/file').size).toBe(2)
  expect(() => fs.writeFileSync('/owned/file', 'x', { flag: 'wx' })).toThrow('EEXIST')
  const fd = fs.openSync('/owned/file', 'r')
  expect(fs.readFileSync(fd, 'utf8')).toBe('é')
  fs.renameSync('/owned/file', '/owned/renamed')
  expect(fs.readFileSync('/owned/renamed', 'utf8')).toBe('é')
  fs.closeSync(fd)
  expect(fs.existsSync('/owned/file')).toBe(false)
})

it('keeps directory traversal and write observations ordered', () => {
  const memory = memoryFiles(), { fs } = memory
  fs.mkdirSync('/owned'); fs.writeFileSync('/owned/a', 'one'); fs.appendFileSync('/owned/a', 'two')
  const directory = fs.opendirSync('/owned')
  expect(directory.readSync()).toMatchObject({ name: 'a' }); expect(directory.readSync()).toBeNull()
  expect(fs.readFileSync('/owned/a', 'utf8')).toBe('onetwo')
  expect(memory.calls.map((call) => call.method)).toEqual(['writeFileSync', 'writeFileSync', 'readdirSync', 'readFileSync'])
})
