// Integration: Node's real CLI and a closed POSIX output pipe exercise stream error delivery.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const hook = fileURLToPath(new URL('../../../../plugin/bin/wt-session-env-dedup-hook.mjs', import.meta.url))
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'session-cli-')), directory = join(root, 'session-env', 's1')
  mkdirSync(directory, { recursive: true })
  const file = join(directory, 'sessionstart-hook-1.sh')
  return { root, file, env: { PATH: process.env.PATH, HOME: root, CLAUDE_ENV_FILE: file, CLAUDE_CONFIG_DIR: root } }
}

it.skipIf(process.platform === 'win32')('exits 0 when stdout is a pipe whose reader is already gone', (context) => {
  const f = fixture()
  try {
    const probe = spawnSync('bash', ['--version'])
    if ((probe.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') context.skip('Bash is not installed')
    writeFileSync(f.file, 'echo "padding"\n'.repeat(5000))
    const input = join(f.root, 'stdin.json')
    writeFileSync(input, '{"session_id":"s1"}')
    const result = spawnSync('bash', ['-c', `{ "${process.execPath}" "${hook}" < "${input}" 2>/dev/null; echo "HOOK_EXIT=$?" >&2; } | { exec <&-; sleep 1; }`], { env: f.env, encoding: 'utf8' })
    expect(result.stderr).toContain('HOOK_EXIT=0')
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})
