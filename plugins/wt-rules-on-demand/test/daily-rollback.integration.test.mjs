// Integration: real processes are the purpose: the argv notification command run on stdin, and the nightly pipeline's rollback-check child and git log date lookup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dailyRollback } from '../scripts/daily-rollback.mjs';

// The notification command is a real argv process reading the payload on its stdin.
test('daily rollback invokes argv notification command with JSON on stdin', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-01T10:00:00.000Z') });
  const dir = await mkdtemp(join(tmpdir(), 'rod-notify-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, 'received.json');
  const options = { configDirs: [dir], projectsDirs: [], project: dir, dataDir: join(dir, 'quality'), notifyCommand: [process.execPath, '-e', 'require("node:fs").writeFileSync(process.argv[1],require("node:fs").readFileSync(0))', output],
    checkQuality: async () => ({ complete: true, scan: { filesFailed: 0, badLines: 0, linesRead: 1 }, coverage: { missingTimestamps: 0 }, scopes: [] }),
    afterQualityCheck: async () => writeFile(join(dir, 'quality', 'rollback-journal.jsonl'), JSON.stringify({ action: 'reverted', at: '2026-10-01T10:00:01.000Z', rule: 'example.md', scope: 'user' }) + '\n') };
  const { result } = await dailyRollback(options);
  assert.deepEqual(result.notificationsFailed, []);
  assert.equal(JSON.parse(await readFile(output, 'utf8')).rule, 'example.md');
});

// The whole nightly pipeline: quality-check spawns rollback-check and reads rule dates through git log; the children
// read the real clock, so the fixture dates stay relative to it.
test('daily rollback does not count the user config rules as a project at the home root', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'rod-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = join(home, '.claude'), projects = join(config, 'projects');
  await mkdir(join(config, 'rules-on-demand'), { recursive: true });
  await mkdir(projects);
  await writeFile(join(config, 'rules-on-demand', 'sample.md'), `---
on-demand:
  triggers:
    - kind: tool
      tool: '^Agent$'
      unconditional: true
  compliance:
    kind: tool-input
    tool: '^Agent$'
    require-input-regex: 'yes'
    window: 1
    on-close: not applicable
---
Body\n`);
  const migrated = new Date(Date.now() - 2 * 86400000).toISOString();
  const at = new Date(Date.now() - 86400000).toISOString();
  await writeFile(join(config, 'rules-on-demand-ledger.jsonl'), JSON.stringify({ action: 'migrate', rule: 'sample.md', time: migrated }) + '\n');
  const workspace = join(home, 'workspace');
  const records = [
    { type: 'attachment', cwd: workspace, timestamp: at, attachment: { type: 'hook_additional_context', content: '<rule name="sample.md">Body</rule>', toolUseID: 'call-context' } },
    { type: 'assistant', cwd: workspace, timestamp: at, message: { content: [{ type: 'tool_use', id: 'call', name: 'Agent', input: { prompt: 'yes' } }] } },
    { type: 'system', subtype: 'compact_boundary', cwd: workspace, timestamp: at },
    { type: 'user', cwd: workspace, timestamp: at, message: { content: 'next turn' } },
  ];
  await writeFile(join(projects, 'session.jsonl'), records.map(JSON.stringify).join('\n') + '\n');
  const { result, code } = await dailyRollback({ configDirs: [config], projectsDirs: [projects], project: home, dataDir: join(home, 'quality') });
  assert.equal(code, 0, result.error);
  assert.deepEqual(result.reverted, []);
});
