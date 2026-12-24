import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, chmod, stat, readdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { judgeCli } from './judge-cli.mjs';
import { runScript } from './script-run.mjs';

const rollback = new URL('../scripts/rollback-check.mjs', import.meta.url);
const NOW = Date.UTC(2026, 9, 1);
beforeEach((t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  t.mock.method(performance, 'now', () => 0);
});
const rule = (kind, regex) => `---\non-demand:\n  triggers:\n    - kind: ${kind}\n      regex: '${regex}'\n  compliance:\n    kind: none\n    reason: judgment\n---\nFollow the instruction.`;
const toolRule = `---\non-demand:\n  triggers:\n    - kind: tool\n      tool: '^Agent$'\n      unconditional: true\n  compliance:\n    kind: none\n    reason: judgment\n---\nRead-only delegate.`;
const row = (type, n, other = {}) => ({ type, timestamp: new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString(), sessionId: 'session', ...other });
const use = (id, n, input = { subagent_type: 'reader' }) => row('assistant', n, { message: { content: [{ type: 'text', text: 'I will delegate.' }, { type: 'tool_use', id, name: 'Agent', input }] } });
const result = (id, n, content = 'done') => row('user', n, { message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });
const delivery = (name, id, n, body) => row('attachment', n, { attachment: { type: 'hook_additional_context', toolUseID: `${id}-context`, content: `<rule name="${name}">${body}</rule>` } });
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'judge-fixture-')));
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(root, { recursive: true, force: true }); });
  const projects = join(root, 'projects');
  const session = join(projects, 'session.jsonl');
  const subagents = join(projects, 'session', 'subagents');
  const rules = join(root, 'rules');
  const agents = join(root, '.claude', 'agents');
  await Promise.all([mkdir(subagents, { recursive: true }), mkdir(rules), mkdir(agents, { recursive: true })]);
  await writeFile(join(rules, 'executor-delegation-briefs-read-only.md'), toolRule);
  await writeFile(join(rules, 'checkpoint-and-compaction-policy-at-act.md'), rule('prompt', 'checkpoint'));
  await writeFile(join(agents, 'reader.md'), '---\nname: reader\ntools: Read, Glob\n---\n');
  const records = [row('user', 0, { cwd: root, message: { content: 'checkpoint now' } }),
    delivery('executor-delegation-briefs-read-only.md', 'a', 1, 'Served read-only text.'), use('a', 1), result('a', 2, 'x'.repeat(10000)),
    row('system', 3, { subtype: 'compact_boundary' }), row('assistant', 4, { message: { content: [{ type: 'text', text: 'Unrelated answer.' }] } }),
    use('b', 5), result('b', 6), delivery('executor-delegation-briefs-read-only.md', 'c', 7, 'New served text.'), use('c', 7), result('c', 8),
    delivery('checkpoint-and-compaction-policy-at-act.md', '', 9, 'Checkpoint text.'), row('user', 10, { message: { content: 'checkpoint please' } }),
    row('assistant', 11, { message: { content: [{ type: 'text', text: 'Checkpoint saved.' }] } })];
  await writeFile(session, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  await writeFile(join(subagents, 'agent-reader.jsonl'), [delivery('executor-delegation-briefs-read-only.md', 's', 1, 'Subagent text.'), use('s', 2), result('s', 3)].map((r) => JSON.stringify(r)).join('\n') + '\n');
  // An empty config dir of the case's own stands for the caller's, so no real HOME or CLAUDE_CONFIG_DIR is read.
  return { root, projects, session, rules, config: join(root, 'caller-config') };
}
const lines = async (path) => {
  if ((await stat(path)).isDirectory()) {
    const runs = (await readdir(path)).sort();
    path = join(path, runs.at(-1), (await readdir(join(path, runs.at(-1))))[0]);
  }
  return (await readFile(path, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
};

async function judgeInternals(name) {
  const scripts = new URL('../scripts/', import.meta.url);
  const path = new URL(name, scripts);
  let source = (await readFile(path, 'utf8')).replace(/from '(\.[^']+)'/g,
    (whole, relative) => `from '${new URL(relative, scripts).href}'`);
  source = source.replaceAll('import.meta.url', () => JSON.stringify(new URL(name, scripts).href));
  if (name === 'judge-extract.mjs') source += '\nexport { excerpt, agentFacts, uncertainty };';
  return import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
}

