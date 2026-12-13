// Integration: the real hook CLI must emit its denial envelope, and Bash must parse every generated rewrite.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
// @ts-expect-error runtime module
import { describeRemedy, scanRmCriticalPath } from '../../../../plugin/bin/lib/rm-critical-path-core.mjs'

it('the real hook denies a critical target with exit zero', () => {
  const root = mkdtempSync(join(tmpdir(), 'rm-hook-cli-'))
  try {
    const hook = fileURLToPath(new URL('../../../../plugin/bin/wt-rm-critical-path-guard-hook.mjs', import.meta.url))
    const result = spawnSync(process.execPath, [hook], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf /' }, cwd: root }),
      encoding: 'utf8', env: { HOME: root, WT_GUARD_JOURNAL_DIR: root },
    })
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('wt-guard-journal: secret guard store unavailable; writing unmasked\n')
    expect(JSON.parse(result.stdout).hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('Bash accepts the full rewrite family', (context) => {
  const probe = spawnSync('bash', ['--version'], { encoding: 'utf8' })
  if ((probe.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') context.skip('Bash is not installed')
  for (const target of ['$D/*.log', '"$D/"', '"$D"/*.log', '"${D}/*.log"', '${D}/*.log']) {
    const command = `rm -rf ${target}`
    const rewritten = describeRemedy(command, scanRmCriticalPath(command, { cwd: '/work/project', home: '/home/tester' })).rewritten
    expect(rewritten).not.toBeNull()
    expect(spawnSync('bash', ['-n'], { input: rewritten, encoding: 'utf8' }).status).toBe(0)
  }
})
