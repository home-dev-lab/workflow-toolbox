import { expect } from 'vitest'

export function assertWaveGitCall(args: string[], options: Record<string, unknown>) {
  const command = args[0]
  const expected: Record<string, string[]> = {
    'for-each-ref': ['for-each-ref', '--format=%(refname) %(objectname) %(committerdate:iso-strict)', 'refs/heads', 'refs/remotes'],
    worktree: ['worktree', 'list', '--porcelain', '-z'],
    'ls-tree': ['ls-tree', '-r', '--name-only', '-z', args[4]!],
    'cat-file': ['cat-file', '-s', args[2]!],
    show: args.includes('--format=%cI') ? ['show', '-s', '--format=%cI', args[3]!] : ['show', args[1]!],
    'merge-base': ['merge-base', '--is-ancestor', args[2]!, args[3]!],
    grep: ['grep', '--no-color', '-c', '-F', '-e', args[5]!, args[6]!, '--'],
  }
  if (expected[command!]) expect(args).toEqual(expected[command!])
  if (command === 'log' && args.includes('--no-textconv')) {
    expect(args).toEqual(['log', '--no-color', '--all', '--oneline', '--no-textconv', '--no-ext-diff', '-n', '5', args[8]!, '--'])
  }
  const env = options.env as Record<string, string>
  expect(options).toMatchObject({ timeout: 20000, maxBuffer: 8388608, stdio: ['ignore', 'pipe', 'pipe'] })
  expect(Object.keys(env).filter(key => key.startsWith('GIT_')).sort()).toEqual(['GIT_NO_LAZY_FETCH', 'GIT_OPTIONAL_LOCKS', 'GIT_TERMINAL_PROMPT'])
  expect(env.GIT_NO_LAZY_FETCH).toBe('1'); expect(env.GIT_TERMINAL_PROMPT).toBe('0'); expect(env.GIT_OPTIONAL_LOCKS).toBe('0')
}
