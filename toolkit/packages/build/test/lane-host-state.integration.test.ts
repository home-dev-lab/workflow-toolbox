// Real FIFO nonblocking reads and the launcher's FIFO refusal are the operating-system behavior being verified.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'
// @ts-expect-error ESM runtime module
import { readLifecycleRegular, readWorktreeRegular } from '../../../../plugin/bin/lib/host/lane-host-dir.mjs'
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'lane-fifo-')); roots.push(dir)
  const worktree = join(dir, 'worktree'); mkdirSync(join(worktree, '.lane'), { recursive: true })
  writeFileSync(join(worktree, 'brief.md'), '# brief\n')
  return { dir, worktree }
}
it.each([false, true])('the real event loop settles a never-spawning worker with live handle=%s', liveHandle => {
  const { dir } = fixture(), script = join(dir, 'drain.mjs'), log = join(dir, 'run.log'), record = join(dir, 'record.json')
  const launcher = new URL('../../../../plugin/bin/wt-lane.mjs', import.meta.url).href
  const helper = new URL('../../../../plugin/bin/lib/host/lane-host-dir.mjs', import.meta.url).href
  writeFileSync(script, `
    import { EventEmitter } from 'node:events';
    import { readFileSync, writeFileSync } from 'node:fs';
    import { spawnAndReportOpencode } from ${JSON.stringify(launcher)};
    import { appendLaunchFailure } from ${JSON.stringify(helper)};
    const log = ${JSON.stringify(log)}, record = ${JSON.stringify(record)};
    writeFileSync(log, ''); writeFileSync(record, JSON.stringify({ state: 'launching' }));
    process.once('beforeExit', () => {
      if (JSON.parse(readFileSync(record)).state !== 'launching') return;
      writeFileSync(record, JSON.stringify({ state: 'launch-failed', reason: 'worker drained' }));
      appendLaunchFailure(log, 'worker drained');
    });
    const handle = ${liveHandle} ? setInterval(() => {}, 1000) : null;
    const child = new EventEmitter();
    child.kill = signal => { clearInterval(handle); writeFileSync(${JSON.stringify(join(dir, 'killed'))}, signal); };
    const spawned = await spawnAndReportOpencode({
      spawnOpencode: () => child, onChild: () => {}, onSpawn: () => {}, cleanup: () => {}, log, timeoutMs: 50,
      writeFailure: reason => { writeFileSync(record, JSON.stringify({ state: 'launch-failed', reason })); }
    });
    process.exitCode = spawned ? 0 : 1; process.stdout.write('settled\\n');
  `)
  const result = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 20000 })
  expect(result.error).toBeUndefined(); expect(result.status, result.stderr).toBe(1); expect(result.stdout).toBe('settled\n')
  expect(JSON.parse(readFileSync(record, 'utf8')).reason).toBe('opencode spawn failed: opencode reported neither spawn nor error within 0.05 s')
  expect(readFileSync(join(dir, 'killed'), 'utf8')).toBe('SIGKILL')
  expect(readFileSync(log, 'utf8')).toBe('wt-lane: launch-failed: opencode spawn failed: opencode reported neither spawn nor error within 0.05 s\nEXIT=1\n')
})
it.skipIf(process.platform !== 'linux')('does not block on FIFO lifecycle plan or tdd brief', () => {
  const { worktree } = fixture()
  for (const name of ['plan.md', 'tdd-brief.md']) {
    const file = join(worktree, '.lane', name)
    expect(spawnSync('mkfifo', [file]).status).toBe(0)
    expect(readLifecycleRegular(file)).toBeNull()
  }
})
it.skipIf(process.platform !== 'linux')('does not block on a FIFO in a lane worktree', () => {
  const { dir, worktree } = fixture(), fifo = join(worktree, 'brief.md')
  rmSync(fifo); expect(spawnSync('mkfifo', [fifo]).status).toBe(0)
  expect(readWorktreeRegular(fifo)).toBeNull()
  const launcher = fileURLToPath(new URL('./fixtures/launcher-counter/wt-lane.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [launcher, '--dir', worktree, '--model', 'openai/gpt-5.6-luna', '--brief', fifo, '--allow-no-git'], {
    // This real CLI tests FIFO refusal; the shared child bound is only a stuck-process watchdog.
    encoding: 'utf8', env: sealedPluginCliEnv(dir, { WT_LANE_FIXTURE_HOME: join(dir, 'home'), WT_LANE_MIN_AVAILABLE_MIB: '0' }),
  })
  expect((result.error as NodeJS.ErrnoException | undefined)?.code).not.toBe('ETIMEDOUT')
  expect(result.status, result.stderr).toBe(2)
  expect(result.stderr).toContain('brief must be a protected regular file')
})
