// Process-boundary cases: malformed stdin, closed stdout, and unavailable imports.
// These contracts require actual Node streams and module resolution.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

const token = 'secret:' + 'assignment' + '#' + 'b1c2d3'
const wrapper = path.join(import.meta.dirname, 'redaction-token-write-warn.mjs')
const payload = { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { content: token }, cwd: '/synthetic/project' }
const run = (input, script = wrapper) => spawnSync(process.execPath, [script], {
  input, encoding: 'utf8', env: {},
})

test('malformed stdin is silent and exits zero', () => {
  const result = run('{')
  assert.equal(result.status, 0)
  assert.equal(result.stdout + result.stderr, '')
})

test('closed stdout exits zero without stderr', async () => {
  const child = spawn(process.execPath, [wrapper], { stdio: ['pipe', 'pipe', 'pipe'], env: {} })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  child.stdout.destroy()
  const closed = new Promise(resolve => child.on('close', resolve))
  child.stdin.end(JSON.stringify(payload))
  assert.equal(await closed, 0)
  assert.equal(stderr, '')
})

test('missing core import is silent and exits zero', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redaction-shipped-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.copyFileSync(wrapper, path.join(dir, 'wrapper.mjs'))
  const result = run(JSON.stringify(payload), path.join(dir, 'wrapper.mjs'))
  assert.equal(result.status, 0)
  assert.equal(result.stdout + result.stderr, '')
})
