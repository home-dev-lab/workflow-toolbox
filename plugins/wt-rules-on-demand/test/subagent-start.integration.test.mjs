// Integration: the real SubagentStart entry (stdin, its exit status, stdout and stderr, and the process working directory as the last root) is what these cases check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { cleanEnv } from './clean-env.mjs';
import { sandbox, put, ruleText, runHook, hookScript } from './preserve-support.mjs';

test('entry: a failure prints nothing on stdout, one stderr line, and exits 0', async (t) => {
  const s = await sandbox(t);
  await put(join(s.config, 'rules-on-demand', 'probe-rule.md'), ruleText('Probe instruction.\n'));
  const run = runHook('{not json', { CLAUDE_CONFIG_DIR: s.config, WT_ROD_PRESERVE_RULES: 'mover=probe-rule' });
  assert.equal(run.status, 0);
  assert.equal(run.stdout, '');
  assert.match(run.stderr, /^wt-rules-on-demand: sub-agent pre-serve failed: [^\n]+\n$/);
});

test('entry: without a session root or an agent cwd, the rules resolve from the hook working directory', async (t) => {
  const s = await sandbox(t);
  await put(join(s.config, 'rules-on-demand', 'probe-rule.md'), ruleText('User copy.\n'));
  await put(join(s.project, '.claude', 'rules-on-demand', 'probe-rule.md'), ruleText('Project copy.\n'));
  const run = spawnSync(process.execPath, [hookScript], { encoding: 'utf8', input: JSON.stringify({ agent_type: 'mover' }), cwd: s.project,
    env: cleanEnv({ CLAUDE_PLUGIN_OPTION_ENABLED: 'true', CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: s.config, WT_ROD_PRESERVE_RULES: 'mover=probe-rule' }) });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '');
  const context = JSON.parse(run.stdout).hookSpecificOutput.additionalContext;
  assert.ok(context.includes('<rule name="probe-rule.md">\nProject copy.\n\n</rule>'), context);
});
