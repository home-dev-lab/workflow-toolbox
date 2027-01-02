// A repository on which every gated hook has something to say, and the way the host runs a registered hook command.
// `node`, `ps` and `pgrep` on its PATH are small scripts: `node` counts its starts before running the real one, the
// two others report one test runner and one lane, so no answer depends on what else runs on the machine.
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from '../../../../test-support/bounded-hook-spawn.mjs'

export const PLUGIN = fileURLToPath(new URL('../../../../../plugin', import.meta.url))
const INHERITED_OUT = /^(?:GIT_|WT_|CLAUDE|OBSERVE_|XDG_|VITEST|(?:PATH|HOME|USERPROFILE|LOCALAPPDATA|TMPDIR|TEMP|TMP|SHELL)$)/i
const STRAY_MARKUP = `</${'content'}>`

function write(file: string, text: string, mode = 0o644) {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, text, { mode })
}

function worldEnv(root: string, plugin = PLUGIN): Record<string, string> {
  const kept = Object.entries(process.env).filter(([name, value]) => value !== undefined && !INHERITED_OUT.test(name)) as [string, string][]
  const inheritedPath = Object.entries(process.env).find(([name]) => /^path$/i.test(name))?.[1] ?? ''
  const home = join(root, 'home'), state = join(root, 'state'), tmp = join(root, 'tmp')
  return {
    ...Object.fromEntries(kept), PATH: [join(root, 'bin'), inheritedPath].join(delimiter),
    HOME: home, USERPROFILE: home, LOCALAPPDATA: state, XDG_STATE_HOME: state, TMPDIR: tmp, TEMP: tmp, TMP: tmp, SHELL: '/bin/zsh',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file',
    CLAUDE_PLUGIN_ROOT: plugin, CLAUDE_CONFIG_DIR: join(home, '.claude'), CLAUDE_PLUGIN_DATA: join(state, 'plugin-data'),
    CLAUDE_PROJECT_DIR: join(root, 'project'), STARTS: join(root, 'starts'),
    WT_GUARD_JOURNAL_DIR: join(state, 'journal'), WT_VERIFIER_MARKER_DIR: join(state, 'markers'), WT_LANE_MAX_CONCURRENT: '1',
  }
}

function git(root: string, ...args: string[]) {
  const done = spawnSync('git', args, { cwd: join(root, 'project'), encoding: 'utf8', env: worldEnv(root) })
  if (done.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${done.stderr}`)
}

function programs(root: string) {
  const script = (name: string, body: string) => write(join(root, 'bin', name), `#!/bin/sh\n${body}\n`, 0o755)
  script('node', `echo start >> "$STARTS"\nexec '${process.execPath}' "$@"`)
  // Above every system's highest process number: a real one can be the test worker's own, which the guard leaves out.
  script('ps', "echo '99999999 1 vitest vitest run'")
  script('pgrep', `echo ${process.pid}`)
}

/** An adopted rule older than the shipped one: the adopt check has a drift to name. */
function staleRule(project: string) {
  const body = `${readFileSync(join(PLUGIN, 'rules/wt-delegation-ladder.md'), 'utf8')}\nAn older line.\n`
  const sha = createHash('sha256').update(body).digest('hex').slice(0, 12)
  write(join(project, '.claude/rules/wt/wt-delegation-ladder.md'),
    `<!-- installed from workflow-toolbox v0.0.1 · content sha256:${sha} by the adopt skill -->\n${body}`)
}

function projectFiles(project: string) {
  write(join(project, 'package.json'), '{"name":"fixture","scripts":{}}')
  write(join(project, 'plugin/.claude-plugin/plugin.json'), '{"name":"workflow-toolbox","version":"1.0.0"}')
  write(join(project, 'plugin/package.json'), '{"name":"plugin","version":"1.0.0"}')
  write(join(project, '.claude/plugins/store/wt-secret-guard.json'), '{"salt":"fixture","detections":{"entries":[]}}')
  write(join(project, '.wt-gates.json'), JSON.stringify({ gates: [{ name: 'test', command: 'pnpm test', cwd: 'toolkit' }], paths: ['plugin/', 'toolkit/'] }))
  staleRule(project)
}

const AS_NOBODY = ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false']

/** One hook only judges a commit made in the last two minutes: gives the last commit the present time, and nothing else. */
export const freshenCommit = (root: string) => git(root, ...AS_NOBODY, 'commit', '--quiet', '--amend', '--only', '--no-edit')

/** One unsigned commit ahead of the published branch, whose message carries stray markup, and a staged version bump. */
function history(root: string) {
  const commit = (message: string) => git(root, ...AS_NOBODY, 'commit', '--quiet', '-m', message)
  const project = join(root, 'project')
  git(root, 'init', '--quiet', '--initial-branch=main')
  git(root, 'remote', 'add', 'public', 'https://example.com/fixture.git')
  git(root, 'add', '.')
  commit('base')
  git(root, 'update-ref', 'refs/remotes/public/main', 'HEAD')
  git(root, 'symbolic-ref', 'refs/remotes/public/HEAD', 'refs/remotes/public/main')
  write(join(project, 'plugin/thing.mjs'), '// one\n')
  git(root, 'add', '.')
  commit(`work\n\n${STRAY_MARKUP}\n`)
  git(root, 'config', 'commit.gpgsign', 'true')
  write(join(project, 'plugin/package.json'), '{"name":"plugin","version":"2.0.0"}')
  git(root, 'add', '.')
}

export function buildWorld(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'word-gate-')))
  programs(root)
  projectFiles(join(root, 'project'))
  mkdirSync(join(root, 'home/.claude'), { recursive: true })
  history(root)
  return root
}