test('excerpt branch matrix preserves reference values and input read order', async () => {
  const current = await judgeInternals('judge-extract.mjs'), base = await judgeInternals('judge-extract.mjs');
  const records = [row('user', 0, { message: { content: 'prompt' } }),
    row('assistant', 1, { message: { content: 'prior answer' } }), use('a', 2),
    { ...result('a', 3), results: [{ tool_use_id: 'a', content: 'done' }] },
    row('system', 4, { subtype: 'compact_boundary' }), use('b', 5)];
  const acts = [{ index: 2, id: 'a', use: records[2].message.content[1] }, { index: 5, answerIndices: [1, -1, 99] }];
  for (const sample of [[], acts, [{ index: 0, answerIndices: [1] }]]) {
    const observe = (fn) => {
      const events = [];
      const traced = records.map((record) => new Proxy(record, { get(target, key) { events.push(String(key)); return target[key]; } }));
      return { value: fn(traced, { line: 3 }, records.length, sample, 0), events };
    };
    assert.deepEqual(observe(current.excerpt), observe(base.excerpt), 'excerpt differential');
  }
  const value = current.excerpt(records, { line: 3 }, records.length, acts, 0);
  assert.match(value.excerpt, /prompt[\s\S]*prior answer[\s\S]*tool call Agent a[\s\S]*tool result a[\s\S]*compaction boundary/);
  assert.equal(value.droppedActs, 0);
});

test('uncertainty preserves priority, fallbacks and property read order', async () => {
  const current = await judgeInternals('judge-extract.mjs'), base = await judgeInternals('judge-extract.mjs');
  const defaults = { delivery: { toolUseId: 'a' }, errors: [], context: { excerpt: 'act' }, history: {} };
  const cases = [[{}, 'committed history does not establish active trigger'],
    [{ history: { reason: 'history reason' } }, 'history reason'],
    [{ delivery: { source: 'attachment' } }, 'id-less attachment owner ambiguous'],
    [{ drift: true }, 'historical rule body differs from served text'],
    [{ context: { excerpt: ' ' } }, 'excerpt empty or truncated to empty'],
    [{ errors: ['first', 'second'] }, 'first'],
    [{ delivery: { missingRule: true } }, 'current rule definition not found'],
    [{ malformed: true }, 'malformed transcript record inside scope'],
    [{ missingResult: true, malformed: true }, 'result beyond call scope'],
    [{ ambiguous: true, missingResult: true }, 'ambiguous overlapping serves of same rule']];
  for (const [overrides, expected] of cases) {
    const observe = (fn) => {
      const events = [], value = fn(new Proxy({ ...defaults, ...overrides }, {
        get(target, key) { events.push(key); return target[key]; },
      }));
      return { value, events };
    };
    assert.equal(observe(current.uncertainty).value, expected);
    assert.deepEqual(observe(current.uncertainty), observe(base.uncertainty), 'uncertainty differential');
  }
});

test('agent facts cover tool declaration forms, lookup fallbacks and reference results', async (t) => {
  const f = await fixture(t), current = await judgeInternals('judge-extract.mjs'), base = await judgeInternals('judge-extract.mjs');
  const path = join(f.root, '.claude', 'agents', 'reader.md');
  const declarations = [['tools: Read, Glob', ['Read', 'Glob']], ['tools: [Read, Glob]', ['Read', 'Glob']],
    ['tools:\n\n  - Read\nmodel: small', ['Read']], ['tools:\nmodel: small', 'unknown'],
    ['tools: []', 'unknown'], ['tools: [Read, "Glob"]', 'unknown'], ['tools: {bad}', 'unknown'],
    ['name: reader', 'unknown']];
  for (const [declaration, tools] of declarations) {
    await writeFile(path, `---\r\n${declaration.replaceAll('\n', '\r\n')}\r\n---\r\n`);
    const acts = [{ use: { input: { subagent_type: 'reader' } } }, { use: { input: { agent_type: 'reader' } } },
      { use: { input: { type: 'reader' } } }, { use: { input: { type: '../escape' } } }, { use: {} }, {}];
    const options = { configDir: f.config };
    const value = await current.agentFacts(acts, f.root, options);
    assert.equal(value[0].source, path);
    assert.deepEqual(value[0].tools, tools);
    assert.equal(value[4].type, 'unknown');
    assert.deepEqual(value[3].pathsTried, []);
    assert.deepEqual(value, await base.agentFacts(acts, f.root, options), 'agent facts differential');
  }
  await writeFile(path, 'tools: Read');
  assert.equal((await current.agentFacts([{ use: { input: { type: 'reader' } } }], f.root, { configDir: f.config }))[0].tools, 'unknown');
});

