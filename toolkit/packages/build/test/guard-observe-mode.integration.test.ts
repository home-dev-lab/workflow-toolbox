// integration: proves the real hook entry and journal-reader CLI retain observe-mode silence.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'

it('the real observe hook journals a silent event the shipped scan can count', () => {
  const root = mkdtempSync(join(tmpdir(), 'observe-entry-'))
  const config = join(root, 'config'), journal = join(root, 'journal')
  const store = join(config, 'plugins/store'); mkdirSync(store, { recursive: true })
  writeFileSync(join(store, 'wt-secret-guard.json'), '{"salt":"fixture","detections":{"entries":[]}}')
  const env = { HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: config, WT_GUARD_JOURNAL_DIR: journal,
    WT_GUARD_MODE: 'observe', WT_GUARD_JOURNAL_NOW: '2026-12-12T12:00:00Z' }
  const bin = resolve(import.meta.dirname, '../../../../plugin/bin')
  try {
    const result = spawnSync(process.execPath, [join(bin, 'wt-stray-tool-markup-guard-hook.mjs')], { encoding: 'utf8', env,
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: 'note.md', content: 'body\n</content>\n' } }) })
    expect(result).toMatchObject({ status: 0, stdout: '', stderr: '' })
    const scan = spawnSync(process.execPath, [join(bin, 'wt-guard-journal-scan.mjs'), '--all', '--json'], { encoding: 'utf8', env })
    expect(scan.status).toBe(0)
    expect(JSON.parse(scan.stdout).guards).toEqual([expect.objectContaining({ guard: 'wt-stray-tool-markup-guard-hook.mjs', silent: 1, total: 1 })])
  } finally { rmSync(root, { recursive: true, force: true }) }
})
