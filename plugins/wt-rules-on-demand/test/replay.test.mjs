import './memory-host.mjs';
import { test, beforeEach } from 'node:test';
import files from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replayTranscript } from '../scripts/replay-transcript.mjs';

beforeEach((t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 9, 1) });
  t.mock.method(performance, 'now', () => 0);
});

test('replay finds rules using the same project/config directory contract', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-replay-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const config = join(root, 'config');
  await mkdir(join(project, '.claude/rules-on-demand'), { recursive: true });
  await mkdir(config, { recursive: true });
  await writeFile(join(project, '.claude/rules-on-demand/check.md'), `---\non-demand:\n  triggers:\n    - kind: 'tool'\n      tool: '^Agent$'\n      unconditional: 'true'\n      before-first-act: 'true'\n  compliance:\n    kind: 'none'\n    reason: 'sample'\n---\nReview first.\n`);
  const row = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'fixture-use', name: 'Agent', input: { prompt: 'work' } }] }, sessionId: 'fixture-session' };
  const result = await replayTranscript({ transcriptText: JSON.stringify(row), configDir: config, projectRoot: project });
  assert.equal(result.counts.refusals, 1);
  assert.equal(result.store.served['check.md'].count, 1);
});

test('replay of a session rooted in a worktree nested in its main checkout leaves the main checkout rules out', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-replay-wt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const wt = join(project, '.claude/worktrees/wt');
  const config = join(root, 'config');
  const rule = (body) => `---\non-demand:\n  triggers:\n    - kind: 'tool'\n      tool: '^Agent$'\n      unconditional: 'true'\n      before-first-act: 'true'\n  compliance:\n    kind: 'none'\n    reason: 'sample'\n---\n${body}\n`;
  await mkdir(join(project, '.git/worktrees/wt'), { recursive: true });
  await writeFile(join(project, '.git/worktrees/wt/commondir'), '../..\n');
  await mkdir(join(project, '.claude/rules-on-demand'), { recursive: true });
  await writeFile(join(project, '.claude/rules-on-demand/main.md'), rule('Main checkout.'));
  await mkdir(join(wt, '.claude/rules-on-demand'), { recursive: true });
  await writeFile(join(wt, '.git'), `gitdir: ${join(project, '.git/worktrees/wt')}\n`);
  await writeFile(join(wt, '.claude/rules-on-demand/own.md'), rule('Worktree.'));
  await mkdir(config, { recursive: true });
  const row = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'fixture-use', name: 'Agent', input: { prompt: 'work' } }] }, sessionId: 'fixture-session' };
  const result = await replayTranscript({ transcriptText: JSON.stringify(row), configDir: config, projectRoot: wt });
  assert.deepEqual(Object.keys(result.store.served).sort(), ['own.md']);
});

test('replay reports a .git that is neither a file nor a directory as such, never reads it', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-rs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'p');
  const config = join(root, 'c');
  await mkdir(join(project, '.claude/rules-on-demand'), { recursive: true });
  await mkdir(config, { recursive: true });
  const special = join(project, '.git');
  // The plugin writes every path with forward slashes, on Windows too.
  const slashed = (path) => String(path).replaceAll('\\', '/');
  const isSpecial = (path) => slashed(path) === slashed(special);
  const memoryStat = files.stat;
  const entry = { isFile: () => false, isDirectory: () => false, size: 0 };
  t.mock.method(files, 'stat', (path, ...args) => isSpecial(path) ? Promise.resolve(entry) : memoryStat(path, ...args));
  const memoryRealpath = files.realpath;
  t.mock.method(files, 'realpath', (path, ...args) => isSpecial(path) ? Promise.resolve(special) : memoryRealpath(path, ...args));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const row = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'fixture-use', name: 'Agent', input: {} }] }, sessionId: 'fixture-session' };
  const result = await replayTranscript({ transcriptText: JSON.stringify(row), configDir: config, projectRoot: project });
  assert.ok(result.logs.some((line) => /nested-worktree check unknown: .*\.git is neither a file nor a directory/.test(line)), result.logs.join('\n'));
});
