// Integration: a real FIFO verifies that the kernel's special-file type is refused by snapshot copying.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { admissionSnapshotRun } from './helpers/admission-snapshot-runtime.js'

it.skipIf(process.platform === 'win32').each(['second-opinion', 'opencode-envelope', 'opencode-verify'])(
  'refuses a native FIFO before launching %s', async kind => {
  // The snapshot reads the canonical repository; macOS spells its temp directory through a link (/var -> /private/var).
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'snapshot-fifo-')))
  try {
    const repo = join(root, 'repo'), config = join(root, 'profile'), module = join(root, 'policy.mjs')
    for (const directory of [repo, config, join(root, 'temp')]) mkdirSync(directory)
    for (const mode of ['copy', 'request', 'permissions']) writeFileSync(join(root, `${mode}-mode`), 'normal')
    const input = join(root, 'input.md'), tasks = join(root, 'tasks.json')
    writeFileSync(module, 'export default () => null')
    writeFileSync(input, 'Review this repository.')
    writeFileSync(tasks, '[{"id":"fifo","prompt":"Review this repository."}]')
    expect(spawnSync('mkfifo', [join(repo, 'pipe')], { env: { PATH: '/usr/bin:/bin' } }).status).toBe(0)
    const variable = `WT_${kind.replaceAll('-', '_').toUpperCase()}_ADMISSION`
    const args = kind === 'second-opinion' ? ['--repo', repo, '--request', input, '--out', join(root, 'out.log'), '--route', 'opus']
      : kind === 'opencode-verify' ? ['--dir', repo, '--id', 'fifo', '--task-file', input] : [tasks, '--dir', repo]
    const marker = join(root, 'launched.jsonl')
    const result = await admissionSnapshotRun({ root, repo, config, module, variable, kind, marker, args, platform: undefined }, {
      cwd: root, env: { HOME: join(root, 'home'), CLAUDE_CONFIG_DIR: config, [variable]: module, WT_ENVELOPE_WORKDIR: join(root, 'out') },
    })
    expect(result.status).toBe(3)
    expect(result.stdout + result.stderr).toContain('unsupported snapshot entry')
    expect(existsSync(marker)).toBe(false)
    expect(existsSync(readFileSync(join(root, 'snapshot-root'), 'utf8'))).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