test('score validation branches and reference error messages are unchanged', async (t) => {
  const f = await fixture(t), current = await judgeInternals('judge-cases.mjs'), base = await judgeInternals('judge-cases.mjs');
  const judges = join(f.root, 'validation-judges.jsonl'), labels = join(f.root, 'validation-labels.jsonl');
  const valid = { caseId: 'a', rule: 'r.md', verdict: 'followed' }, label = { caseId: 'a', labeller: 'one', label: 'followed' };
  const cases = [[[{ ...valid, verdict: 'bad' }], [], 'invalid judge row'], [[{ ...valid, caseId: '' }], [], 'invalid judge row'],
    [[{ ...valid, rule: '' }], [], 'invalid judge row'], [[valid, valid], [], 'duplicate judge case a; score one model/template per file'],
    [[valid], [{ ...label, label: 'bad' }], 'invalid label row'], [[valid], [{ ...label, labeller: '' }], 'invalid label row'],
    [[valid], [{ ...label, caseId: '' }], 'invalid label row'], [[valid], [label, label], 'duplicate labeller for a']];
  for (const [rows, truths, message] of cases) {
    await writeFile(judges, rows.map(JSON.stringify).join('\n'));
    await writeFile(labels, truths.map(JSON.stringify).join('\n'));
    await assert.rejects(() => current.scoreCases(judges, [labels]), { message });
    await assert.rejects(() => base.scoreCases(judges, [labels]), { message });
  }
  await writeFile(judges, JSON.stringify(valid));
  await writeFile(labels, [label, { ...label, rule: 'other.md', labeller: 'two' }].map(JSON.stringify).join('\n'));
  assert.equal(await current.scoreCases(judges, [labels]), await base.scoreCases(judges, [labels]), 'score differential');
});

test('CLI model reporting precedence, cardinality and parse errors preserve reference behaviour', async (t) => {
  if (process.platform === 'win32') return t.skip('executable fixture uses a POSIX shebang');
  const f = await fixture(t), fake = join(f.root, 'model-cli');
  const current = await judgeInternals('judge-cases.mjs'), base = await judgeInternals('judge-cases.mjs');
  const responses = [[{ model: 'primary', model_id: 'secondary' }, 'primary'], [{ model_id: 'secondary' }, 'secondary'],
    [{ modelUsage: { only: {} } }, 'only'], [{ modelUsage: { one: {}, two: {} } }, 'unknown (CLI reported multiple or no models)'],
    [{}, 'unknown (CLI reported multiple or no models)'], [{ model: ['array-model'] }, 'array-model']];
  for (const [response, expected] of responses) {
    await writeFile(fake, `#!/usr/bin/env node\nif(process.argv.includes('--help')) console.log('-p --output-format --model --tools --setting-sources --strict-mcp-config --mcp-config --settings --no-session-persistence'); else console.log(${JSON.stringify(JSON.stringify({ result: 'answer', ...response }))});`);
    await chmod(fake, 0o755);
    assert.deepEqual(await current.cliRunner('prompt', 'requested', { binary: fake }), { answer: 'answer', model: expected });
    assert.deepEqual(await current.cliRunner('prompt', 'requested', { binary: fake }), await base.cliRunner('prompt', 'requested', { binary: fake }));
  }
});

async function workerObservation(module, casesFile, out) {
  const events = [];
  const runner = async (...args) => {
    events.push(args);
    return { answer: '{"verdict":"followed","reason":"ok"}' };
  };
  const summary = await module.judgeCases({ casesFile, out, runner, concurrency: 1, rollbackConfigDir: dirname(casesFile) });
  const rows = (await readFile(summary.path, 'utf8')).trim().split('\n').map(JSON.parse)
    .map((value) => { delete value.timestamp; return value; });
  return { events, rows, summary: { ...summary, path: '<output>' } };
}

test('judge worker preserves reference runner calls, row order and code outcomes', async (t) => {
  const f = await fixture(t), current = await judgeInternals('judge-cases.mjs'), base = await judgeInternals('judge-cases.mjs');
  const casesFile = join(f.root, 'worker-cases.jsonl');
  const item = { rule: 'r.md', ruleText: 'Rule.', excerpt: 'act', facts: {}, triggerState: 'known', governedActs: 1 };
  const samples = [{}, { triggerState: 'unknown', triggerReason: 'historical trigger unavailable' },
    { triggerState: 'unknown' }, { governedActs: 0 }, { governedActs: 1.5 }, { excerpt: ' ' },
    { excerpt: '', truncated: true }, { excerpt: null }, { triggerState: 'unknown', triggerReason: 'ambiguous' }];
  await writeFile(casesFile, samples.map((extra, i) => JSON.stringify({ ...item, ...extra, caseId: String(i) })).join('\n'));
  const value = await workerObservation(current, casesFile, join(f.root, 'worker-current'));
  assert.equal(value.events.length, 2);
  assert.equal(value.rows[0].model, 'unknown (runner did not report model)');
  assert.equal(value.rows[6].reason, 'excerpt truncated to empty');
  assert.deepEqual(value, await workerObservation(base, casesFile, join(f.root, 'worker-base')), 'worker differential');
});

