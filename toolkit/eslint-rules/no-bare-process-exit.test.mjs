import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Linter } from 'eslint'
import { noBareProcessExit } from './no-bare-process-exit.mjs'

function lint(source) {
  return new Linter().verify(source, {
    plugins: { local: { rules: { exit: noBareProcessExit } } },
    rules: { 'local/exit': process.env.WT_EXIT_RULE_RED_PROOF === '1' ? 'off' : 'error' },
  }, { filename: 'plugin/bin/new-command.mjs' })
}

test('new bare exits after output are refused with an actionable message', () => {
  const messages = lint("process.stdout.write('answer'); process.exit(0)")
  assert.equal(messages.length, 1)
  assert.equal(messages[0].ruleId, 'local/exit')
  assert.match(messages[0].message, /process.exitCode/)
  assert.equal(lint("process['exit'](2)").length, 1)
})

test('natural completion and adjacent reason-bearing exceptions pass', () => {
  assert.deepEqual(lint('process.exitCode = 2'), [])
  assert.deepEqual(lint('// process-exit-allow: signal handler has no pending output\nprocess.exit(2)'), [])
  assert.equal(lint('// process-exit-allow:\nprocess.exit(2)').length, 1)
  assert.equal(lint('// process-exit-allow: old unrelated reason\n\nprocess.exit(2)').length, 1)
})
