import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chatTool, authorizationToolHint } from '../../plugin/bin/lib/optional-tools.mjs'
import { detectNarrative } from '../../plugin/bin/lib/rule-narrative-detect.mjs'
import { prepareSdkRole } from '../../plugin/bin/lib/sdk-role-profile.mjs'
import { configure } from '../../plugins/wt-secret-guard/hooks/config.js'
import { OWNER_CHANNEL_ADAPTERS } from '../../plugins/wt-secret-guard/hooks/owner-channel.js'

const root = mkdtempSync(join(tmpdir(), 'wt-optional-tools-'))
const saved = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, WT_NARRATIVE_PEOPLE: process.env.WT_NARRATIVE_PEOPLE }
try {
  process.env.CLAUDE_CONFIG_DIR = root
  const env = { HOME: root, CLAUDE_CONFIG_DIR: root }
  assert.equal(chatTool('speak', env), '')
  assert.equal(chatTool('read_history', { ...env, WT_CHAT_TOOL_PREFIX: 'mcp__team_chat__' }), 'mcp__team_chat__read_history')
  assert.equal(chatTool('speak', { ...env, WT_CHAT_TOOL_PREFIX: 'bad prefix' }), '')
  assert.equal(authorizationToolHint(env), 'Use the signed authorization channel provided by the session')
  process.env.WT_NARRATIVE_PEOPLE = ''
  assert.ok(detectNarrative([{ text: '2027-01-02', lineNumber: 1 }]).some((finding) => finding.detector === 'DATE (ISO)'))
  assert.deepEqual(detectNarrative([{ text: 'Synthetic Person', lineNumber: 1 }]), [])
  process.env.WT_NARRATIVE_PEOPLE = 'Synthetic Person'
  assert.ok(detectNarrative([{ text: 'Synthetic Person', lineNumber: 1 }]).some((finding) => finding.detector === 'PEOPLE'))
  const prepared = prepareSdkRole('review', { worktree: root, env, adapterOptions: { log() {} } })
  assert.deepEqual(prepared.profile.tools, ['Read', 'Glob', 'Grep'])
  assert.deepEqual(prepared.profile.mcpServers, [])
  configure()
  assert.equal(OWNER_CHANNEL_ADAPTERS.has('mcp__team_chat__speak'), false)
  configure({ chatToolPrefix: 'mcp__team_chat__' })
  assert.equal(OWNER_CHANNEL_ADAPTERS.has('mcp__team_chat__speak'), true)
  assert.equal(OWNER_CHANNEL_ADAPTERS.has('mcp__team_chat__speak_extra'), false)
  console.log('PASS: empty, configured and invalid prefixes; dates; configured names; optional SDK service; exact chat adapter')
} finally {
  configure()
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(root, { recursive: true, force: true })
}