test('extract uses served text and shared triggers across gaps and compactions, subagents and prompt answers', async (t) => {
  const f = await fixture(t); const out = join(f.root, 'cases.jsonl');
  const run = await judgeCli(t, ['extract', '--projects-dir', f.projects, '--rules-dir', f.rules, '--config-dir', f.config, '--out', out]);
  assert.match(run.stdout, /^extracted 4 cases to /);
  const cases = await lines(out);
  assert.equal(cases.length, 4);
  const first = cases.find((c) => c.serveLine === 2);
  assert.equal(first.ruleText, 'Served read-only text.');
  assert.equal(first.governedActs, 2);
  assert.match(first.excerpt, /compaction/);
  assert.match(first.excerpt, /line 7/);
  assert.equal(first.facts.agents[0].tools[0], 'Read');
  assert.ok(first.truncated);
  assert.equal(cases.find((c) => c.serveLine === 9).governedActs, 1);
  assert.ok(cases.some((c) => c.transcriptPath.includes('subagents')));
  assert.match(cases.find((c) => c.rule.startsWith('checkpoint')).excerpt, /Checkpoint saved/);
});

test('unmatched verdict rows are reported, and duplicate refusal and attachment delivery is one case', async (t) => {
  const f = await fixture(t); const input = join(f.root, 'verdicts.jsonl'); const out = join(f.root, 'cases.jsonl');
  await writeFile(input, [JSON.stringify({ rule: 'executor-delegation-briefs-read-only.md', sessionId: 'session', agentId: 'main', injectedAt: new Date(Date.UTC(2026, 0, 1, 0, 1)).toISOString() }), JSON.stringify({ rule: 'absent.md', sessionId: 'session', injectedAt: '2026-01-01' })].join('\n'));
  const run = await judgeCli(t, ['extract', '--transcript', f.session, '--rules-dir', f.rules, '--config-dir', f.config, '--from-verdicts', input, '--out', out]);
  assert.equal((await lines(out)).length, 1);
  assert.match(run.stderr, /absent.md.*no matching serve/);
});

test('a refusal serve includes its preceding triggering call and deduplicates the echoed attachment', async (t) => {
  const f = await fixture(t); const out = join(f.root, 'refusal-cases.jsonl');
  const refusal = 'wt-rules-on-demand: read the rule below before this action\n<rule name="executor-delegation-briefs-read-only.md">Refusal text.</rule>';
  const records = [use('refused', 0), result('refused', 1, refusal), delivery('executor-delegation-briefs-read-only.md', 'refused', 2, 'Refusal text.'), use('retry', 3)];
  await writeFile(f.session, records.map(JSON.stringify).join('\n') + '\n');
  const run = await judgeCli(t, ['extract', '--transcript', f.session, '--rules-dir', f.rules, '--config-dir', f.config, '--out', out]);
  assert.match(run.stdout, /^extracted 1 cases to /);
  // The CLI hands its git seam to extraction: the rule history is asked for at the refusal's own time (its tool result, minute 1).
  assert.deepEqual(run.git.calls, [['git', '-C', f.rules, 'log', '-1', '--until=2026-01-01T00:01:00.000Z', '--format=%H', '--', 'executor-delegation-briefs-read-only.md']]);
  const cases = await lines(out);
  assert.equal(cases.length, 1);
  assert.equal(cases[0].governedActs, 2, 'the call that caused the refusal is governed even though it precedes delivery');
  assert.match(cases[0].excerpt, /refused/);
});

