// Integration: prove the real argv entry writes its degraded diagnostic without invoking a model.
import { expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from '../../test-support/bounded-hook-spawn.mjs'

it('runs the public once entry and reports an unreadable private transcript with exit zero', () => {
  const root = mkdtempSync(join(tmpdir(), 'observer-entry-'))
  const entry = fileURLToPath(new URL('../../../plugin/bin/wt-observer.mjs', import.meta.url))
  try {
    const result = spawnSync(process.execPath, [entry, '--project', root, '--once'], {
      encoding: 'utf8', env: { HOME: root, CLAUDE_CONFIG_DIR: join(root, 'config'),
        XDG_STATE_HOME: join(root, 'state'), CLAUDE_CODE_SESSION_ID: 'synthetic-session',
        WT_OBSERVER_STATE_DIR: join(root, 'observer'), WT_WAKE_SPOOL: join(root, 'spool') },
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('WT_OBSERVER DEGRADED: transcript unreadable at ')
    expect(result.stderr).toContain('synthetic-session.jsonl')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