const filesUnder = (dir: string): string[] => existsSync(dir)
  ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((one) => one.isFile()).map((one) => join(one.parentPath, one.name)).sort()
  : []
const linesOf = (file: string) => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []

function journalRows(root: string) {
  return filesUnder(join(root, 'state/journal')).flatMap(linesOf).map((line) => {
    const row = JSON.parse(line)
    return `${row.guard} ${row.decision} ${row.class ?? ''}`.trim()
  })
}

/** What a run answered, how many node programs it started, and what it left on disk. */
export interface Answer { status: number | null; stdout: string; stderr: string; starts: number; journal: string[]; markers: number }

export interface RunOptions {
  env?: Record<string, string>
  plugin?: string
  /** Files present under the state directory before the run, by path. */
  seed?: Record<string, string>
}

/** The journal the last run left, each of its rows repeated: the state after that many identical runs. */
export function repeatedJournal(root: string, times: number): Record<string, string> {
  return Object.fromEntries(filesUnder(join(root, 'state/journal')).map((file) => [file, readFileSync(file, 'utf8').repeat(times)]))
}

/** Runs one registered command as the host does (`sh -c`), from the same state every time. */
export function run(root: string, command: string, input: string, { env = {}, plugin = PLUGIN, seed = {} }: RunOptions = {}): Answer {
  for (const name of ['state', 'tmp', 'starts']) rmSync(join(root, name), { recursive: true, force: true })
  for (const name of ['state/markers', 'tmp']) mkdirSync(join(root, name), { recursive: true })
  for (const [file, text] of Object.entries(seed)) write(file, text)
  const child = spawnSync('sh', ['-c', command], { input, cwd: join(root, 'project'), encoding: 'utf8', env: { ...worldEnv(root, plugin), ...env } })
  // A hook may answer without reading its whole input: the pipe then closes early, which is not a failed run.
  if (child.error && (child.error as NodeJS.ErrnoException).code !== 'EPIPE') throw child.error
  return {
    status: child.status, stdout: child.stdout, stderr: child.stderr, starts: linesOf(join(root, 'starts')).length,
    journal: journalRows(root), markers: filesUnder(join(root, 'state/markers')).length,
  }
}

/** A copy of the plugin holding the gate file and one stub hook, which answers its whole input and exits 7. */
export function stubPlugin(root: string, hook: string): string {
  const plugin = join(root, 'stub plugin')
  rmSync(plugin, { recursive: true, force: true })
  write(join(plugin, 'bin', hook), 'process.stdin.pipe(process.stdout); process.stderr.write("said\\n"); process.exitCode = 7\n')
  cpSync(join(PLUGIN, 'bin/wt-word-gate.sh'), join(plugin, 'bin/wt-word-gate.sh'))
  return plugin
}
