import { posix, resolve, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { fixtureKey } from './helpers/fixture-path.js'
import { memoryFiles } from './helpers/memory-files.js'
import { fixtureGit } from './helpers/gate-repository-fixture.js'
import { lifecycleSandbox } from './helpers/lifecycle-sandbox.js'
import { wakeFloorFixture } from './helpers/wake-floor-fixture.js'
import { moduleSandbox } from './helpers/entry-module-sandbox.js'

it.each([posix, win32])('fixture reads and symlink classification accept $sep paths', (path) => {
  const memory = memoryFiles()
  memory.fs.mkdirSync('/fixture')
  memory.fs.writeFileSync('/fixture/file', 'bytes')
  const file = path.resolve('/fixture/file')
  expect(memory.entries.has(fixtureKey(file))).toBe(true)
  expect(memory.fs.readFileSync(file, 'utf8')).toBe('bytes')
  memory.fs.symlinkSync('/fixture/file', '/fixture/link')
  expect(memory.entries.has(fixtureKey(path.resolve('/fixture/link')))).toBe(false)
  expect(memory.fs.existsSync(path.resolve('/fixture/link'))).toBe(true)
})

it.each([posix, win32])('repository discovery accepts $sep paths', (path) => {
  const root = path.resolve('/fixture/repository')
  fixtureGit(root, ['init'])
  expect(fixtureGit(path.join(root, 'nested'), ['rev-parse', '--show-toplevel'])).toBe(`${root}\n`)
})

it.each([posix, win32])('lifecycle git accepts $sep fixture cwd', (path) => {
  const sandbox = lifecycleSandbox()
  expect(sandbox.childProcess.execFileSync('git', ['rev-parse', 'HEAD'], { cwd: path.resolve('/fixture/work') }))
    .toBe('0123456789abcdef0123456789abcdef01234567\n')
})

it.each([posix, win32])('wake-floor unavailable git accepts $sep paths', (path) => {
  const fixture = wakeFloorFixture()
  const file = new URL('../../../../plugin/bin/wt-wake-floor.mjs', import.meta.url)
  const project = path.resolve('/fixture/project')
  fixture.fs.mkdirSync(project)
  const state = path.resolve('/fixture/state')
  fixture.fs.mkdirSync(path.join(state, 'wt-queue-gate'), { recursive: true })
  const slug = resolve(project).replace(/[^A-Za-z0-9-]/g, '-')
  fixture.fs.writeFileSync(path.join(state, 'wt-queue-gate', `engine-${slug}.json`),
    JSON.stringify({ declaredAtMs: fixture.Clock.now(), sessionId: 'session' }))
  const result = fixture.run(fileURLToPath(file), ['--once', '--project', project], {
    XDG_STATE_HOME: state, PATH: path.join('/fixture', 'empty-path'), CLAUDE_CODE_SESSION_ID: 'session', WT_WAKE_FLOOR_IDLE_MINUTES: '0.001',
  })
  expect(result.stdout).toContain('git worktree list unavailable')
})

it.each([posix, win32])('fixture membership accepts $sep forms', (path) => {
  expect(fixtureKey(path.resolve('/fixture/example'))).toBe('/fixture/example')
})

it.each([posix, win32])('quality lint paths preserve $sep spelling and reject missing coverage', async (path) => {
  const module = moduleSandbox(fileURLToPath(new URL('../../../scripts/quality-changed-lint.mjs', import.meta.url)), {
    process: {}, modules: { 'node:path': path, eslint: {}, 'typescript-eslint': {},
      './quality-changed-measure.mjs': {}, './quality-changed-functions.mjs': {} },
  })
  const lintText = module.lintText as (eslint: unknown, root: string, file: string, text: string) => Promise<unknown>
  const eslint = {
    calculateConfigForFile: async () => ({ rules: {
      complexity: [2, 10], 'max-lines-per-function': [2, { max: 40, skipBlankLines: true, skipComments: true, IIFEs: true }],
      '@typescript-eslint/no-explicit-any': [2],
    } }),
    lintText: async (_text: string, options: { filePath: string }) => {
      expect(options.filePath).toBe(path.join('/fixture', 'code.mjs'))
      return []
    },
  }
  await expect(lintText(eslint, '/fixture', 'code.mjs', '')).rejects.toThrow('eslint did not lint')
})
