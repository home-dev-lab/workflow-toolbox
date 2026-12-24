import * as fs from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { moduleSandbox } from './module-sandbox.js'

type Gate = { name: string; command: string; cwd: string }
type Problem = { gate: Gate; status: string }
type State = ReturnType<typeof runtimeState>
type Runtime = { root: string; state: State; events: Record<string, unknown>[]; filesystem: typeof fs }
function runtimeState() {
  const gate: Gate = { name: 'test', command: 'pnpm test', cwd: 'toolkit' }
  return { declaration: { gates: [gate], paths: ['plugin/', 'toolkit/'] } as { gates: Gate[]; paths: string[] } | null,
    paths: ['plugin/thing.mjs'], problems: [{ gate, status: 'MISSING' }] as Problem[], firings: 0,
    branch: 'main', remoteDefault: 'public/main' as string | null, head: 'a'.repeat(40), tracking: null as string | null,
    checks: 0, failCheck: 0, denyMarkerWrite: false }
}
export function gateEvidenceRuntime(root: string, filesystem = fs) {
  const runtime: Runtime = { root, state: runtimeState(), events: [], filesystem }
  const { state, events } = runtime
  function run(release = false, command = release ? 'git push public HEAD:main' : 'git commit -m x',
    extraEnv: Record<string, string> = {}, payload: Record<string, unknown> | string = {}) {
    const env = { HOME: root, XDG_STATE_HOME: root, CLAUDE_CONFIG_DIR: root, ...extraEnv }
    const input = typeof payload === 'string' ? payload : JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash',
      cwd: root, tool_use_id: 'fixture-call', tool_input: { command }, ...payload })
    let stdout = '', stderr = ''
    const process = { env, platform: 'linux', pid: 41, cwd: () => root,
      stdout: { write: (text: string) => { stdout += text } }, stderr: { write: (text: string) => { stderr += text } } }
    const modules = dependencies(runtime, input, env, process)
    const file = fileURLToPath(new URL(`../../../../../plugin/bin/wt-${release ? 'release-push-' : 'gate-'}evidence-guard-hook.mjs`, import.meta.url))
    moduleSandbox(modules, { process, Date: FixedDate }).load(file)
    return { status: 0, stdout, stderr }
  }
  return { state, events, run, marker: join(root, 'wt-main-guard', 'release-push-branch-unresolved.warned'),
    mergeHead: resolve(root, '.git', 'MERGE_HEAD') }
}
function dependencies(runtime: Runtime, input: string, env: Record<string, string>, process: { stdout: { write: (text: string) => void } }) {
  const { root, state, events } = runtime
  const unavailable = () => { throw new Error('unexpected external process') }
   return { 'node:fs': files(state, input, runtime.filesystem), 'node:os': { homedir: () => root, tmpdir: () => root },
      'node:child_process': { spawnSync: (program: string, args: string[]) => gitResult(state, program, args),
        execFileSync: (program: string, args: string[]) => git(state, program, args), spawn: unavailable },
      './lib/gate-evidence.mjs': { repoRoot: () => root, readGateDeclaration: () => state.declaration,
        stagedPaths: () => state.paths, touchesDeclaredPath: (paths: string[], prefixes: string[]) => paths.some(file => prefixes.some(prefix => file.startsWith(prefix))),
        treeSignature: () => 'fixture-tree', requiredGateProblems: () => state.problems },
      './lib/guard-journal-read.mjs': { readGuardJournal: () => ({ ok: true, rows: [{ guard: 'wt-gate-evidence-guard-hook.mjs', total: state.firings }] }) },
      './lib/plugin-options.mjs': { resolveWorkflowToolboxOption: () => ({ value: env.WT_RELEASE_BRANCH ?? '' }) },
      './lib/guard-journal.mjs': {
        recordGuardEvent: (event: Record<string, unknown>) => { events.push(event); state.firings++ },
        emitGuardNotice: ({ stdoutJson }: { stdoutJson: unknown }) => {
          if (env.WT_GUARD_MODE === 'observe') return false
          process.stdout.write(JSON.stringify(stdoutJson)); return true
        } },
      './plugin-data-dir.mjs': { pluginName: () => 'fixture', resolvePluginDataDir: ({ fallback }: { fallback: string }) => ({ dir: fallback }) },
    }
}
function files(state: State, input: string, fs: typeof import('node:fs')) {
    return { ...fs, readFileSync: ((file: fs.PathOrFileDescriptor, ...args: []) => file === 0 ? input : fs.readFileSync(file, ...args)) as typeof fs.readFileSync,
      existsSync: (file: fs.PathLike) => {
        if (String(file).endsWith('release-push-branch-unresolved.warned') && ++state.checks === state.failCheck) throw new Error('later target fixture')
        return fs.existsSync(file)
      }, writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
        if (state.denyMarkerWrite && String(args[0]).endsWith('.warned')) throw new Error('marker denied')
        return fs.writeFileSync(...args)
      } }
}
function git(state: State, program: string, args: string[]) {
  if (program !== 'git') throw new Error('unexpected program')
  if (args[0] === 'rev-parse') return revision(state, args)
  if (args[0] === 'symbolic-ref') return args.at(-1) === 'HEAD' ? state.branch : state.remoteDefault ?? ''
  throw new Error(`unscripted git ${JSON.stringify(args)}`)
}
function revision(state: State, args: string[]) {
  if (args[1] === '--git-dir') return '.git'
  if (args[1] === '--symbolic-full-name') return state.tracking ?? ''
  if (args[1] === 'HEAD^{commit}') return state.head
  if (args[1]?.endsWith('^{commit}')) return ''
  throw new Error(`unscripted git revision ${JSON.stringify(args)}`)
}
function gitResult(state: State, program: string, args: string[]) {
  const value = git(state, program, args[0] === '-C' ? args.slice(2) : args)
  return { status: value ? 0 : 1, stdout: value, stderr: '' }
}

class FixedDate extends Date {
  constructor(value: string | number = 1_800_000_000_000) { super(value) }
  static override now() { return 1_800_000_000_000 }
}
