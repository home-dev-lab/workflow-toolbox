import assert from 'node:assert/strict'
import { join, resolve, sep } from 'node:path'
import { snapshotMemoryFiles } from './snapshot-memory-files.js'

type Repository = { head: string; commits: Set<string> }
const listings = [['ls-tree', '-r', '--name-only', 'HEAD', '-z'], ['ls-files', '--cached', '-z'], ['ls-files', '--others', '--exclude-standard', '-z']]
const trackedNames = '.lane/pilot-report.md\0.lane/tdd-report.md\0.lane/typecheck.log\0'

function runGit(memory: ReturnType<typeof snapshotMemoryFiles>, repositories: Map<string, Repository>, call: unknown[]) {
  const [binary, argv, options] = call as [string, string[], { cwd: string; encoding?: string; stdio: unknown }]
  assert.equal(binary, 'git')
  const state = repositories.get(options.cwd)
  assert.ok(state, `unexpected cwd: ${options.cwd}`)
  if (argv[0] === 'cat-file') {
    assert.deepEqual(argv, ['cat-file', '-e', `${argv[2]!.slice(0, 40)}^{commit}`])
    assert.equal(options.stdio, 'ignore')
    if (!state.commits.has(argv[2]!.slice(0, 40))) throw new Error('missing commit')
    return Buffer.alloc(0)
  }
  assert.deepEqual(options, { cwd: options.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  if (JSON.stringify(argv) === '["rev-parse","HEAD"]') return `${state.head}\n`
  assert.ok(listings.some(args => JSON.stringify(args) === JSON.stringify(argv)), `unexpected argv: ${JSON.stringify(argv)}`)
  if (argv.includes('--others')) return '.lane/summary.json\0'
  return trackedNames + (memory.fs.existsSync(join(options.cwd, 'changed.txt')) ? 'changed.txt\0' : '')
}

function fileAdapter(memory: ReturnType<typeof snapshotMemoryFiles>) {
  const descriptors = new Map<number, string>()
  return { ...memory.fs,
    openSync: (file: string, flags: string | number) => {
      const fd = memory.fs.openSync(file, flags)
      descriptors.set(fd, file)
      return fd
    },
    readFileSync: (file: string | number, encoding?: unknown) => memory.fs.readFileSync(typeof file === 'number' ? descriptors.get(file)! : file, encoding),
    lstatSync: (file: string, options?: { throwIfNoEntry?: boolean }) => {
      if (options?.throwIfNoEntry === false && !memory.fs.existsSync(file)) return undefined
      return memory.fs.lstatSync(file)
    } }
}

export function fidelityMemory() {
  const memory = snapshotMemoryFiles()
  memory.fs.mkdirSync(resolve(sep, 'scratch'))
  const repositories = new Map<string, Repository>()
  const repository = (root: string) => {
    const state = { head: 'a'.repeat(40), commits: new Set(['a'.repeat(40)]) }
    repositories.set(root, state)
    return (...args: string[]) => {
      if (args[0] === 'commit' && args.at(-1) === 'changed') {
        state.head = 'b'.repeat(40); state.commits.add(state.head)
      } else {
        const allowed = [['init', '-q'], ['add', '.'], ['commit', '-qm', 'base'], ['rev-parse', 'HEAD'], ['add', 'changed.txt']]
        assert.ok(allowed.some(argv => JSON.stringify(argv) === JSON.stringify(args)), `unexpected fixture argv: ${JSON.stringify(args)}`)
      }
      return { status: 0, stdout: args[0] === 'rev-parse' ? `${state.head}\n` : '', stderr: '' }
    }
  }
  return { fs: fileAdapter(memory), repository, execFileSync: (...call: unknown[]) => runGit(memory, repositories, call) }
}
