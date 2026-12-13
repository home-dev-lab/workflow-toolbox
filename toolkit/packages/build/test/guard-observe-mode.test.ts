import { hookSandbox } from './helpers/hook-sandbox.js'
import { fakeGit } from './helpers/fake-git.js'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const BIN_DIR = join(REPO_ROOT, 'plugin/bin')
const HERMETIC = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
let sandbox = hookSandbox()
const process = { execPath: 'node', env: {} }
const tmpdir = () => '/fixture'
const mkdirSync = (...args: Parameters<typeof sandbox.fs.mkdirSync>) => sandbox.fs.mkdirSync(...args)
const mkdtempSync = (prefix: string) => sandbox.fs.mkdtempSync(prefix)
const readdirSync = (path: string) => sandbox.fs.readdirSync(path) as string[]
const readFileSync = (path: string, encoding: string) => String(sandbox.fs.readFileSync(path, encoding))
const rmSync = (...args: Parameters<typeof sandbox.fs.rmSync>) => sandbox.fs.rmSync(...args)
const writeFileSync = (...args: Parameters<typeof sandbox.fs.writeFileSync>) => sandbox.fs.writeFileSync(...args)

function spawnSync(binary: string, args: string[], options: { input?: string; encoding: string; env: NodeJS.ProcessEnv }) {
  expect(binary).toBe('node')
  const [file, ...argv] = args
  expect(file?.startsWith(BIN_DIR)).toBe(true)
  const git = fakeGit({
    '["rev-parse","--show-toplevel"]': { status: 0, stdout: releaseRoot },
    '["diff","--cached","--name-only"]': { status: 0, stdout: 'plugin/bin/thing.mjs\n' },
    '["rev-parse","--abbrev-ref","HEAD"]': { status: 0, stdout: 'feature\n' },
  })
  const execFileSync = (command: string, argv: string[], opts: Record<string, unknown>) => git.run(command, argv, opts).stdout
  let nestedFailure: unknown = null
  const spawnSync = (command: string, childArgs: string[], opts: Record<string, unknown>) => {
    expect(command).toBe('/runtime/node')
    expect(opts).toEqual({ encoding: 'utf8', timeout: 5000 })
    const [entry, ...rest] = childArgs
    try {
      const result = sandbox.run(entry!.slice(BIN_DIR.length + 1), {}, options.env, rest)
      if (entry!.endsWith('wt-stale-date-guard.mjs')) expect(result.stderr).toBe('')
      return result
    } catch (error) { nestedFailure = error; throw error }
  }
  sandbox.fs.mkdirSync(BIN_DIR, { recursive: true })
  for (const sibling of ['wt-stale-date-guard.mjs', 'wt-check-observer-pairing.mjs']) sandbox.fs.writeFileSync(join(BIN_DIR, sibling), '')
  sandbox.fs.mkdirSync(REPO_ROOT, { recursive: true })
  sandbox.fs.writeFileSync(join(REPO_ROOT, 'package.json'), '{"scripts":{}}')
  const result = sandbox.run(file!.slice(BIN_DIR.length + 1), JSON.parse(options.input ?? '{}'), options.env, argv,
    { 'node:child_process': { execFileSync, spawnSync } })
  if (nestedFailure) throw nestedFailure
  return result
}
let releaseRoot = ''

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  sandbox = hookSandbox()
})

function mkRoot(tag: string): string {
  const root = mkdtempSync(join(tmpdir(), `wt-guard-observe-${tag}-`))
  roots.push(root)
  return root
}

function readJournal(journalDir: string): Array<Record<string, unknown>> {
  const entries: Array<Record<string, unknown>> = []
  for (const file of readdirSync(journalDir)) {
    if (!file.endsWith('.ndjson')) continue
    for (const line of readFileSync(join(journalDir, file), 'utf8').split('\n')) {
      if (line.trim()) entries.push(JSON.parse(line))
    }
  }
  return entries
}

function runHook(hookFile: string, payload: Record<string, unknown>, extraEnv: NodeJS.ProcessEnv = {}) {
  const journalDir = mkRoot(`journal-${hookFile}`)
  const configDir = extraEnv.CLAUDE_CONFIG_DIR ?? join(journalDir, 'config')
  if (!extraEnv.CLAUDE_CONFIG_DIR) {
    const secretStore = join(configDir, 'plugins', 'store', 'wt-secret-guard.json')
    mkdirSync(join(secretStore, '..'), { recursive: true })
    // Most cases assert the guard's own output. Supply the valid, empty store a clean
    // installation would receive so the journal's unrelated fallback warning is absent.
    writeFileSync(secretStore, JSON.stringify({ salt: 'fixture-salt', detections: { entries: [] } }))
  }
  const res = spawnSync(process.execPath, [join(BIN_DIR, hookFile)], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: {
      ...process.env,
      ...extraEnv,
      CLAUDE_CONFIG_DIR: configDir,
      WT_GUARD_JOURNAL_DIR: journalDir,
    },
  })
  return {
    ...res,
    journalDir,
    entries: readJournal(journalDir),
  }
}

