import * as fs from 'node:fs'
import * as path from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { expect } from 'vitest'
// @ts-expect-error shared runtime source-function adapter
import { sourceFunctions } from '../../../../test-support/source-functions.mjs'
// @ts-expect-error Host JavaScript module.
import { SNAPSHOT_PROGRAM } from '../../../../../plugin/hooks/snapshot-program.js'
// @ts-expect-error Host JavaScript module.
import { createProcfs } from '../../../../../plugin/bin/lib/host/procfs.mjs'
export const laneHostDir = (worktree: string) => path.resolve(worktree, '../../..', '.host', createHash('sha256').update(worktree).digest('hex'))

export function snapshotTextFixture(supplied?: string) {
  const repo = '/source/repo', alias = '/source/repo-alias', target = '/private/snapshot/repo'
  const functions = sourceFunctions(fileURLToPath(new URL('../../../../../plugin/bin/lib/host/admission-snapshot.mjs', import.meta.url)), [
    'inside', 'existingExtendedPath', 'pathToken', 'enclosingQuote', 'assertNoLiveRepositoryPath', 'rewriteSnapshotText',
  ], {
    path: path.posix,
    AdmissionSnapshotError: class AdmissionSnapshotError extends Error {},
    realpathSync: { native: (candidate: string) => { throw Object.assign(new Error(candidate), { code: 'ENOENT' }) } },
  }, supplied)
  return {
    repo, alias,
    snapshot: { repo: target, rewrite: (text: string) => functions.rewriteSnapshotText(text, [alias, repo], target, repo) as string },
  }
}

export function snapshotProcess(missingClock = false) {
  return { run: async (argv: string[]) => {
    expect(argv[0]).toBe('node'); expect(argv[1]).toBe('-e')
    if (argv[3]?.endsWith('.json')) {
      return { exitCode: 0, stdout: fs.readFileSync(argv[3], 'utf8'), stderr: '' }
    }
    expect(argv).toHaveLength(5)
    expect(fileURLToPath(argv[3]!)).toBe(path.resolve(import.meta.dirname, '../../../../../plugin/hooks/snapshot-program.js'))
    const config = JSON.parse(argv[4]!)
    return { exitCode: 0, stdout: collect(config, missingClock), stderr: '' }
  } }
}

export function executeRenderJournal(argv: string[]) {
  expect(argv).toHaveLength(6)
  expect(argv.slice(0, 2)).toEqual(['node', '-e'])
  runInNewContext(argv[2]!, { require: (name: string) => {
    if (name === 'node:fs') return fs
    if (name === 'node:path') return path
    throw new Error(`unexpected journal dependency: ${name}`)
  }, Buffer, process: { argv: ['node', ...argv.slice(3)] } })
}

export function execFileSync(binary: string, args: string[]) {
  expect(binary).toBe(process.execPath)
  executeRenderJournal(['node', ...args])
}

type GitProbe = (args: string[], cwd: string) => { status: number; stdout: string; stderr: string }
function collectorRequire(root: string, missingClock: boolean, git?: GitProbe) {
  return (name: string) => {
    if (name === 'node:fs') return { ...fs, accessSync: () => { throw Object.assign(new Error('not executable'), { code: 'ENOENT' }) } }
    if (name === 'node:path') return path
    if (name === 'node:os') return { homedir: () => path.join(root, 'home'), tmpdir }
    if (name === 'node:child_process') return { spawnSync: (command: string, args: string[], options: { cwd: string }) => {
      expect(['git', 'getconf']).toContain(command)
      if (command === 'getconf') { expect(args).toEqual(['CLK_TCK']); return { status: missingClock ? 1 : 0, stdout: missingClock ? '' : '100\n', stderr: '' } }
      if (git) return git(args, options.cwd)
      return { status: 1, stdout: '', stderr: '' }
    } }
    throw new Error(`unexpected dependency: ${name}`)
  }
}

function collect(config: Record<string, unknown>, missingClock = false, git?: GitProbe) {
  let stdout = ''
  const root = path.dirname(String(config.configDir))
  class Clock extends Date {
    constructor(value: string | number = Date.parse(String(config.now))) { super(value) }
    static now() { return Date.parse(String(config.now)) }
  }
  const procRoot = path.join(root, 'proc')
  fs.mkdirSync(procRoot, { recursive: true })
  const process = { argv: ['node', 'collector', JSON.stringify({ suiteLockRoot: path.join(root, 'lock'), processEnv: {}, ...config })],
    pid: 9900, platform: 'linux', env: {}, kill: (pid: number) => {
      if (pid === 42) return true
      throw Object.assign(new Error('no process'), { code: 'ESRCH' })
    }, stdout: { write: (text: string) => { stdout += text } } }
  const ensureLaneHostDir = (worktree: string) => fs.mkdirSync(laneHostDir(worktree), { recursive: true })
  const fixtureProcfs = (options: Record<string, unknown>) => createProcfs({ ...options, root: options.root ?? procRoot })
  runInNewContext(SNAPSHOT_PROGRAM, { require: collectorRequire(root, missingClock, git), process, Date: Clock, Buffer, URL, laneHostDir, ensureLaneHostDir, createProcfs: fixtureProcfs })
  return stdout
}

export function snapshotCommand(argv: string[], git?: GitProbe) {
  expect(argv.slice(0, 2)).toEqual(['node', '-e'])
  return collect(JSON.parse(argv[4]!), false, git)
}

export async function runSnapshotCli(args: string[]) {
  const file = path.resolve(import.meta.dirname, '../../../../../plugin/hooks/snapshot-cli')
  const output = { status: 0, stdout: '', stderr: '' }
  const source = fs.readFileSync(file, 'utf8').replace(/^#![^\n]*\n/, '').replace("await import('./hooks.js')", 'await hooks')
  const require = createRequire(import.meta.url)
  const root = path.dirname(args[args.indexOf('--suite-root') + 1] || '/fixture/project')
  const process = { argv: ['node', file, ...args], env: {}, platform: 'linux', cwd: () => '/fixture',
    get exitCode() { return output.status }, set exitCode(value: number) { output.status = value },
    stdout: { write: (text: string) => { output.stdout += text } }, stderr: { write: (text: string) => { output.stderr += text } } }
  // @ts-expect-error Host JavaScript module.
  const hooks = await import('../../../../../plugin/hooks/hooks.js')
  await runInNewContext(source, { require: (name: string) => {
    if (name === 'node:child_process') return { spawnSync: () => { throw new Error('unexpected child') } }
    if (name === 'node:os') return { homedir: () => path.join(root, 'home') }
    return require(name)
  },
  process, hooks: { ...hooks, readSnapshot: async (_capability: unknown, config: Record<string, unknown>, layout: unknown) => JSON.parse(collect({ ...config, layout })) } })
  return output
}
