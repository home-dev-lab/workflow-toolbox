import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transcriptVerdictsCli } from '../scripts/transcript-verdicts.mjs';

// A synthetic scan instant one hour after the transcript's fixed modification time.
const MODIFIED = Date.parse('2026-03-14T10:00:00.000Z');
const NOW = MODIFIED + 3_600_000;

async function scan(env) {
  const out = { stdout: '', stderr: '', status: 0 };
  await transcriptVerdictsCli([], { env, now: NOW, log: (line) => { out.stdout += `${line}\n`; }, error: (line) => { out.stderr += `${line}\n`; }, fail: (code) => { out.status = code; } });
  return out;
}

async function profiles(t, configName = 'config') {
  const root = await mkdtemp(join(tmpdir(), 'rod-profile-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, configName);
  const projects = join(config, 'projects');
  await mkdir(projects, { recursive: true });
  const transcript = join(projects, 'sample.jsonl');
  await writeFile(transcript, JSON.stringify({ type: 'assistant', cwd: '/fixture', timestamp: '2026-03-14T10:00:00.000Z', message: { content: [{ type: 'tool_use', id: 'fixture-use', name: 'Agent', input: {} }] } }) + '\n');
  await utimes(transcript, MODIFIED / 1000, MODIFIED / 1000);
  return { root, config };
}

test('default projects dir follows CLAUDE_CONFIG_DIR rather than another profile', async (t) => {
  const { root, config } = await profiles(t);
  const run = await scan({ CLAUDE_CONFIG_DIR: config, HOME: join(root, 'other-home') });
  assert.equal(run.stdout, 'files read: 1; files failed: 0; lines read: 1; skipped outside window: 0; errors: \n');
  assert.equal(run.stderr, '');
  assert.equal(run.status, 0);
});

test('without CLAUDE_CONFIG_DIR the default projects dir is HOME/.claude/projects', async (t) => {
  const { root } = await profiles(t, '.claude');
  const run = await scan({ HOME: root });
  assert.equal(run.stdout, 'files read: 1; files failed: 0; lines read: 1; skipped outside window: 0; errors: \n');
  assert.equal(run.status, 0);
  const empty = await scan({ CLAUDE_CONFIG_DIR: join(root, 'absent'), HOME: root });
  assert.equal(empty.stdout, 'files read: 0; files failed: 0; lines read: 0; skipped outside window: 0; errors: \n');
  assert.equal(empty.status, 1);
});

test('the injected scan instant decides the seven-day window', async (t) => {
  const { config } = await profiles(t);
  const out = { stdout: '' };
  const late = MODIFIED + 7 * 86_400_000 + 1;
  await transcriptVerdictsCli([], { env: { CLAUDE_CONFIG_DIR: config }, now: late, log: (line) => { out.stdout += `${line}\n`; }, error: () => {}, fail: () => {} });
  assert.equal(out.stdout, 'files read: 0; files failed: 0; lines read: 0; skipped outside window: 1; errors: \n');
});