function runWarnAndObserve(hookFile: string, payload: Record<string, unknown>, extraEnv: NodeJS.ProcessEnv = {}) {
  const observe = runHook(hookFile, payload, { ...extraEnv, WT_GUARD_MODE: 'observe' })
  const enforce = runHook(hookFile, payload, extraEnv)
  return { observe, enforce }
}

function write(root: string, rel: string, body: string) {
  const abs = join(root, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, body)
}

function pluginReleaseRecordFixture() {
  const root = mkRoot('plugin-release-record')
  releaseRoot = root
  write(root, 'plugin/.claude-plugin/plugin.json', JSON.stringify({ version: '0.1.0' }))
  write(root, 'plugin/CHANGELOG.md', '# Changelog\n')
  write(root, 'plugin/bin/thing.mjs', '// v1\n')
  write(root, 'plugin/bin/thing.mjs', '// v2\n')
  return {
    payload: {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      cwd: root,
      tool_input: { command: 'git commit -m x' },
    },
    env: HERMETIC,
  }
}

function observerPairingFixture() {
  const root = mkRoot('observer-pairing')
  const cfg = join(root, 'cfg')
  const projectRoot = join(root, 'proj')
  mkdirSync(projectRoot, { recursive: true })
  const agentsDir = join(projectRoot, '.claude', 'agents')
  mkdirSync(agentsDir, { recursive: true })
  writeFileSync(
    join(agentsDir, 'pilot-orchestrator.md'),
    '---\nname: pilot-orchestrator\ndescription: orchestrates pilot work\nobserver: pilot-orchestrator-watchdog\n---\nbody\n',
  )
  const slugDir = join(cfg, 'projects', 'slug-observer-pairing')
  const sessionId = '11111111-2222-3333-4444-555555555555'
  const subagentsDir = join(slugDir, sessionId, 'subagents')
  mkdirSync(subagentsDir, { recursive: true })
  writeFileSync(
    join(subagentsDir, 'agent-a1b2c3d4e5f6a7b8c.meta.json'),
    JSON.stringify({ agentType: 'pilot-orchestrator' }),
  )
  return {
    payload: {
      hook_event_name: 'PostToolUse',
      tool_name: 'Agent',
      tool_input: { subagent_type: 'pilot-orchestrator' },
      tool_response: { agent_id: 'a1b2c3d4e5f6a7b8c' },
      cwd: projectRoot,
      session_id: sessionId,
      transcript_path: join(slugDir, `${sessionId}.jsonl`),
    },
    env: { CLAUDE_CONFIG_DIR: cfg },
  }
}

function staleDateFixture() {
  const root = mkRoot('stale-date')
  const filePath = join(root, '.claude', 'rules', 'policy.md')
  mkdirSync(join(root, '.claude', 'rules'), { recursive: true })
  writeFileSync(filePath, 'Le prochain compte utilisable après epuisement : le 29/07 a 13:59.\n')
  return {
    payload: {
      hook_event_name: 'PostToolUse',
      tool_name: 'Write',
      cwd: root,
      tool_input: { file_path: filePath },
    },
  }
}

function liveConfigTreeFixture() {
  const root = mkRoot('live-config-tree')
  const config = join(root, '.claude')
  const rules = join(config, 'rules')
  mkdirSync(join(rules, '.git'), { recursive: true })
  return {
    payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: root,
      // Git Bash, the Windows shell, reads an unquoted backslash as an escape: spell the path with `/`.
      tool_input: { command: `git -C ${rules.split('\\').join('/')} switch another-branch` } },
    env: { CLAUDE_CONFIG_DIR: config, WT_LIVE_CONFIG_TREE_GUARD_MODE: 'warn' },
  }
}

function registerLiveConfigObserveCases() {
  it.each([undefined, 'worker'])('live-config warnings are silent in observe mode for agent %j', (agent_id) => {
    const { payload, env } = liveConfigTreeFixture()
    const { observe, enforce } = runWarnAndObserve('wt-live-config-tree-guard-hook.mjs', { ...payload, agent_id }, env)
    expect(observe.status).toBe(0)
    expect(observe.stdout).toBe('')
    expect(observe.entries).toEqual([expect.objectContaining({ decision: 'silent', mode: 'observe' })])
    expect(enforce.status).toBe(0)
    expect(enforce.stdout).toContain('LIVE CONFIG TREE')
    expect(enforce.entries).toEqual([expect.objectContaining({ decision: 'warned', mode: 'enforce' })])
  })
}

