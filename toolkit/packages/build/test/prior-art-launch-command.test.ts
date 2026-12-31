// @ts-expect-error shared JavaScript module loader has no declaration
import { importPlugin, runPlugin } from '../../../test-support/in-process-plugin.mjs'
import { files } from '../../../test-support/virtual-file-operations.mjs'
import { expect, it } from 'vitest'

const core = new URL('../../../../plugin/bin/lib/prior-art-launch-guard-core.mjs', import.meta.url)
const hook = new URL('../../../../plugin/bin/wt-prior-art-launch-guard-hook.mjs', import.meta.url)

it.each([
  'wt-observe launch foo.js',
  'cd x && wt-observe launch foo.js',
  'MODE=test wt-observe launch foo.js',
  'nice -n 19 env MODE=test timeout 30 setsid nohup node /tools/wt-observe.mjs launch foo.js',
  "bash -c 'wt-observe launch foo.js'",
  'node -- /tools/wt-observe.mjs launch foo.js',
  'curl -X POST http://localhost:1/api/pipeline',
  'env MODE=test curl --url=https://example.invalid/api/scripted-run',
])('recognizes an executed launch: %s', (command) => {
  expect(importPlugin(core).matchLaunchCommand(command)).toBe(true)
})

it.each([
  "grep -rn 'wt-observe launch' docs",
  'echo wt-observe launch foo.js',
  'git commit -m "wt-observe launch foo.js"',
  "git commit -F - <<'EOF'\nwt-observe launch foo.js\ncurl /api/pipeline\nEOF",
  'cat <<EOF\nwt-observe launch foo.js\nEOF',
  '# wt-observe launch foo.js',
  'echo ok # wt-observe launch foo.js',
  'echo curl https://example.invalid/api/pipeline',
  'curl https://example.invalid/other; echo /api/pipeline',
  'curl -d "text mentions /api/pipeline" https://example.invalid/other',
  'curl https://example.invalid/api/pipeline-other',
  'node other.mjs wt-observe launch foo.js',
  'node -e "wt-observe launch foo.js"',
  'wt-observe stop launch',
])('ignores a mention: %s', (command) => {
  expect(importPlugin(core).matchLaunchCommand(command)).toBe(false)
})

it.each([
  ['wt-observe launch private-workflow.js', { program: 'wt-observe', surface: 'wt-observe-launch' }],
  ['node /private/wt-observe.mjs launch private-workflow.js', { program: 'node', surface: 'wt-observe-launch' }],
  ['curl https://example.invalid/api/pipeline?token=private-value', { program: 'curl', surface: 'api/pipeline' }],
  ['curl https://example.invalid/api/scripted-run', { program: 'curl', surface: 'api/scripted-run' }],
])('journals only the matched program and surface: %s', (command, evidence) => {
  const journal = '/virtual/prior-art-launch-journal'
  files.rmSync(journal, { recursive: true, force: true })
  const result = runPlugin(hook, {
    env: { WT_GUARD_JOURNAL_DIR: journal },
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash',
      tool_input: { command }, cwd: '/virtual/project' }),
  })
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('hookSpecificOutput')
  const line = files.readFileSync(`${journal}/${files.readdirSync(journal)[0]}`, 'utf8').trim()
  expect(JSON.parse(line).evidence).toEqual(evidence)
  expect(line).not.toContain('private')
  expect(line).not.toContain(command)
})

it('does not warn or journal a here-document mention', () => {
  const journal = '/virtual/prior-art-mention-journal'
  files.rmSync(journal, { recursive: true, force: true })
  const result = runPlugin(hook, {
    env: { WT_GUARD_JOURNAL_DIR: journal },
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash',
      tool_input: { command: "git commit -F - <<'EOF'\nwt-observe launch foo.js\nEOF" } }),
  })
  expect(result.status).toBe(0)
  expect(result.stdout).toBe('')
  expect(files.existsSync(journal)).toBe(false)
})
