import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { parseRuntimeRule } from '../hooks/runtime-rule.js';
import { fixture, source, body, deferred } from '../test-support/message-fixture.mjs';
import { nextTurn } from './compaction-clock.mjs';

beforeEach(() => mock.timers.enable({ apis: ['Date'], now: 1800000000000 }));
afterEach(() => mock.timers.reset());

const SERVE = 'serving: serve\n';
const JUDGED = 'kind: bash-command\n    act-regex: commit\n    require-regex: signed\n    window: 1\n    on-close: not applicable';
// Bookkeeping ends after the answer: let every pending microtask and store write run.
const settle = async () => { for (let turn = 0; turn < 50; turn++) await nextTurn(); };
const nothing = { total: 0, served: {}, suppressed: {}, windows: 0 };
const servedOnce = { total: 1, served: { 'sample.md': 1 }, suppressed: {} };
async function assertRecorded(f, expected) {
  await settle();
  const actual = f.recorded();
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map((name) => [name, actual[name]])), expected);
}
const abortable = (act) => {
  const controller = new AbortController();
  return { next: Object.assign(act, { signal: controller.signal }), abort: () => controller.abort() };
};

test('a serve rule comes beside the unchanged tool result, once, and counts as served', async () => {
  const f = fixture({ 'sample.md': source(SERVE) });
  const result = await f.call();
  assert.equal(f.acts(), 1);
  assert.deepEqual(result, { value: 'result', context: ['original', `<rule name="sample.md">\n${body}\n\n</rule>`] });
  await assertRecorded(f, servedOnce);
  assert.deepEqual((await f.call()).context, ['original']);
  await assertRecorded(f, { ...servedOnce, suppressed: { 'sample.md': 1 } });
});

for (const field of ['', 'serving: refuse\n']) test(`the default keeps refusing, without a warning: ${JSON.stringify(field)}`, async () => {
  const f = fixture({ 'sample.md': source(field) }), { deny } = await f.call();
  assert.equal(f.acts(), 0);
  assert.match(deny, /Synthetic instruction/);
  assert.doesNotMatch([deny, ...f.logs].join('\n'), /invalid serving/);
});

for (const field of ['serving invalid\n', 'serving: invalid\n', 'serving:\n', 'serving: [serve]\n', 'serving: "unterminated\n',
  'serving: |\n  serve\n', 'serving: serve\nserving: refuse\n']) {
  test(`a wrong serving value keeps refusing and is named: ${JSON.stringify(field)}`, async () => {
    const f = fixture({ 'sample.md': source(field) }), { deny } = await f.call();
    assert.equal(f.acts(), 0);
    assert.match(deny, /Synthetic instruction/);
    const warning = /sample\.md: invalid serving field .*accepted values: serve, refuse; the field is ignored/;
    assert.match(deny, warning);
    assert.ok(f.logs.some((line) => warning.test(line)));
  });
}

for (const value of ['serve', "'serve'", '"serve"', 'serve # comment']) {
  test(`serving accepts ${value}, in a CRLF rule too`, async () => {
    const text = source(`serving: ${value}\n`).replaceAll('\n', '\r\n');
    assert.equal(parseRuntimeRule('sample.md', text).content, `${body}\r\n`);
    assert.equal((await fixture({ 'sample.md': text }).call()).deny, undefined);
  });
}

test('a rule without the field parses to the same object as before', () => {
  assert.deepEqual(Object.keys(parseRuntimeRule('sample.md', source())).filter((name) => name.startsWith('serving')), []);
});

test('beside a refusing rule, the serve rule waits for the call that runs', async () => {
  const f = fixture({ 'soft.md': source(SERVE), 'hard.md': source() });
  const { deny } = await f.call();
  assert.match(deny, /<rule name="hard.md">/);
  assert.doesNotMatch(deny, /soft.md/);
  assert.equal(f.acts(), 0);
  await assertRecorded(f, { served: { 'hard.md': 1 } });
  assert.match((await f.call()).context.join('\n'), /<rule name="soft.md">/);
  await assertRecorded(f, { served: { 'hard.md': 1, 'soft.md': 1 } });
});

test('another hook refusing the call leaves the serve rule unserved', async () => {
  const f = fixture({ 'sample.md': source(SERVE) });
  assert.deepEqual(await f.call({}, async () => ({ deny: 'another hook' })), { deny: 'another hook' });
  await assertRecorded(f, nothing);
  assert.match((await f.call()).context.join('\n'), /Synthetic instruction/);
});

async function assertInterrupted(f, answer) {
  assert.equal(await answer, undefined);
  await assertRecorded(f, nothing);
}
async function assertServedNext(f) {
  assert.match((await f.call()).context.join('\n'), /Synthetic instruction/, 'the next call delivers the rule');
  await assertRecorded(f, servedOnce);
}

test('a call interrupted while the tool runs serves nothing', async () => {
  const f = fixture({ 'sample.md': source(SERVE, JUDGED) }), entered = deferred(), release = deferred();
  const { next, abort } = abortable(async () => { entered.resolve(); await release.promise; return {}; });
  const answer = f.call({}, next);
  await entered.promise;
  abort();
  release.resolve();
  await assertInterrupted(f, answer);
  await assertServedNext(f);
});

test('a call interrupted while the rule is injected serves nothing and leaves no window open', async () => {
  const f = fixture({ 'sample.md': source(SERVE, JUDGED) }), entered = deferred(), release = deferred();
  const log = f.$.ui.log;
  f.$.ui.log = async (line) => { if (/serving sample/.test(line)) { entered.resolve(); await release.promise; } return log(line); };
  const { next, abort } = abortable(async () => ({}));
  const answer = f.call({}, next);
  await entered.promise;
  abort();
  await answer;
  await f.call({ tool: 'Bash', command: 'git commit' });
  release.resolve();
  await assertInterrupted(f, answer);
  assert.equal(f.store.get('compliance-verdicts-jsonl'), undefined, 'no verdict on a rule nobody received');
  await assertServedNext(f);
});

test('a call interrupted during its last bookkeeping serves nothing', async () => {
  const f = fixture({ 'sample.md': source(SERVE) }), entered = deferred(), release = deferred();
  const set = f.$.store.set;
  f.$.store.set = async (key, value) => { entered.resolve(); await release.promise; return set(key, value); };
  const { next, abort } = abortable(async () => ({}));
  const answer = f.call({}, next);
  await entered.promise;
  abort();
  release.resolve();
  await assertInterrupted(f, answer);
  await assertServedNext(f);
});

test('an empty tool result passes unchanged and leaves the serve rule unserved', async () => {
  const f = fixture({ 'sample.md': source(SERVE, JUDGED) });
  assert.equal(await f.call({}, async () => undefined), undefined);
  await assertRecorded(f, nothing);
  await assertServedNext(f);
});

test('an empty tool result keeps every journal row of an ordinary rule', async () => {
  const f = fixture();
  await f.call();
  await assertRecorded(f, { ...servedOnce, acts: 0 });
  assert.equal(await f.call({}, async () => undefined), undefined);
  await assertRecorded(f, { ...servedOnce, suppressed: { 'sample.md': 1 }, acts: 1 });
});