test('judge resumes from a prior file into a new file and never code-decides not applicable', async (t) => {
  const f = await fixture(t); const casesFile = join(f.root, 'cases.jsonl'); const out = join(f.root, 'judge.jsonl');
  await writeFile(casesFile, [JSON.stringify({ caseId: 'one', rule: 'a.md', ruleText: 'Do A', excerpt: 'act', facts: {}, governedActs: 1, triggerState: 'known' }), JSON.stringify({ caseId: 'two', rule: 'a.md', ruleText: 'Do A', excerpt: '', facts: {}, governedActs: 0, triggerState: 'known' })].join('\n') + '\n');
  const { judgeCases } = await import('../scripts/judge-cases.mjs');
  let calls = 0;
  const runner = async () => { calls++; return { answer: 'FOLLOWED', model: 'reported-model' }; };
  const first = await judgeCases({ casesFile, out, model: 'requested-model', concurrency: 2, runner, rollbackConfigDir: f.config });
  const second = await judgeCases({ casesFile, out, previous: first.path, model: 'requested-model', concurrency: 2, runner, rollbackConfigDir: f.config });
  assert.equal(calls, 1);
  assert.equal(second.skipped, 2);
  // Read back from the case's own output directory: the first run's file, named by the path judgeCases returned.
  const firstFile = join(out, basename(dirname(first.path)), basename(first.path));
  assert.equal(firstFile, first.path);
  const judged = await lines(firstFile);
  assert.equal(judged.length, 2);
  assert.equal(judged.find((row) => row.caseId === 'one').verdict, 'undecidable');
  assert.equal(judged.find((row) => row.caseId === 'one').model, 'reported-model');
  assert.equal(judged.find((row) => row.caseId === 'two').verdict, 'undecidable');
  assert.equal(judged.find((row) => row.caseId === 'two').decidedBy, 'code');
});

test('headless CLI runner refuses missing isolation flags advertised by its own help', async (t) => {
  if (process.platform === 'win32') return t.skip('executable fixture uses a POSIX shebang');
  const f = await fixture(t); const fake = join(f.root, 'fake-cli');
  await writeFile(fake, '#!/usr/bin/env node\nprocess.stdout.write("-p --model --tools");\n'); await chmod(fake, 0o755);
  const { cliRunner } = await import('../scripts/judge-cases.mjs');
  await assert.rejects(() => cliRunner('case', 'haiku', { binary: fake }), /--help does not advertise --output-format/);
});

test('headless runner clears inherited function hooks and reports the CLI model id', async (t) => {
  if (process.platform === 'win32') return t.skip('executable fixture uses a POSIX shebang');
  const f = await fixture(t); const fake = join(f.root, 'fake-judge');
  await writeFile(fake, `#!/usr/bin/env node
if (process.argv.includes('--help')) process.stdout.write('-p --output-format --model --tools --setting-sources --strict-mcp-config --mcp-config --settings --no-session-persistence');
else process.stdout.write(JSON.stringify({ result: JSON.stringify({ verdict: 'followed', reason: process.env.CLAUDE_CODE_ENABLE_FUNCTION_HOOKS }), modelUsage: { 'reported-id': {} } }));
`); await chmod(fake, 0o755);
  const { cliRunner } = await import('../scripts/judge-cases.mjs');
  const previous = process.env.CLAUDE_CODE_ENABLE_FUNCTION_HOOKS;
  process.env.CLAUDE_CODE_ENABLE_FUNCTION_HOOKS = '1';
  try {
    const result = await cliRunner('case', 'haiku', { binary: fake });
    assert.equal(JSON.parse(result.answer).reason, undefined, 'no inherited function hooks may run in the judge');
    assert.equal(result.model, 'reported-id');
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_ENABLE_FUNCTION_HOOKS;
    else process.env.CLAUDE_CODE_ENABLE_FUNCTION_HOOKS = previous;
  }
});

test('score counts agree/disagree and class denominators', async (t) => {
  const f = await fixture(t); const judges = join(f.root, 'judges.jsonl'); const labels = join(f.root, 'labels.jsonl');
  await writeFile(judges, ['a', 'b'].map((caseId) => JSON.stringify({ caseId, rule: 'a.md', verdict: 'followed' })).join('\n'));
  await writeFile(labels, [['a', 'followed', 'first'], ['a', 'followed', 'second'], ['b', 'followed', 'first'], ['b', 'not followed', 'second']].map(([caseId, label, labeller]) => JSON.stringify({ caseId, label, labeller })).join('\n'));
  const run = await judgeCli(t, ['score', '--judges', judges, '--labels', labels]);
  assert.equal(run.stderr, '');
  assert.match(run.stdout, /disagree.*b/si);
  assert.match(run.stdout, /small/);
  assert.match(run.stdout, /precision.*recall/si);
});

