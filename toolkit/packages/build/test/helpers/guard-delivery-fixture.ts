import { join } from 'node:path'
import { expect } from 'vitest'
import { hookSandbox } from './hook-sandbox.js'

const guards = ['right-sized-spawn', 'plugin-release-record', 'concurrent-test', 'grounding-pre-send', 'release-push-evidence']

export function replayGuardDelivery(mode: string, guard?: string, host = hookSandbox()) {
  const root = '/fixture/replay', { fs } = host
  function write(file: string, text: string) {
    const target = join(root, file)
    fs.mkdirSync(join(target, '..'), { recursive: true }); fs.writeFileSync(target, text)
  }
  write('plugin/.claude-plugin/plugin.json', '{}')
  write('registry.json', '[]')
  write('config/plugins/store/wt-secret-guard.json', JSON.stringify({ salt: 'fixture', detections: { entries: [] } }))
  write('synthetic.jsonl', `${JSON.stringify({ type: 'user', uuid: 'human-1', message: { role: 'user', content: 'Prepare a claim.' } })}\n`)
  return (guard === undefined ? guards : guards.filter((name) => name === guard)).flatMap((guard) => [undefined, 'delegate'].map((agent_id) => {
    const journal = join(root, `${guard}-${agent_id || 'main'}`)
    const env = { HOME: root, WT_CHAT_TOOL_PREFIX: 'mcp__plugin_atrium_atrium__', CLAUDE_CONFIG_DIR: join(root, 'config'), CLAUDE_PLUGIN_DATA: join(root, 'plugin-data'),
      XDG_STATE_HOME: join(root, 'state'), WT_GUARD_JOURNAL_DIR: journal, WT_GUARD_MODE: mode,
      WT_GUARD_JOURNAL_NOW: '2026-10-27T12:00:00.000Z', WT_GUARD_JOURNAL_TEST_ORIGIN: '1',
      WT_GROUNDING_DEFAULT_REGISTRY: join(root, 'registry.json'), WT_GROUNDING_STATE_DIR: join(root, 'grounding'),
      CLAUDE_PLUGIN_OPTION_GROUNDING_PRE_SEND: 'refuse', PATH: '', WT_SDK_ROLE_GUARD_FAILURE: 'closed' }
    const hook = guard === 'grounding-pre-send' ? 'wt-grounding-pre-send-hook.mjs' : `wt-${guard}-guard-hook.mjs`
    const result = host.run(hook, payload(guard, root, agent_id), env, [], { 'node:child_process': gitAdapter(root) })
    const file = join(journal, '2026-W44.ndjson')
    return { guard, actor: agent_id || 'main', status: result.status, stdout: result.stdout, stderr: result.stderr,
      journal: fs.existsSync(file) ? String(fs.readFileSync(file, 'utf8')) : '' }
  }))
}

function payload(guard: string, root: string, agent_id?: string) {
  const commands: Record<string, string> = { 'plugin-release-record': 'git commit -m "release: 0.2.0"',
    'concurrent-test': 'pnpm test', 'release-push-evidence': 'git push public --delete main' }
  const tool_name = guard === 'right-sized-spawn' ? 'Agent' : guard === 'grounding-pre-send' ? 'mcp__plugin_atrium_atrium__speak' : 'Bash'
  const tool_input = guard === 'right-sized-spawn' ? { subagent_type: 'general-purpose', prompt: 'Implement this.' }
    : guard === 'grounding-pre-send' ? { message: 'claim' } : { command: commands[guard] }
  return { hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: root, session_id: 'synthetic-session',
    transcript_path: join(root, 'synthetic.jsonl'), agent_transcript_path: join(root, 'synthetic.jsonl'), ...(agent_id ? { agent_id } : {}) }
}

function gitAdapter(root: string) {
  function answer(command: string, args: string[], options: Record<string, unknown>) {
    expect(command).toBe('git')
    expect(options.encoding).toBe('utf8')
    if (args[0] === '-C') { expect(args[1]).toBe(root); args = args.slice(2) }
    else expect(options.cwd).toBe(root)
    if (JSON.stringify(args) === '["rev-parse","--show-toplevel"]') return `${root}\n`
    if (JSON.stringify(args) === '["diff","--cached","-U0","--","plugin/CHANGELOG.md"]') return ''
    if (JSON.stringify(args) === '["symbolic-ref","--quiet","--short","refs/remotes/public/HEAD"]') return 'public/main\n'
    throw new Error(`unscripted git ${JSON.stringify(args)}`)
  }
  return { execFileSync: answer, spawnSync: (command: string, args: string[], options: Record<string, unknown>) =>
    ({ status: 0, stdout: answer(command, args, options), stderr: '' }) }
}
