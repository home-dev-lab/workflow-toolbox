import { afterEach, describe, expect, it, vi } from 'vitest'
import { posix, win32 } from 'node:path'

const machine = vi.hoisted(() => ({ env: {} as NodeJS.ProcessEnv, platform: 'linux' as NodeJS.Platform }))
const probe = vi.hoisted(() => vi.fn())
const home = vi.hoisted(() => vi.fn(() => '/fixture/home'))
vi.mock('node:child_process', () => ({ execFileSync: probe }))
vi.mock('node:os', () => ({ homedir: home }))

// Module-linking doubles preserve all production defaults, including the public wrappers.
import { claudeBinCandidates, resolveClaudeBinary, resolveClaudeRuntime } from '../src/runtimes.js'

afterEach(() => { vi.unstubAllGlobals(); probe.mockReset(); home.mockClear() })

function setup(env: NodeJS.ProcessEnv = {}, platform: NodeJS.Platform = 'linux') {
  machine.env = env
  machine.platform = platform
  vi.stubGlobal('process', machine)
  probe.mockImplementation(() => '9.9.9 (Claude Code)\n')
}

describe('resolveClaudeRuntime — controlled machine boundary', () => {
  it('resolves the explicit path and version from one probe, including the public path wrapper', () => {
    setup({ CLAUDE_BIN: '/fixture/claude' })
    expect(resolveClaudeRuntime()).toEqual({ path: '/fixture/claude', version: '9.9.9' })
    expect(probe.mock.calls).toEqual([['/fixture/claude', ['--version'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
    }]])
    expect(home).toHaveBeenCalledOnce()
    expect(resolveClaudeBinary()).toBe('/fixture/claude')
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it('keeps an answering binary with no parseable version', () => {
    setup({ CLAUDE_BIN: '/fixture/claude' })
    probe.mockReturnValue('hello\n')
    expect(resolveClaudeRuntime()).toEqual({ path: '/fixture/claude', version: null })
  })
})

describe('resolveClaudeRuntime — candidate fallback', () => {
  it('falls through a failed explicit candidate to PATH in order', () => {
    setup({ CLAUDE_BIN: '/fixture/broken' })
    probe.mockImplementationOnce(() => { throw Object.assign(new Error('failed'), { status: 7 }) })
    expect(resolveClaudeRuntime()).toEqual({ path: 'claude', version: '9.9.9' })
    expect(probe.mock.calls.map(([binary, args]) => [binary, args])).toEqual([
      ['/fixture/broken', ['--version']], ['claude', ['--version']],
    ])
  })

  it.each([undefined, ''])('uses PATH then the supplied home when CLAUDE_BIN is %s', (value) => {
    setup(value === undefined ? {} : { CLAUDE_BIN: value })
    probe.mockImplementationOnce(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) })
    expect(resolveClaudeRuntime()).toEqual({ path: posix.join('/fixture/home', '.local/bin/claude'), version: '9.9.9' })
    expect(probe.mock.calls.map(([binary]) => binary)).toEqual(['claude', posix.join('/fixture/home', '.local/bin/claude')])
  })

  it('refuses relative input and emits the original warning', () => {
    setup({ CLAUDE_BIN: './claude' })
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(resolveClaudeRuntime()).toEqual({ path: 'claude', version: '9.9.9' })
    expect(warning).toHaveBeenCalledWith('[runtimes] ignoring relative CLAUDE_BIN "./claude" — set an absolute path')
    expect(probe.mock.calls[0]?.[0]).toBe('claude')
    warning.mockRestore()
  })
})

describe('resolveClaudeRuntime — platform and failure', () => {
  it.each([
    ['C:\\tools\\claude.CMD', { shell: true }], ['C:\\tools\\claude.bat', { shell: true }],
    ['C:\\tools\\claude.exe', {}], ['C:\\tools\\claude.cmd.extra', {}],
  ] as const)('uses shell only for Windows cmd/bat: %s', (binary, shell) => {
    setup({ CLAUDE_BIN: binary }, 'win32')
    expect(resolveClaudeRuntime()).toEqual({ path: binary, version: '9.9.9' })
    expect(probe.mock.calls).toEqual([[binary, ['--version'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
      ...shell,
    }]])
  })

  it('returns null when every probe fails, including the public wrapper', () => {
    setup()
    probe.mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) })
    expect(resolveClaudeRuntime()).toBeNull()
    expect(resolveClaudeBinary()).toBeNull()
    expect(probe.mock.calls.map(([binary]) => binary)).toEqual([
      'claude', posix.join('/fixture/home', '.local/bin/claude'), 'claude', posix.join('/fixture/home', '.local/bin/claude'),
    ])
  })
})

describe('claudeBinCandidates', () => {
  it('accepts absolute Windows paths and rejects relative ones', () => {
    expect(claudeBinCandidates('C:\\Users\\u\\claude.exe', 'win32', 'C:\\Users\\u')).toEqual({
      rejectedRelative: null, candidates: ['C:\\Users\\u\\claude.exe', 'claude', win32.join('C:\\Users\\u', '.local/bin/claude')],
    })
    expect(claudeBinCandidates('bin\\claude.exe', 'win32', 'C:\\Users\\u').rejectedRelative).toBe('bin\\claude.exe')
    expect(win32.isAbsolute('C:\\Users\\u\\claude.exe')).toBe(true)
  })

  it('keeps POSIX absolute and relative semantics', () => {
    expect(claudeBinCandidates('/opt/claude', 'linux', '/home/u').candidates).toEqual(['/opt/claude', 'claude', posix.join('/home/u', '.local/bin/claude')])
    expect(claudeBinCandidates('./claude', 'linux', '/home/u').rejectedRelative).toBe('./claude')
  })
})
