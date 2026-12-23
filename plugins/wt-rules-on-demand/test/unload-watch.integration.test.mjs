// Real command stdin/stdout and the default environment/clock are the purpose of this entry-wiring twin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sessionKey } from '../session-key.mjs';

// The shipped manifest, rather than a synthetic fixture, is the subject of this assertion.
test('hook registrations preserve startup and register all three watcher events exactly', async () => {
  const { modules, hooks } = JSON.parse(await readFile(new URL('../hooks/hooks.json', import.meta.url), 'utf8'));
  const expected = { type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/unload-watch.mjs"', timeout: 10 };
  assert.deepEqual(modules, ['./hooks.js']);
  assert.deepEqual(hooks.SessionStart[0], { matcher: 'startup|resume|clear|compact', hooks: [
    { type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/session-start.mjs"', timeout: 10 },
  ] });
  assert.deepEqual(hooks.SessionStart[1], { hooks: [expected] });
  assert.deepEqual(hooks.UserPromptSubmit, [{ hooks: [expected] }]);
  assert.deepEqual(hooks.PreToolUse, [{ matcher: 'Agent|Task|SendMessage', hooks: [expected] }]);
});

test('real hook announces on stdout with default clock and silences malformed stdin', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-unload-entry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const transcript = join(root, 'transcript.jsonl'), config = join(root, 'config');
  await writeFile(transcript, JSON.stringify({ type: 'system', subtype: 'informational',
    timestamp: '2026-01-02T03:04:05.123Z',
    content: 'wt-rules-on-demand: wt-rules-on-demand was unloaded: it crashed the hooks worker' }) + '\n');
  const script = fileURLToPath(new URL('../hooks/unload-watch.mjs', import.meta.url));
  const hook = (input) => spawnSync(process.execPath, [script], { input, encoding: 'utf8', env: { CLAUDE_CONFIG_DIR: config } });
  const result = hook(JSON.stringify({ session_id: 'fixture-session', transcript_path: transcript, hook_event_name: 'UserPromptSubmit' }));
  assert.deepEqual([result.status, result.stderr], [0, '']);
  assert.equal(JSON.parse(result.stdout).hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  const state = JSON.parse(await readFile(join(config, 'plugins/data/wt-rules-on-demand/unload-watch', `${sessionKey('fixture-session')}.json`), 'utf8'));
  assert.ok(Number.isFinite(Date.parse(state.warnedAt)) && state.warnedAt > '2026-01-02T03:04:05.123Z');
  const garbage = hook('garbage');
  assert.deepEqual([garbage.status, garbage.stdout, garbage.stderr], [0, '', '']);
});

test('importing the unload library preserves the importer exit code', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-unload-import-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const url = new URL('../scripts/unload-watch-hook.mjs', import.meta.url).href;
  const code = `process.exitCode=7; await import(${JSON.stringify(url)});`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: root, env: {}, encoding: 'utf8' });
  assert.equal(result.status, 7, 'library import must preserve exit code 7');
  assert.equal(result.stderr, '');
});

for (const input of ['{}', 'garbage']) {
  test(`unload command resets an inherited exit code after input ${input}`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'rod-unload-exit-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const url = new URL('../hooks/unload-watch.mjs', import.meta.url).href;
    const code = `process.exitCode=7; await import(${JSON.stringify(url)});`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      cwd: root, env: { CLAUDE_CONFIG_DIR: join(root, 'config') }, input, encoding: 'utf8',
    });
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
  });
}

test('unload command resets an inherited exit code after successful detection', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rod-unload-success-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const transcript = join(root, 'transcript.jsonl');
  await writeFile(transcript, '');
  const url = new URL('../hooks/unload-watch.mjs', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    `process.exitCode=7; await import(${JSON.stringify(url)});`], {
    cwd: root, env: { CLAUDE_CONFIG_DIR: join(root, 'config'), WT_ROD_NOW: '2026-01-02T00:00:00.000Z' },
    input: JSON.stringify({ session_id: 'fixture', transcript_path: transcript, hook_event_name: 'UserPromptSubmit' }), encoding: 'utf8',
  });
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
});
