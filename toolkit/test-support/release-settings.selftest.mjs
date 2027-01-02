import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chatTools, authorizationToolHint } from '../../plugin/bin/lib/optional-tools.mjs'
import { configure, chatPrefixes } from '../../plugins/wt-secret-guard/hooks/config.js'
import { OWNER_CHANNEL_ADAPTERS } from '../../plugins/wt-secret-guard/hooks/owner-channel.js'
import { scanHookInput } from '../../plugins/wt-secret-guard/bin/redaction-token-scan.mjs'
import { configuredChatPrefix } from '../../plugins/wt-secret-guard/bin/chat-options.mjs'
import { exceptionHelp } from '../../plugin/bin/lib/signature-exception.mjs'
import { prepareSdkRole } from '../../plugin/bin/lib/sdk-role-profile.mjs'
import { SNAPSHOT_PROGRAM } from '../../plugin/hooks/snapshot-program.js'
import { runInNewContext } from 'node:vm'
import { posix } from 'node:path'

const prefixes = ['mcp__atrium__', 'mcp__plugin_atrium_atrium__']
const value = prefixes.join(',')
const root = mkdtempSync(join(tmpdir(), 'wt-release-settings-'))
const env = { HOME: root, CLAUDE_CONFIG_DIR: root, WT_CHAT_TOOL_PREFIX: value }

function aliases() {
  configure({ chatToolPrefix: value })
  for (const prefix of prefixes) {
    assert.equal(OWNER_CHANNEL_ADAPTERS.has(`${prefix}speak`), true, 'both aliases retain body adapters')
    for (const action of ['speak', 'amend_held_message', 'edit_message']) {
      const result = scanHookInput({ tool_name: `${prefix}${action}`, tool_input: { text: 'secret:key#abcdef' } }, { chatToolPrefix: value })
      assert.equal(result.total, 1, 'both aliases retain token warnings')
    }
    assert.ok(chatTools('speak', env).includes(`${prefix}speak`), 'both aliases retain outbound recognition')
    assert.ok(chatTools('get_owner', env).includes(`${prefix}get_owner`), 'both aliases retain owner lookup')
  }
}

function invalid() {
  const warnings = [], original = console.warn
  console.warn = (line) => warnings.push(line)
  try {
    assert.deepEqual(chatPrefixes(`bad,${value}`), prefixes, 'valid neighbours survive invalid prefixes')
    chatPrefixes(`bad,${value}`)
    assert.equal(warnings.length, 1, 'invalid prefix gives one visible diagnostic')
    assert.match(warnings[0], /chatToolPrefix.*mcp__server__/)
    assert.deepEqual(chatPrefixes('mcp__service__speak__'), [], 'tool names are not prefixes')
  } finally { console.warn = original }
}

function activeMarketplace() {
  writeFileSync(join(root, 'settings.json'), JSON.stringify({
    enabledPlugins: { 'wt-secret-guard@active': true, 'wt-secret-guard@old': false },
    pluginConfigs: { 'wt-secret-guard@old': { options: { chatToolPrefix: '' } },
      'wt-secret-guard@active': { options: { chatToolPrefix: value } } },
  }))
  assert.equal(configuredChatPrefix(env), value, 'command hook selects the enabled marketplace')
}

function guidance() {
  const saved = process.env.CLAUDE_CONFIG_DIR, prefix = process.env.WT_CHAT_TOOL_PREFIX
  process.env.CLAUDE_CONFIG_DIR = root
  process.env.WT_CHAT_TOOL_PREFIX = value
  try {
    assert.match(authorizationToolHint(env), /mcp__atrium__request_authorization/)
    assert.match(exceptionHelp('statement', { cause: 'no-pinned-owner-key' }, root), /mcp__atrium__request_authorization/)
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = saved
    if (prefix === undefined) delete process.env.WT_CHAT_TOOL_PREFIX
    else process.env.WT_CHAT_TOOL_PREFIX = prefix
  }
}

function contextNotice() {
  const lines = []
  prepareSdkRole('review', { worktree: root, env: { HOME: root, CLAUDE_CONFIG_DIR: root }, adapterOptions: { log: (line) => lines.push(line) } })
  assert.equal(lines.filter((line) => line.includes('context_plugin_root')).length, 1, 'absent context service names its setting once')
}

function brokerFolder() {
  const start = SNAPSHOT_PROGRAM.indexOf('function brokerService(')
  const end = SNAPSHOT_PROGRAM.indexOf('function relatedToTask(', start)
  const broker = runInNewContext(`${SNAPSHOT_PROGRAM.slice(start, end)}; brokerService`, {
    path: posix, servicesLayout: { brokerPackage: 'team-chat' }, executables: { bun: 'bun' }, json: () => null,
  })
  assert.equal(broker('bun', '/opt/team-chat/broker.js'), true, 'broker folder restores recognition')
  assert.equal(broker('bun', '/opt/team-chat/bin/broker.js'), true)
  assert.equal(broker('bun', '/opt/not-team-chat/broker.js'), false)
}

try {
  aliases(); invalid(); activeMarketplace(); guidance(); contextNotice(); brokerFolder()
  for (const name of ['wt-deep-search', 'wt-rules-on-demand']) {
    const manifest = JSON.parse(readFileSync(new URL(`../../plugins/${name}/package.json`, import.meta.url)))
    assert.equal(manifest.scripts?.test, undefined, 'shipped package has no repository-only test command')
  }
  console.log('PASS: both historical aliases, speak/amend/edit warnings, owner lookup, invalid neighbours, marketplace, guidance, package scripts')
} finally { configure(); rmSync(root, { recursive: true, force: true }) }
