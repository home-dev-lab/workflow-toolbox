import { describe, expect, it } from 'vitest'
import { memoryFiles, memoryIndex } from './memory-index.js'
import { git, mkdirSync, mkdtempSync, resetVersionFixture, runVersionHook, writeFileSync } from './version-guard-fixture.js'
import { posix, win32, join, resolve } from 'node:path'

it('finds guard filesystem entries across POSIX, rooted Windows and drive paths', () => {
  const { fs } = memoryFiles()
  fs.mkdirSync(posix.join('/', 'fixture'))
  const spellings = [posix.join('/', 'fixture', 'x'), win32.join('D:\\', 'fixture', 'x'), win32.join('\\', 'fixture', 'x')]
  for (const file of spellings) {
    fs.writeFileSync(file, file)
    for (const lookup of spellings) expect(fs.readFileSync(lookup, 'utf8')).toBe(file)
  }
})

it('finds staged guard bytes across host cwd spellings', () => {
  const memory = memoryFiles(), root = posix.join('/', 'fixture')
  memory.fs.mkdirSync(root)
  memory.fs.writeFileSync(win32.join('D:\\', 'fixture', 'x'), 'staged bytes')
  const index = memoryIndex(root, memory)
  index.git('add', '.')
  for (const cwd of [win32.join('D:\\', 'fixture'), win32.join('\\', 'fixture')]) {
    expect(index.run('git', ['show', ':x'], { cwd, encoding: 'utf8' })).toBe('staged bytes')
  }
})

it('the in-memory filesystem refuses missing parents and keeps exact written bytes', () => {
  const memory = memoryFiles()
  expect(() => memory.fs.writeFileSync('/missing/file', 'é\n')).toThrow('ENOENT')
  memory.fs.mkdirSync('/missing')
  memory.fs.writeFileSync('/missing/file', 'é\n')
  expect(memory.fs.readFileSync('/missing/file', 'utf8')).toBe('é\n')
  expect(memory.fs.readFileSync('/missing/file')).toEqual(Buffer.from('é\n'))
  expect(memory.fs.readdirSync('/missing')).toEqual(['file'])
})

it('the index checks exact argv, cwd and encoding and distinguishes staged from working bytes', () => {
  const memory = memoryFiles()
  memory.fs.mkdirSync('/repo')
  memory.fs.writeFileSync('/repo/package.json', '{"version":"1"}')
  const index = memoryIndex('/repo', memory)
  index.git('add', '.')
  memory.fs.writeFileSync('/repo/package.json', '{"version":"2"}')
  expect(index.run('git', ['show', ':package.json'], { cwd: '/repo', encoding: 'utf8' })).toBe('{"version":"1"}')
  expect(() => index.run('git', ['show', ':package.json'], { cwd: '/other', encoding: 'utf8' })).toThrow()
  expect(() => index.run('git', ['show', ':package.json'], { cwd: '/repo', encoding: 'buffer' })).toThrow()
  expect(() => index.run('git', ['show', 'package.json'], { cwd: '/repo', encoding: 'utf8' })).toThrow('missing object')
})

function eligibleInput(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: resolve('/fixtures/repo'), tool_input: { command: 'git commit -m fixture' }, ...overrides })
}
function divergentFixture() {
  resetVersionFixture()
  const root = resolve('/fixtures/repo')
  mkdirSync(joinPath(root, '.claude-plugin'), { recursive: true })
  writeFileSync(joinPath(root, '.claude-plugin/plugin.json'), '{"version":"2.0.0"}')
  writeFileSync(joinPath(root, 'package.json'), '{"version":"1.0.0"}')
  git(root, 'add', '.')
  return root
}
const joinPath = join

describe('complete entry execution with explicit synthetic host capabilities', () => {
  it.each([undefined, '', 'enforce'])('unset, empty and enforce mode retain the exact deny envelope (%s)', (mode) => {
    const root = divergentFixture()
    const result = runVersionHook(root, eligibleInput(), { WT_GUARD_MODE: mode })
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason:
      'Versions diverged for .: .claude-plugin/plugin.json is "2.0.0"; package.json is "1.0.0".\nSet every carrier to "2.0.0", stage them, then rerun git commit.' } })
    expect(result.status).toBe(0)
  })
})

it('omitted and empty cwd use the process cwd, while another tool never executes matching command text', () => {
  const root = divergentFixture()
  for (const cwd of [undefined, '']) expect(runVersionHook(root, eligibleInput({ cwd })).stdout).toContain('permissionDecision')
  expect(runVersionHook(root, eligibleInput({ tool_name: 'Read' })).stdout).toBe('')
  expect(runVersionHook(root, eligibleInput({ tool_input: { command: 'printf x; git commit -m fixture' } })).stdout).toContain('permissionDecision')
})

it('invalid JSON exercises the original fail-open trace without an external process', () => {
  const root = mkdtempSync('/fixtures/invalid-')
  const result = runVersionHook(root, '{')
  expect(result.stdout).toBe('')
  expect(result.stderr).toMatch(/^wt-version-guard-hook.mjs: FAILED OPEN - /)
  expect(result.status).toBe(0)
})

it('the complete version entry asks the real default adapters for an exact ordered query list', () => {
  const root = divergentFixture()
  const result = runVersionHook(root, eligibleInput())
  expect(result.calls).toEqual([
    { program: 'git', args: ['rev-parse', '--show-toplevel'], options: { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] } },
    { program: 'git', args: ['diff', '--cached', '--name-only'], options: { cwd: root, encoding: 'utf8' } },
    { program: 'git', args: ['ls-files', '--error-unmatch', '--cached', '--', '.claude-plugin/.claude-plugin/plugin.json'], options: { cwd: root, stdio: 'ignore' } },
    { program: 'git', args: ['ls-files', '--error-unmatch', '--cached', '--', '.claude-plugin/plugin.json'], options: { cwd: root, stdio: 'ignore' } },
    { program: 'git', args: ['show', ':.claude-plugin/plugin.json'], options: { cwd: root, encoding: 'utf8' } },
    { program: 'git', args: ['ls-files', '--error-unmatch', '--cached', '--', 'package.json'], options: { cwd: root, stdio: 'ignore' } },
    { program: 'git', args: ['show', ':package.json'], options: { cwd: root, encoding: 'utf8' } },
    { program: 'git', args: ['ls-files', '--error-unmatch', '--cached', '--', '.claude-plugin/marketplace.json'], options: { cwd: root, stdio: 'ignore' } },
  ])
})

it('rejects a staged query with an unexpected binary before answering from the index', () => {
  const memory = memoryFiles()
  memory.fs.mkdirSync('/repo')
  memory.fs.writeFileSync('/repo/package.json', '{"version":"1"}')
  const index = memoryIndex('/repo', memory)
  index.git('add', '.')
  expect(() => index.run('other', ['show', ':package.json'], { cwd: '/repo', encoding: 'utf8' })).toThrow()
})