const cases: Array<{
  hook: string
  make: () => { payload: Record<string, unknown>; env?: NodeJS.ProcessEnv }
  contains?: string
}> = [
  {
    hook: 'wt-stray-tool-markup-guard-hook.mjs',
    make: () => ({ payload: { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: 'note.md', content: 'body\n</content>\n' } } }),
    contains: 'stray tool-call markup',
  },
  {
    hook: 'wt-merge-chain-guard-hook.mjs',
    make: () => ({ payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git merge branch && pnpm test' } } }),
    contains: '',
  },
  {
    hook: 'wt-pipestatus-bash-only-guard-hook.mjs',
    make: () => ({ payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'true | false; echo "${PIPESTATUS[0]}"' } } }),
    contains: 'pipestatus guard',
  },
  {
    hook: 'wt-find-newermt-format-guard-hook.mjs',
    make: () => ({ payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'find . -newermt "5 minutes ago" | wc -l' } } }),
    contains: 'find-newermt guard',
  },
  {
    hook: 'wt-git-commit-backtick-guard-hook.mjs',
    make: () => ({ payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git commit -m "the default `stretch` applied"' } } }),
    contains: 'backtick guard',
  },
  {
    hook: 'wt-var-colon-modifier-guard-hook.mjs',
    make: () => ({ payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git show "$s:src/db-base.ts"' } } }),
    contains: 'var-colon guard',
  },
  {
    hook: 'wt-missing-package-script-guard-hook.mjs',
    make: () => ({ payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: REPO_ROOT, tool_input: { command: 'pnpm definitely-missing-script' } } }),
    // The finding reaches the model as context (no permission decision); observe mode suppresses it.
    // Changed from journal-only in d6b298287, for parity with the retired private copy of this guard.
    contains: 'is not defined in the package.json',
  },
  {
    hook: 'wt-pgrep-env-dump-guard-hook.mjs',
    make: () => ({ payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'pgrep -af opencode' } } }),
    contains: 'pgrep-env-dump guard',
  },
  {
    hook: 'wt-plugin-release-record-guard-hook.mjs',
    make: pluginReleaseRecordFixture,
    contains: 'release-record guard',
  },
  {
    hook: 'wt-isolated-spawn-report-path-hook.mjs',
    make: () => ({
      payload: {
        hook_event_name: 'PreToolUse',
        tool_name: 'Agent',
        tool_input: {
          isolation: 'worktree',
          name: 'writer',
          prompt: 'Write your report to /tmp/outside-tree/report.md before you finish.',
        },
      },
    }),
    contains: 'ISOLATED SPAWN + AN OUT-OF-TREE WRITE TARGET',
  },
  {
    hook: 'wt-observer-pairing-guard-hook.mjs',
    make: observerPairingFixture,
    contains: 'LOST its declared observer',
  },
  {
    hook: 'wt-stale-date-guard-hook.mjs',
    make: staleDateFixture,
    contains: 'STALE OPERATIONAL DEADLINE',
  },
]

describe('WT_GUARD_MODE=observe', () => {
  registerLiveConfigObserveCases()
  for (const { hook, make, contains } of cases) {
    it(`${hook} journals mode=observe and emits no guard notice`, () => {
      const { payload, env } = make()
      const { observe, enforce } = runWarnAndObserve(hook, payload, env)
      expect(observe.status).toBe(0)
      expect(observe.stdout).toBe('')
      if (hook === 'wt-observer-pairing-guard-hook.mjs') expect(observe.stderr).toContain('secret guard store unavailable')
      else expect(observe.stderr).toBe('')
      expect(observe.entries).toHaveLength(1)
      expect(observe.entries[0]).toMatchObject({ guard: hook, decision: 'silent', mode: 'observe' })
      // Through the SHIPPED reader, not the raw file: a silent event that the scan cannot count is
      // journaled in name only — the recurrence hook and the scan would both read it as nothing.
      const scan = spawnSync(process.execPath, [join(BIN_DIR, 'wt-guard-journal-scan.mjs'), '--json'], {
        encoding: 'utf8',
        env: { ...process.env, WT_GUARD_JOURNAL_DIR: observe.journalDir },
      })
      expect(scan.status).toBe(0)
      const row = (JSON.parse(scan.stdout).guards as Array<Record<string, unknown>>).find((r) => r.guard === hook)
      expect(row).toMatchObject({ silent: 1, total: 1 })
      expect(enforce.status).toBe(0)
      expect(enforce.entries).toHaveLength(1)
      expect(enforce.entries[0]).toMatchObject({ guard: hook, decision: 'warned', mode: 'enforce' })
      if (contains === '') expect(enforce.stdout).toBe('')
      else expect(enforce.stdout).not.toBe('')
      if (contains) {
        expect(observe.stdout).not.toContain(contains)
        expect(observe.stderr).not.toContain(contains)
        expect(enforce.stdout).toContain(contains)
      }
    })
  }
})