test('score refuses mixed model runs that duplicate a case', async (t) => {
  const f = await fixture(t); const judges = join(f.root, 'judges.jsonl'); const labels = join(f.root, 'labels.jsonl');
  await writeFile(judges, [JSON.stringify({ caseId: 'a', rule: 'a.md', verdict: 'followed' }), JSON.stringify({ caseId: 'a', rule: 'a.md', verdict: 'not followed' })].join('\n'));
  await writeFile(labels, [JSON.stringify({ caseId: 'a', label: 'followed', labeller: 'one' }), JSON.stringify({ caseId: 'a', label: 'followed', labeller: 'two' })].join('\n'));
  // Duplicate predictions would inflate labelled case counts: main refuses, and the entry turns that into exit 1.
  await assert.rejects(() => judgeCli(t, ['score', '--judges', judges, '--labels', labels]), /duplicate judge case/);
});

test('judge data cannot change rollback in either mode', async (t) => {
  const f = await fixture(t); const config = join(f.root, 'config'); const data = join(config, 'plugins', 'data', 'wt-rules-on-demand', 'judge');
  const projectRules = join(f.root, '.claude', 'rules-on-demand'); const store = join(f.root, 'store.json'); const verdicts = join(f.root, 'scan.jsonl');
  await Promise.all([mkdir(data, { recursive: true }), mkdir(projectRules, { recursive: true })]);
  await writeFile(join(projectRules, 'a.md'), toolRule);
  await writeFile(join(f.root, '.claude', 'rules-on-demand-ledger.jsonl'), JSON.stringify({ action: 'migrate', rule: 'a.md', time: '2020-01-01T00:00:00Z' }) + '\n');
  await writeFile(store, JSON.stringify({ 'compliance-verdicts-jsonl': '' }));
  await writeFile(verdicts, Array.from({ length: 10 }, (_, i) => JSON.stringify({ rule: 'a.md', scope: 'project', rulesDir: projectRules,
    phase: 'before', checkVerdict: 'followed', verdict: 'static baseline', at: `2019-01-01T00:00:${String(i).padStart(2, '0')}Z` })).join('\n') + '\n');
  const run = (mechanical) => runScript(rollback, ['--project', f.root, '--store', store, '--verdicts', verdicts, '--dry-run', '--json', ...(mechanical ? ['--mechanical-only'] : [])],
    { cwd: f.root, env: { HOME: f.root, CLAUDE_CONFIG_DIR: config }, now: () => new Date(NOW) });
  for (const mechanical of [false, true]) {
    const before = await run(mechanical); assert.equal(before.status, 0, before.stderr);
    const rows = Array.from({ length: 10 }, (_, i) => ({ caseId: String(i), rule: 'a.md', ruleIdentity: `project:${projectRules}:a.md`, verdict: 'not followed', decidedAt: '2026-01-01T00:00:00Z' }));
    await writeFile(join(data, 'judge.jsonl'), rows.map(JSON.stringify).join('\n'));
    const after = await run(mechanical); assert.equal(after.status, 0, after.stderr);
    assert.equal(after.stdout, before.stdout, `rollback changed with judge file in ${mechanical ? 'mechanical' : 'manual'} mode`);
    if (!mechanical) {
      await writeFile(store, JSON.stringify({ 'compliance-verdicts-jsonl': rows.map(JSON.stringify).join('\n') }));
      const poisoned = await run(false); assert.equal(poisoned.status, 0, poisoned.stderr);
      assert.notEqual(poisoned.stdout, before.stdout, 'isolation proof must fail if judge rows enter the compliance store');
      await writeFile(store, JSON.stringify({ 'compliance-verdicts-jsonl': '' }));
    }
  }
});

test('judge output refuses a compliance archive path even when explicitly named', async (t) => {
  const f = await fixture(t); const { judgeCases } = await import('../scripts/judge-cases.mjs');
  const casesFile = join(f.root, 'cases.jsonl');
  await writeFile(casesFile, JSON.stringify({ caseId: 'none', rule: 'a.md', governedActs: 0 }) + '\n');
  const archive = join(f.root, 'quality', 'compliance-verdicts-archive-1-2.jsonl');
  await mkdir(join(f.root, 'quality')); await writeFile(archive, 'original\n');
  await assert.rejects(() => judgeCases({ casesFile, out: archive, rollbackConfigDir: f.config, runner: async () => { throw new Error('should not call'); } }), /^Error: judge output component matches rollback input name$/);
  assert.equal(await readFile(archive, 'utf8'), 'original\n');
});

