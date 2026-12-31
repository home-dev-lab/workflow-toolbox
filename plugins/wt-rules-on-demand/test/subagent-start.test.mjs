import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { sandbox, put, ruleText, sizedBody } from './preserve-support.mjs';
import { subagentStart } from '../hooks/subagent-start-run.mjs';
import { sessionStart } from '../hooks/session-start-run.mjs';

const LIST = 'mover=probe-rule;gate=missing-rule';
const refused = (what) => () => { throw new Error(`hook consulted ${what}`); };

// The SubagentStart command in process: stdin, environment and both writers are this fixture's own. Every event here
// carries its cwd, so the process working directory is never consulted.
async function runHook(input, env = {}) {
  let stdout = '';
  let stderr = '';
  await subagentStart({ readInput: async () => JSON.parse((typeof input === 'string' ? input : JSON.stringify(input)) || '{}'),
    env: { CLAUDE_PLUGIN_OPTION_ENABLED: 'true', CLAUDE_PROJECT_DIR: '', ...env }, cwd: refused('the process working directory'),
    stdout: acceptingWrite(text => { stdout += text; }), stderr: acceptingWrite(text => { stderr += text; }) });
  return { status: 0, stdout, stderr, json: stdout ? JSON.parse(stdout) : null };
}

async function listed(t) {
  const { root, config, project } = await sandbox(t);
  await put(join(config, 'rules-on-demand', 'probe-rule.md'), ruleText('Probe instruction.\n'));
  return { root, config, project, env: { CLAUDE_CONFIG_DIR: config, WT_ROD_PRESERVE_RULES: LIST } };
}

test('hook: a listed type gets one JSON object holding the served block', async (t) => {
  const s = await listed(t);
  const run = await runHook({ agent_id: 'a1', agent_type: 'mover', cwd: s.project }, s.env);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.json.hookSpecificOutput.hookEventName, 'SubagentStart');
  assert.ok(run.json.hookSpecificOutput.additionalContext.includes('<rule name="probe-rule.md">\nProbe instruction.\n\n</rule>'));
  assert.equal(run.stderr, '');
});

test('hook: disabled engine, unlisted type, missing type or empty list print nothing', async (t) => {
  const s = await listed(t);
  const cases = [
    [{ agent_type: 'mover', cwd: s.project }, { CLAUDE_PLUGIN_OPTION_ENABLED: 'false' }],
    [{ agent_type: 'mover', cwd: s.project }, { CLAUDE_PLUGIN_OPTION_ENABLED: '' }],
    [{ agent_type: 'reviewer', cwd: s.project }, {}],
    [{ agent_type: 'Mover', cwd: s.project }, {}],
    [{ cwd: s.project }, {}],
    [{ agent_type: 'mover', cwd: s.project }, { WT_ROD_PRESERVE_RULES: '' }],
    ['', {}],
  ];
  for (const [input, env] of cases) {
    const run = await runHook(input, { ...s.env, ...env });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, '', JSON.stringify(input) + JSON.stringify(env));
    assert.equal(run.stderr, '');
  }
});

test('hook: a listed type whose rules all fail to render gets the note alone', async (t) => {
  const s = await listed(t);
  const run = await runHook({ agent_type: 'gate', cwd: s.project }, s.env);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.json.hookSpecificOutput.additionalContext, /^wt-rules-on-demand: listed rules not placed at sub-agent start: missing-rule\.md \(not found\)$/);
});

test('hook: a failure prints nothing on stdout, one stderr line, and exits 0', async (t) => {
  const s = await listed(t);
  const run = await runHook('{not json', s.env);
  assert.equal(run.status, 0);
  assert.equal(run.stdout, '');
  assert.match(run.stderr, /^wt-rules-on-demand: sub-agent pre-serve failed: [^\n]+\n$/);
});

test('hook: an unlistable config directory degrades to a not-found note, as the engine lists it', async (t) => {
  const s = await listed(t);
  const file = join(s.root, 'config-is-a-file');
  await writeFile(file, 'not a directory');
  const run = await runHook({ agent_type: 'mover', cwd: s.project }, { ...s.env, CLAUDE_CONFIG_DIR: file });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '');
  assert.match(run.json.hookSpecificOutput.additionalContext, /probe-rule\.md \(not found\)$/);
});

