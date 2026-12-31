import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { snapshotCommand, laneHostDir } from './snapshot-unit.js'
import { canonical } from './what-is-running-path.js'
// @ts-expect-error Host JavaScript module.
import * as hooksModule from '../../../../../plugin/hooks/hooks.js'
// @ts-expect-error Host JavaScript module.
import * as artifactHelpers from '../../../../../plugin/hooks/snapshot-program.js'
// @ts-expect-error Host JavaScript module.
import { PHASES } from '../../../../../plugin/bin/lib/lifecycle-state-machine.mjs'
// @ts-expect-error Fixture JavaScript module.
import { captureHasPane } from '../fixtures/what-is-running/host-capture-match.mjs'
import { HOST_USER_CONFIG_TYPES } from '../fixtures/what-is-running/host-user-config-types.mjs'

export async function hooksSelftest(file: string, filter?: string, temporaryRoot = tmpdir(), makeTemporary = (prefix: string) => fs.mkdtempSync(prefix)) {
  const mkdtempSync = (prefix: string) => canonical(makeTemporary(prefix))
  const root = mkdtempSync(path.join(temporaryRoot, 'hooks-unit-'))
  const output = { status: 0, stdout: '', stderr: '', error: undefined }
  const process = { env: { HOME: root, CLAUDE_CONFIG_DIR: root, WT_WIR_HOST_VERSION: 'fixture',
    WT_WIR_HOST_DECLARATIONS: path.join(path.dirname(file), 'render-props.host.d.ts'), WT_WIR_SELFTEST_FILTER: filter },
  argv: ['node', file], pid: 42, platform: 'linux', execPath: 'node', cwd: () => root,
  get exitCode() { return output.status }, set exitCode(value: number) { output.status = value } }
  const source = fs.readFileSync(file, 'utf8').replace(/^import .*;\r?\n/gm, '')
    .replaceAll('import.meta.url', JSON.stringify(pathToFileURL(file).href))
  const execFileSync = selftestCommands(root, process.env)
  const globals = { assert, ...fs, ...path, fileURLToPath, hooksModule, artifactHelpers, laneHostDir, PHASES, captureHasPane,
    HOST_USER_CONFIG_TYPES, process, Date, URL, structuredClone, tmpdir: () => root, homedir: () => root, execFileSync,
    mkdtempSync,
    spawnSync: () => { throw new Error('unexpected version probe') },
    console: { log: (text: string) => { output.stdout += `${text}\n` } } }
  try {
    delete (globals as Record<string, unknown>).default
    const execute = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => (...values: unknown[]) => Promise<void>
    await new execute(...Object.keys(globals), source)(...Object.values(globals))
    return output
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
}

function selftestCommands(root: string, env: Record<string, string | undefined>) {
  const git = selftestGit()
  const node = selftestNode(root, env, git.probe)
  return (binary: string, args: string[], options: { env?: Record<string, string>; cwd?: string } = {}) => {
    if (binary === 'node') return node(args)
    if (binary === 'bash') return failedTmuxCreation(args[0]!, options.env!)
    if (binary === 'git') return git.execute(args, options.cwd!)
    throw new Error(`unexpected selftest command: ${binary}`)
  }
}

function selftestNode(root: string, env: Record<string, string | undefined>, git: NonNullable<Parameters<typeof snapshotCommand>[1]>) {
  return (args: string[]) => {
    if (args[0] === '-e') return snapshotCommand(['node', ...args], git)
    if (args[0] === '--input-type=module') return runPrintEntry(args[2]!, env, root)
    assert(args[0]?.endsWith('host-capture-match.mjs'), 'expected capture matcher entry')
    assert(captureHasPane(fs.readFileSync(args[1]!, 'utf8')))
    return ''
  }
}

function selftestGit() {
  const repos = new Map<string, { branch: string; head: string; branches: Map<string, string> }>()
  let sequence = 0
  const execute = (argv: string[], cwd: string) => {
    const args = argv[0] === '-c' ? argv.slice(2) : argv
    if (args[0] === 'init') { repos.set(cwd, { branch: args[2]!, head: '', branches: new Map() }); return '' }
    const repo = repos.get(cwd)!
    assert(repo, 'git fixture repository initialized')
    if (args[0] === 'add') return ''
    if (args[0] === 'commit') { repo.head = String(++sequence).padStart(40, '0'); repo.branches.set(repo.branch, repo.head); return '' }
    if (args[0] === 'branch') { repo.branches.set(args[1]!, repo.head); return '' }
    assert.equal(args[0], 'checkout')
    repo.branch = args[1]!; repo.head = repo.branches.get(repo.branch)!
    return ''
  }
  const probe = (args: string[], cwd: string) => {
    const repo = [...repos].find(([root]) => cwd === root || cwd.startsWith(root + path.sep))?.[1]
    if (!repo) return { status: 1, stdout: '', stderr: '' }
    const answers: Record<string, string> = { 'branch --show-current': repo.branch, 'status --porcelain': '', 'rev-parse HEAD': repo.head,
      [`reflog show --format=%H ${repo.branch}`]: repo.branches.get(repo.branch)! }
    assert(Object.hasOwn(answers, args.join(' ')), `unexpected git probe: ${args.join(' ')}`)
    return { status: 0, stdout: answers[args.join(' ')]!, stderr: '' }
  }
  return { execute, probe }
}

function runPrintEntry(source: string, env: Record<string, string | undefined>, root: string) {
  let stdout = ''
  runInNewContext(source, { process: { env, argv: ['node'], cwd: () => root },
    console: { log: logLine(text => { stdout += text }) } })
  return stdout
}

function failedTmuxCreation(file: string, env: Record<string, string>) {
  const source = fs.readFileSync(file, 'utf8')
  const creation = source.indexOf('tmux new-session ')
  const cleanup = source.indexOf('trap cleanup EXIT INT TERM')
  assert(creation >= 0 && cleanup > creation, 'cleanup must be armed only after successful creation')
  assert.match(source.slice(creation, cleanup), /\|\| exit 1/)
  fs.writeFileSync(env.MOCK_TMUX_LOG!, 'new-session -d -s wir-e2e-42-1-1 fixture\n')
  throw new Error('tmux creation refused')
}
import { logLine } from '../../../../test-support/captured-output.mjs'