test('main rejects malformed arguments and missing command inputs', async (t) => {
  const examples = [
    [[], 'usage: judge-cases.mjs extract|judge|score [options]'],
    [['other'], 'usage: judge-cases.mjs extract|judge|score [options]'],
    [['extract', 'out', 'value'], 'missing value for out'],
    [['extract', '--out'], 'missing value for --out'],
    [['extract', '--unknown', 'value'], 'unknown option --unknown'],
    [['extract'], 'extract requires --out and --projects-dir and/or --transcript'],
    [['extract', '--out', 'output'], 'extract requires --out and --projects-dir and/or --transcript'],
    [['extract', '--transcript', 'session.jsonl'], 'extract requires --out and --projects-dir and/or --transcript'],
    [['judge'], 'judge requires --cases'],
    [['score'], 'score requires --judges and --labels'],
    [['score', '--judges', 'judges.jsonl'], 'score requires --judges and --labels'],
    [['score', '--labels', 'labels.jsonl'], 'score requires --judges and --labels'],
  ];
  for (const [argv, message] of examples) {
    await assert.rejects(() => judgeCli(t, argv), { message });
  }
});

test('verdict selection covers ties, reuse, invalid time and agent filtering', async (t) => {
  const f = await fixture(t), verdicts = join(f.root, 'verdicts.jsonl'), out = join(f.root, 'selected');
  const name = 'executor-delegation-briefs-read-only.md';
  const records = [delivery(name, 'a', 1, 'First.'), use('a', 1), delivery(name, 'b', 3, 'Second.'), use('b', 3)];
  await writeFile(f.session, records.map(JSON.stringify).join('\n'));
  const verdict = (minute, extra = {}) => ({ rule: name, sessionId: 'session', injectedAt: row('user', minute).timestamp, ...extra });
  await writeFile(verdicts, [verdict(2), verdict(1), verdict(1), verdict(1), verdict(60), verdict(1, { injectedAt: 'bad' }), verdict(1, { agentId: 'absent' }), {}].map(JSON.stringify).join('\n'));
  const run = await judgeCli(t, ['extract', '--transcript', f.session, '--rules-dir', f.rules, '--config-dir', f.config, '--out', out, '--from-verdicts', verdicts]);
  assert.deepEqual((await lines(out)).map((item) => item.ruleText), ['First.', 'Second.']);
  assert.match(run.stderr, /ambiguous serve points at same distance/);
  assert.match(run.stderr, /already matched/);
  assert.match(run.stderr, /no serve within five minutes/);
  assert.match(run.stderr, /rule\/session\/agent absent/);
  assert.match(run.stderr, /unknown unknown unknown: no matching serve point/);
});

test('extract filters and parses empty, scalar, array and unterminated records', async (t) => {
  const f = await fixture(t), { extractCases } = await import('../scripts/judge-extract.mjs');
  const options = { transcripts: [f.session], rulesDirs: [f.rules], configDir: f.config, git: async () => ({ stdout: '' }) };
  await writeFile(f.session, ['null', '42', '[]', '{}', '', JSON.stringify(delivery('missing.md', '', 0, 'Missing.')), JSON.stringify(use('a', 1))].join('\n'));
  const cases = await extractCases(options);
  assert.equal(cases.length, 1);
  assert.deepEqual(cases.summary, { rawServed: 1 });
  assert.equal(cases[0].triggerReason, 'current rule definition not found');
  const filtered = await extractCases({ ...options, ruleFilter: 'other' });
  assert.equal(filtered.length, 0);
  assert.deepEqual(filtered.summary, { rawServed: 0 });
  await writeFile(f.session, '');
  assert.deepEqual((await extractCases(options)).summary, { rawServed: 0 });
});

async function referenceModules(t) {
  const { rm } = await import('node:fs/promises');
  const { pathToFileURL } = await import('node:url');
  const root = await mkdtemp(join(tmpdir(), 'judge-reference-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scripts = new URL('../scripts/', import.meta.url);
  for (const name of ['judge-extract.mjs', 'judge-cases.mjs']) {
    const path = new URL(name, scripts);
    const text = (await readFile(path, 'utf8')).replace(/from '(\.[^']+)'/g, (whole, relative) => {
      const target = relative === './judge-extract.mjs' ? pathToFileURL(join(root, 'judge-extract.mjs')) : new URL(relative, scripts);
      return `from '${target.href}'`;
    });
    await writeFile(join(root, name), text);
  }
  return { ...await import(pathToFileURL(join(root, 'judge-extract.mjs'))), ...await import(pathToFileURL(join(root, 'judge-cases.mjs'))) };
}

