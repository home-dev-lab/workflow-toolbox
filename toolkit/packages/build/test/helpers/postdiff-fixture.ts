import { resolve } from 'node:path'
import { expect } from 'vitest'
import { hookSandbox } from './hook-sandbox.js'

const ROOT = '/fixture/work'
const CONFIG = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null']

export function postdiffFixture() {
  const sandbox = hookSandbox()
  sandbox.fs.mkdirSync(ROOT)
  let status = ''
  let gitError: Error | null = null
  const hashes = new Map<string, string>()
  const write = (path: string, text: string, hash = '1111111111111111111111111111111111111111') => {
    const file = resolve(ROOT, path)
    sandbox.fs.mkdirSync(resolve(file, '..'), { recursive: true })
    sandbox.fs.writeFileSync(file, text)
    hashes.set(path, hash)
  }
  const execFileSync = (command: string, args: string[], options: Record<string, unknown>) => {
    expect(command).toBe('git')
    expect(options).toMatchObject({ cwd: ROOT, encoding: 'utf8', maxBuffer: 67108864 })
    if (gitError) throw gitError
    if (args.at(-1) === '--untracked-files=all') {
      expect(args).toEqual([...CONFIG, 'status', '--porcelain=v1', '-z', '--untracked-files=all'])
      expect(options).not.toHaveProperty('input')
      return status
    }
    expect(args).toEqual([...CONFIG, 'hash-object', '--stdin-paths'])
    const paths = String(options.input).split('\n')
    expect(paths.pop()).toBe('')
    return `${paths.map((path) => {
      if (path === 'before.txt') return '3333333333333333333333333333333333333333'
      const hash = hashes.get(path)
      if (!hash) throw new Error(`unscripted hash: ${path}`)
      return hash
    }).join('\n')}\n`
  }
  const run = (args: string[]) => sandbox.run('wt-lane-postdiff-check.mjs', {}, {}, args,
    { 'node:child_process': { execFileSync } })
  const snapshot = () => run(['snapshot', '--worktree', ROOT, '--out', `${ROOT}/before.txt`])
  const check = (brief = 'src', extra: string[] = []) => run(['check', '--worktree', ROOT,
    '--before', `${ROOT}/before.txt`, '--brief-paths', brief, ...extra])
  return { ...sandbox, root: ROOT, write, run, snapshot, check,
    status: (raw: string) => { status = raw }, failGit: (error: Error) => { gitError = error } }
}