test('hook: a copy differing between CLAUDE_PROJECT_DIR and the agent cwd is skipped; an agreeing one is placed', async (t) => {
  const s = await listed(t);
  const sub = join(s.project, 'sub');
  const plain = join(s.project, 'plain');
  await mkdir(plain, { recursive: true });
  await put(join(s.project, '.claude', 'rules-on-demand', 'probe-rule.md'), ruleText('Project root copy.\n'));
  await put(join(sub, '.claude', 'rules-on-demand', 'probe-rule.md'), ruleText('Subdirectory copy.\n'));
  const rooted = (await runHook({ agent_type: 'mover', cwd: sub }, { ...s.env, CLAUDE_PROJECT_DIR: s.project })).json.hookSpecificOutput.additionalContext;
  assert.match(rooted, /probe-rule\.md \(differs between the session root and the agent directory\)/);
  assert.ok(!rooted.includes('Project root copy.') && !rooted.includes('Subdirectory copy.'));
  const agreeing = (await runHook({ agent_type: 'mover', cwd: plain }, { ...s.env, CLAUDE_PROJECT_DIR: s.project })).json.hookSpecificOutput.additionalContext;
  assert.ok(agreeing.includes('<rule name="probe-rule.md">\nProject root copy.\n\n</rule>'));
  const fallback = (await runHook({ agent_type: 'mover', cwd: sub }, s.env)).json.hookSpecificOutput.additionalContext;
  assert.ok(fallback.includes('Subdirectory copy.'));
});

test('hook: the largest payload is complete JSON within the budget', async (t) => {
  const s = await listed(t);
  await put(join(s.config, 'rules-on-demand', 'big.md'), ruleText(sizedBody('BIG', 8790)));
  const names = Array.from({ length: 40 }, (_, i) => `absent-${i}`).join(',');
  const run = await runHook({ agent_type: 'mover', cwd: s.project }, { ...s.env, WT_ROD_PRESERVE_RULES: `mover=big,${names}` });
  assert.equal(run.status, 0, run.stderr);
  const context = run.json.hookSpecificOutput.additionalContext;
  assert.ok(context.length >= 9000 && context.length <= 9500, `${context.length}`);
  assert.ok(context.includes('<rule name="big.md">'));
});

// The SessionStart command in process. An enabled startup with on-demand rules would start its quality job; this
// config has none, so neither spawn nor the process working directory is ever consulted.
const NOW = Date.parse('2026-01-02T00:00:00.000Z');
async function start(s, env, source = 'startup') {
  let stdout = '';
  await sessionStart({ source, cwd: s.project }, { env: { CLAUDE_CONFIG_DIR: s.config, WT_ROD_QUALITY_SPAWN: '0', CLAUDE_PLUGIN_OPTION_ENABLED: 'true', CLAUDE_CODE_ENABLE_FUNCTION_HOOKS: '1', ...env },
    write: acceptingWrite(text => { stdout += text; }), cwd: refused('the process working directory'), now: () => NOW, spawn: refused('spawn') });
  return { status: 0, stdout, stderr: '' };
}

test('session start names the pre-served types once, only with the engine enabled and a list', async (t) => {
  const s = await sandbox(t);
  await mkdir(join(s.config, 'rules'), { recursive: true });
  const line = /^wt-rules-on-demand: rules served at sub-agent start for: mover \(2 rules\), gate \(1 rule\)$/m;
  for (const source of ['startup', 'resume']) {
    const run = await start(s, { WT_ROD_PRESERVE_RULES: 'mover=a,b;gate=c' }, source);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.match(/rules served at sub-agent start/g)?.length, 1, run.stdout);
    assert.match(run.stdout, line);
  }
  for (const env of [{ CLAUDE_PLUGIN_OPTION_ENABLED: 'false', WT_ROD_PRESERVE_RULES: 'mover=a' }, { WT_ROD_PRESERVE_RULES: '' }, {}]) {
    assert.doesNotMatch((await start(s, env)).stdout, /rules served at sub-agent start/);
  }
});
import { acceptingWrite } from './report-stand-ins.mjs';
