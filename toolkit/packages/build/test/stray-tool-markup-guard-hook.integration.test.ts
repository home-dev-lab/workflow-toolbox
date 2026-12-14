// integration: the real hook entry must read stdin and publish its warning envelope and journal.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'

it('delivers a Write warning and durable receipt through the real stdin entry', () => {
  const root = mkdtempSync(join(tmpdir(), 'markup-entry-'))
  try {
    const journal = join(root, 'journal')
    const result = spawnSync(process.execPath, [resolve(import.meta.dirname, '../../../../plugin/bin/wt-stray-tool-markup-guard-hook.mjs')], {
      encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { content: '</content>', file_path: 'fixture.md' } }),
      env: sealedPluginCliEnv(root, { WT_GUARD_MODE: 'enforce', WT_GUARD_JOURNAL_DIR: journal, WT_GUARD_JOURNAL_TEST_ORIGIN: '1' }),
    })
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout).hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', additionalContext: expect.stringContaining('line 1 of the file (content-close)') })
    const entries = readdirSync(journal).flatMap(name => readFileSync(join(journal, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)))
    expect(entries).toEqual([expect.objectContaining({ decision: 'warned', class: 'stray-tool-markup', evidence: expect.objectContaining({ lines: '1' }) })])
  } finally { rmSync(root, { recursive: true, force: true }) }
})
