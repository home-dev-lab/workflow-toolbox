import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => { vi.doUnmock('node:path'); vi.resetModules() })

const platforms = [
  ['posix', path.posix, '/fixture'],
  ['win32', path.win32, 'C:\\fixture'],
] as const

function usePaths(api: typeof path, cwd: string) {
  const paths = { ...api, resolve: (...parts: string[]) => api.resolve(cwd, ...parts) }
  vi.resetModules()
  vi.doMock('node:path', () => ({ ...paths, default: paths }))
  return paths
}

it.each(platforms)('%s walk fixture resolves aliases and removes native subtrees', async (_name, api, cwd) => {
  const paths = usePaths(api, cwd)
  const { createWalkMemory } = await import('./helpers/walk-memory.js')
  const { fs } = createWalkMemory()
  const root = fs.mkdtempSync(paths.join(cwd, 'walk-'))
  const dir = paths.join(root, 'actual'), alias = paths.join(root, 'alias')
  fs.mkdirSync(dir)
  fs.writeFileSync(paths.join(dir, 'agent.md'), 'fixture')
  fs.symlinkSync(dir, alias)
  expect(fs.realpathSync(paths.join(alias, 'agent.md'))).toBe(paths.join(dir, 'agent.md'))
  expect(fs.opendirSync(alias).readSync()).toEqual({ name: 'agent.md' })
  fs.rmSync(dir, { recursive: true, force: true })
  expect(() => fs.statSync(paths.join(dir, 'agent.md'))).toThrow('missing:')
})

it.each(platforms)('%s fidelity fixture recognizes native absolute symlink lookups', async (_name, api, cwd) => {
  const paths = usePaths(api, cwd)
  const { fidelityMemory } = await import('./helpers/fidelity-memory.js')
  const { fs } = fidelityMemory()
  const root = fs.mkdtempSync(paths.join(paths.sep, 'scratch', 'fidelity-'))
  fs.writeFileSync(paths.join(root, 'gate.log'), 'fixture')
  const link = paths.join(root, 'inside.log')
  fs.symlinkSync('gate.log', link)
  expect(fs.lstatSync(paths.resolve(link))?.isSymbolicLink()).toBe(true)
  expect(fs.readFileSync(paths.resolve(link), 'utf8')).toBe('fixture')
  expect(fs.readlinkSync(paths.resolve(link))).toBe('gate.log')
})