async function observedMain(t, main, argv, directory) {
  const { rm } = await import('node:fs/promises');
  const events = [], log = t.mock.method(console, 'log', (...args) => events.push(['log', ...args]));
  const error = t.mock.method(console, 'error', (...args) => events.push(['error', ...args]));
  const seams = { get git() { events.push(['get git']); return async (...args) => { events.push(['git', ...args]); return { stdout: '' }; }; } };
  const input = [...argv];
  try { events.push(['return', await main(input, seams)]); }
  catch (failure) { events.push(['throw', failure.name, failure.message]); }
  finally { log.mock.restore(); error.mock.restore(); }
  const files = await readdir(directory).catch(() => []);
  const outputs = [];
  for (const run of files) for (const file of await readdir(join(directory, run))) outputs.push([file, await readFile(join(directory, run, file), 'utf8')]);
  await rm(directory, { recursive: true, force: true });
  return { input, events: events.map((entry) => entry.map((value) => typeof value === 'string' ? value.replace(/run-[^/\\\s"]+/g, 'run-<id>') : value)), outputs };
}

test('main preserves reference outputs, errors, side effects and git order', async (t) => {
  const reference = await referenceModules(t), { main } = await import('../scripts/judge-cases.mjs');
  const f = await fixture(t), out = join(f.root, 'compared'), labels = join(f.root, 'labels.jsonl');
  const judges = join(f.root, 'judges.jsonl'), cases = join(f.root, 'input.jsonl'), verdicts = join(f.root, 'verdicts.jsonl');
  await writeFile(labels, ''); await writeFile(judges, ''); await writeFile(cases, '');
  await writeFile(verdicts, '{}\n');
  const extract = ['extract', '--transcript', f.session, '--rules-dir', f.rules, '--config-dir', f.config, '--out', out];
  const scenarios = [[], ['other'], ['extract', '--out'], ['extract', '--bad', 'x'], ['extract'], ['judge'], ['score'],
    extract, [...extract, '--from-verdicts', verdicts], [...extract, '--rule', 'absent'],
    ['score', '--judges', judges, '--labels', labels],
    ['judge', '--cases', cases, '--out', out, '--config-dir', f.config, '--model', 'synthetic', '--binary', 'unused', '--judge-config-dir', f.config, '--previous', cases, '--concurrency', '3'],
    ['judge', '--cases', cases, '--out', out, '--config-dir', f.config, '--concurrency', '0'],
    ['judge', '--cases', cases, '--config-dir', out]];
  for (const argv of scenarios) {
    const expected = await observedMain(t, reference.main, argv, argv.includes('--out') ? out : join(out, 'plugins', 'data', 'wt-rules-on-demand', 'judge'));
    const actual = await observedMain(t, main, argv, argv.includes('--out') ? out : join(out, 'plugins', 'data', 'wt-rules-on-demand', 'judge'));
    assert.deepEqual(actual, expected, `main differential: ${argv[0]}`);
  }
});

async function observedExtract(extract, options) {
  const events = [];
  const observed = new Proxy(options, { get(target, key) { events.push(['get', key]); return Reflect.get(target, key); } });
  const git = async (...args) => { events.push(['git', ...args]); return { stdout: '' }; };
  options.git = git;
  try { return { value: await extract(observed), events }; }
  catch (error) { return { error: [error.name, error.message], events }; }
}

test('extract preserves reference values, errors, option reads and git order', async (t) => {
  const reference = await referenceModules(t), { extractCases } = await import('../scripts/judge-extract.mjs');
  const f = await fixture(t);
  const options = { projectsDirs: [f.projects], rulesDirs: [f.rules], configDir: f.config };
  const variants = [options, { ...options, ruleFilter: 'checkpoint' }, { ...options, ruleFilter: 'absent' },
    { transcripts: [f.session], configDir: f.config }, { transcripts: [], configDir: f.config }, { transcripts: [join(f.root, 'missing.jsonl')], configDir: f.config }];
  for (const value of variants) assert.deepEqual(await observedExtract(extractCases, { ...value }), await observedExtract(reference.extractCases, { ...value }));
  const bodies = ['', 'null\n42\n[]\n{}\n', '{bad\n', [use('a', 0), delivery('executor-delegation-briefs-read-only.md', 'a', 1, 'Served.'), result('a', 2)].map(JSON.stringify).join('\n')];
  for (const body of bodies) {
    await writeFile(f.session, body);
    const value = { transcripts: [f.session], rulesDirs: [f.rules], configDir: f.config };
    assert.deepEqual(await observedExtract(extractCases, { ...value }), await observedExtract(reference.extractCases, { ...value }));
  }
});
