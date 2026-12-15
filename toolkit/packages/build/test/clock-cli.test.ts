import { expect, it } from 'vitest'
// @ts-expect-error isolated runtime host
import { runPlugin } from '../../../test-support/in-process-plugin.mjs'
import { files } from '../../../test-support/virtual-file-operations.mjs'
import { fileURLToPath } from 'node:url'
import { runAsyncScript, scriptContext } from '../../../test-support/async-script.js'
const entry = (name: string) => fileURLToPath(new URL(`../../../../plugin/bin/${name}`, import.meta.url))

it('the warning hook reads stdin and emits its complete warn-only event', () => {
  const result = runPlugin(entry('wt-find-newermt-format-guard-hook.mjs'), { input: JSON.stringify({
    hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'find . -newermt yesterday' },
  }) })
  expect(result.status).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse',
    additionalContext: expect.stringContaining('find -newermt "yesterday"') } })
})
it('arming timestamps the marker and status reads the same marker', () => {
  const env = { XDG_STATE_HOME: '/virtual/clock-state', CLAUDE_CODE_SESSION_ID: 'fixture-session' }, now = 1_800_000_000_000
  const options = { env, now, args: ['--project', '/fixture/project'] }
  const armed = runPlugin(entry('wt-autonomy-arm.mjs'), options)
  const marker = '/virtual/clock-state/wt-queue-gate/engine--fixture-project.json'
  expect(armed.status).toBe(0)
  expect(armed.stdout).toContain(`AUTONOMY MANDATE: armed — ${marker}`)
  expect(JSON.parse(files.readFileSync(marker, 'utf8'))).toMatchObject({ sessionId: 'fixture-session', projectDir: '/fixture/project',
    declaredAtMs: now, declaredAt: new Date(now).toISOString() })
  expect(runPlugin(entry('wt-autonomy-arm.mjs'), { ...options, args: [...options.args, '--status'] }).status).toBe(0)
})
it('the watcher emits the absent-mandate remedy after one explicit poll', async () => {
  const script = entry('wt-autonomy-watch.mjs')
  let stdout = ''
  const context = scriptContext({ XDG_STATE_HOME: '/virtual/absent-clock-state', CLAUDE_CODE_SESSION_ID: 'fixture-session' }, [script, '--once', '--project', '/fixture/absent'],
    text => { stdout += text }, () => { throw new Error('one poll must not schedule another') })
  await runAsyncScript(script, context)
  expect(stdout).toContain('mandate=absent')
  expect(stdout).toContain('wt-autonomy-arm.mjs')
})
it('the scanner refuses a non-agent acknowledgement with exit 2', () => {
  const result = runPlugin(entry('wt-delegate-wake-scan.mjs'), { args: ['--session', '/fixture/session.jsonl', '--ack', 'worker'] })
  expect(result.status).toBe(2)
  expect(result.stderr).toBe('wt-delegate-wake-scan: not a raw agent id: worker\n')
  expect(result.stdout).toBe('')
})
