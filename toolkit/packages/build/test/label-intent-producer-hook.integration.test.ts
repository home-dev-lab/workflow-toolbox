// Integration: prove the unconditional hook entry really launches its toolkit runner and forwards argv.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it('executes the real hook and runner transport with an isolated toolkit', () => {
  const root = mkdtempSync(join(tmpdir(), 'label-intent-transport-'))
  try {
    const toolkit = join(root, 'toolkit')
    const binary = join(toolkit, 'node_modules', process.platform === 'win32' ? 'tsx/dist' : '.bin', process.platform === 'win32' ? 'cli.mjs' : 'tsx')
    const script = join(toolkit, 'scripts/label-intent-lens.ts')
    const receipt = join(root, 'argv.json')
    mkdirSync(join(binary, '..'), { recursive: true })
    mkdirSync(join(script, '..'), { recursive: true })
    writeFileSync(script, '')
    writeFileSync(binary, `#!${process.execPath}
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify(process.argv.slice(2)));
console.log('TOTAL: 1 finding(s), 2 advisory/advisories, 3 card(s)');
process.exitCode = 1;
`)
    chmodSync(binary, 0o700)
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../../../../plugin/bin/wt-label-intent-producer-hook.mjs', import.meta.url))], {
      cwd: root, encoding: 'utf8', env: { HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: root },
      input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'mcp__planka__get_board', tool_input: { boardId: 'b1' }, cwd: root }),
    })
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(JSON.parse(readFileSync(receipt, 'utf8'))).toEqual([script, '--board', 'b1'])
    expect(JSON.parse(result.stdout).hookSpecificOutput).toEqual({
      hookEventName: 'PostToolUse',
      additionalContext: '⚠ [workflow-toolbox label-intent lens] board b1: 1 finding(s), 2 advisory/advisories across 3 card(s) — a label trio was written in a card\'s own prose but never applied as a real label, or is ambiguous. Report this in your response; do NOT change any label yourself — a mechanical sweep produces candidates, never verdicts. Full detail: `npx tsx toolkit/scripts/label-intent-lens.ts --board b1`.',
    })
  } finally { rmSync(root, { recursive: true, force: true }) }
})
