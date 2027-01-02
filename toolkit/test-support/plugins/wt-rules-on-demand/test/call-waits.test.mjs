import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
const FROZEN_NOW = 1800000000000;
mock.timers.enable({ apis: ['Date'], now: FROZEN_NOW });
const { register, resetForSelftest } = await import('../hooks/hooks.js');
const { LATE, newCall, waitLeft, spend, budgetSpent, noteClaim, dropCall } = await import('../hooks/call-waits.js');
const { nextTurn } = await import('./compaction-clock.mjs');
mock.timers.reset();
beforeEach(() => mock.timers.enable({ apis: ['Date'], now: FROZEN_NOW }));
afterEach(() => mock.timers.reset());

const ALLOWANCE = 6_000, SHARE = 2_000, WAIT = ALLOWANCE - SHARE;
const DIR = '/sample-config/rules-on-demand', PATH = `${DIR}/r.md`;
const toolRule = (tool, first = true) => `---\non-demand:\n  triggers:\n    - kind: 'tool'\n      tool: '^${tool}$'\n      unconditional: 'true'\n      before-first-act: '${first}'\n  compliance:\n    kind: 'none'\n    reason: 'no mechanical check'\n---\nRule text.\n`;
const modelRule = "---\non-demand:\n  triggers:\n    - kind: 'tool'\n      tool: '^Agent$'\n      unconditional: 'true'\n  compliance:\n    kind: 'model'\n    model: 'haiku'\n    prompt: 'Was it followed?'\n    window: '9'\n    on-close: 'not applicable'\n---\nRule text.\n";
const promptRule = "---\non-demand:\n  triggers:\n    - kind: 'prompt'\n      regex: 'deploy'\n  compliance:\n    kind: 'none'\n    reason: 'no mechanical check'\n---\nPrompt rule text.\n";
const turns = async (count = 200) => { for (let i = 0; i < count; i++) await nextTurn(); };
const gate = () => { let open; const passed = new Promise((resolve) => { open = resolve; }); return { passed, open }; };
const never = () => new Promise(() => {});
const SCAN = { path: '/sample.jsonl', offset: 0, identity: '1:1', tail: null, boundaries: [], size: 0 };

const statOf = (text) => async (path) => {
  if (path === PATH) return { kind: 'file', size: text.length, mtimeMs: 5, realPath: path };
  if (path.includes('.claude')) throw new Error('ENOENT');
  return { kind: 'dir', realPath: path };
};

// A host whose every answer can be held: `h.on[name]` replaces one operation. Waits end only when the test ends them.
function host(text = toolRule('Agent')) {
  resetForSelftest();
  const handlers = new Map(), stored = new Map();
  register((event, handler) => handlers.set(event, handler), { enabled: true });
  const h = { on: {}, logs: [], sleeps: [], asked: [], stored };
  const op = (name, answer) => async (...args) => (h.on[name] ? h.on[name](...args) : answer(...args));
  const sleep = (ms, { signal } = {}) => (ms === 0 ? Promise.resolve() : new Promise((resolve, reject) => {
    const wait = { ms, signaled: Boolean(signal), resolve };
    wait.reject = reject; h.sleeps.push(wait); h.asked.push(ms);
    signal?.addEventListener('abort', () => {
      const at = h.sleeps.indexOf(wait);
      if (at >= 0) h.sleeps.splice(at, 1);
      reject(new Error('aborted'));
    });
  }));
  const $ = {
    env: { get: async (name) => ({ CLAUDE_CONFIG_DIR: '/sample-config', HOME: '/sample-home', WT_ROD_NO_REFUSE_AGENT_TYPES: 'my-agent' })[name] },
    fs: { list: op('list', async (dir) => (dir === DIR ? [{ name: 'r.md', kind: 'file', isLink: false, size: text.length, mtimeMs: 5 }] : [])),
      stat: statOf(text),
      read: op('read', async () => text), write: async () => {}, exists: async () => false },
    clock: { now: async () => Date.now(), sleep },
    ui: { log: op('log', async (line) => { h.logs.push(line); }) },
    store: { get: op('get', async (name) => structuredClone(stored.get(name))), set: async (name, value) => { stored.set(name, structuredClone(value)); }, keys: async () => [...stored.keys()] },
    process: { run: op('run', async () => ({ exitCode: 0, stdout: JSON.stringify(SCAN), stderr: '' })) },
    model: { classify: op('classify', async () => 'followed') },
    agent: { list: op('agents', async () => []) },
    session: { id: op('id', async () => 'sample-session'), root: async () => '/sample-project', repo: async () => null,
      messages: op('messages', async () => [{ role: 'assistant', content: 'hello' }]), usage: op('usage', async () => ({ context: { tokens: 100 } })) },
  };
  h.raise = (event, e, { result = {}, signal, budget, act = async () => result } = {}) => {
    const next = Object.assign(async (value) => act(value), { signal, budget });
    return handlers.get(event)($, { cwd: '/sample-project', ...e }, next);
  };
  h.call = (agentId, options) => h.raise('tool.call', { tool: 'Agent', agentId }, options);
  h.expire = (ms) => { const due = h.sleeps.filter((wait) => wait.signaled && (ms === undefined || wait.ms === ms)); for (const wait of due) { h.sleeps.splice(h.sleeps.indexOf(wait), 1); wait.resolve(); } return due.map((wait) => wait.ms); };
  // The host ends the waits of a call the user interrupted.
  h.cutWaits = () => { for (const wait of h.sleeps.splice(0)) wait.reject(new Error('interrupted')); };
  h.verdicts = () => String(h.stored.get('compliance-verdicts-jsonl') ?? '').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  h.waits = () => h.sleeps.filter((wait) => wait.signaled).map((wait) => wait.ms);
  return h;
}
const served = (result) => /<rule name="r\.md">/.test(String(result?.deny ?? ''));
const settledNow = async (promise) => { let value = LATE; void promise.then((result) => { value = result; }); await turns(); return value; };

test('one allowance: a late wait takes its whole time, and only the agent-type lookup may use the last part', () => {
  const call = newCall(() => undefined);
  assert.equal(waitLeft(call), WAIT);
  spend(call, 1_500);
  assert.equal(waitLeft(call), WAIT - 1_500);
  spend(call, WAIT);
  assert.equal(waitLeft(call), 0);
  assert.equal(waitLeft(call, 0), 500);
  spend(call, -5);
  assert.equal(waitLeft(call, 0), 500, 'a clock that goes back gives nothing');
});

test('the allowance never exceeds what the host says is left of the hook budget', () => {
  const at = (remainingMs) => newCall(() => remainingMs);
  assert.equal(waitLeft(at(10_000)), WAIT);
  assert.equal(waitLeft(at(3_000)), 1_000);
  assert.equal(waitLeft(at(1_000)), 0);
  assert.equal(waitLeft(at(Infinity)), WAIT);
  assert.equal(waitLeft(newCall(() => { throw new Error('no budget'); })), WAIT);
  assert.deepEqual([budgetSpent(at(2_000)), budgetSpent(at(2_001))], [true, false]);
});

test('a dropped call takes back its own marks and never a newer one', () => {
  const states = new Map([['b', 'old']]), call = newCall(() => undefined);
  for (const name of ['a', 'b', 'c']) noteClaim(call, states, name, `mine ${name}`);
  states.set('c', 'newer');
  dropCall(call);
  assert.deepEqual([...states], [['b', 'old'], ['c', 'newer']]);
});

test('a store that never answers does not hold a refusal past the allowance, and the next call does not wait for it', async () => {
  const h = host();
  h.on.get = never;
  const first = h.call('a1');
  await turns();
  assert.deepEqual(h.waits(), [WAIT]);
  h.expire();
  assert.ok(served(await settledNow(first)));
  const second = await settledNow(h.call('a2'));
  assert.ok(served(second), 'the refusal of another agent does not wait');
  assert.equal(h.asked.filter((ms) => ms === WAIT).length, 1);
});

test('bookkeeping left behind is written once the store answers, under the moment of its call', async () => {
  const h = host();
  const slow = gate();
  h.on.get = async (name) => { await slow.passed; return structuredClone(h.stored.get(name)); };
  const refused = h.raise('tool.call', { tool: 'Agent' });
  await turns();
  h.expire();
  assert.ok(served(await settledNow(refused)));
  h.on.messages = async () => [];
  void h.raise('prompt.context', {});
  await turns();
  slow.open();
  await turns();
  const { contexts } = h.stored.get('sessions')['sample-session'];
  assert.deepEqual(contexts['0'].served, { 'r.md': 1 });
  assert.equal(contexts['1']?.served?.['r.md'], undefined, 'not filed under the conversation that came after');
  assert.equal(h.stored.get('served')['r.md'].count, 1);
});

test('a call waiting for the conversation another call reads gets its rules when that read is late', async () => {
  const h = host();
  h.on.messages = never;
  void h.call('a1');
  await turns();
  const second = h.call('a1');
  await turns();
  assert.deepEqual(h.waits().sort(), [2_000, WAIT], 'the read has its own limit, the waiting call its allowance');
  h.expire(WAIT);
  assert.ok(served(await settledNow(second)));
  assert.notEqual(await settledNow(h.call('a1')), LATE, 'found late once, the next call does not wait for it');
});

test('a call that meets several late waits spends one allowance on all of them', async () => {
  const h = host();
  h.on.read = never;
  void h.call('a1');
  await turns();
  h.on.read = undefined;
  h.on.messages = never;
  void h.call('a2');
  await turns();
  h.on.get = never;
  const second = h.call('a2');
  await turns();
  assert.deepEqual(h.expire(WAIT), [WAIT], 'the conversation');
  assert.ok(served(await settledNow(second)), 'then neither the reading of the first agent nor the store is waited for');
});

async function mainServed(h) {
  assert.ok(served(await settledNow(h.raise('tool.call', { tool: 'Agent' }))));
  assert.equal(served(await settledNow(h.raise('tool.call', { tool: 'Agent' }))), false, 'served once');
  h.asked.length = 0;
}
// One call of the main loop whose own check never gets its answer; the waiting ones may only wait for it.
async function stuckCheck(h) {
  h.on.usage = never;
  void h.raise('tool.call', { tool: 'Agent' });
  await turns();
  h.on.usage = undefined;
}

test('a compaction check that is late has the rules served again, once', async () => {
  const h = host();
  await mainServed(h);
  await stuckCheck(h);
  const waiting = h.raise('tool.call', { tool: 'Agent' });
  await turns();
  assert.deepEqual(h.expire(WAIT), [WAIT]);
  assert.ok(served(await settledNow(waiting)));
  const retry = await settledNow(h.raise('tool.call', { tool: 'Agent' }));
  assert.deepEqual(retry, {}, 'the retry goes through while the check is still stuck');
});

test('a call that finds the compaction check late reads the rules again and serves their text of now', async () => {
  const h = host();
  await mainServed(h);
  await stuckCheck(h);
  const edited = toolRule('Agent').replace('Rule text.', 'Edited rule text.');
  h.on.read = async () => edited;
  h.on.list = async (dir) => (dir === DIR ? [{ name: 'r.md', kind: 'file', isLink: false, size: edited.length, mtimeMs: 6 }] : []);
  const waiting = h.raise('tool.call', { tool: 'Agent' });
  await turns();
  h.expire(WAIT);
  assert.match(String((await settledNow(waiting))?.deny), /Edited rule text\./);
  assert.deepEqual(await settledNow(h.raise('tool.call', { tool: 'Agent' })), {}, 'once');
});

test('a turn end that stops waiting leaves the next call to serve the rules again', async () => {
  const h = host();
  await mainServed(h);
  await stuckCheck(h);
  const ended = h.raise('turn.complete', {});
  await turns();
  h.expire(WAIT);
  assert.notEqual(await settledNow(ended), LATE);
  const call = h.raise('tool.call', { tool: 'Agent' });
  await turns();
  h.expire(WAIT);
  assert.ok(served(await settledNow(call)));
});

test('a compaction the host announces is applied at once when an earlier check is late', async () => {
  const h = host();
  await mainServed(h);
  await stuckCheck(h);
  const compacted = h.raise('session.compact', {});
  await turns();
  h.expire(WAIT);
  assert.notEqual(await settledNow(compacted), LATE);
  assert.ok(served(await settledNow(h.raise('tool.call', { tool: 'Agent' }))));
  assert.deepEqual(await settledNow(h.raise('tool.call', { tool: 'Agent' })), {}, 'and the retry goes through');
});

for (const [moment, hold] of [['its log line', 'log'], ['its bookkeeping', 'get']]) {
  test(`a refusal interrupted during ${moment} does not count as served`, async () => {
    const h = host();
    const slow = gate(), stop = new AbortController();
    h.on[hold] = async () => { await slow.passed; };
    const refused = h.call('a1', { signal: stop.signal });
    await turns();
    stop.abort();
    assert.equal(await settledNow(refused), undefined);
    slow.open();
    h.on = {};
    await turns();
    assert.ok(served(await settledNow(h.call('a1'))), 'the next call is refused with the rule');
  });
}

test('a refusal interrupted after its mark, before its answer, does not count as served', async () => {
  const h = host();
  const stop = new AbortController();
  h.on.log = async (line) => { h.logs.push(line); };
  h.on.usage = never;
  const slow = gate();
  // The bookkeeping of the refusal answers; the health write that follows the mark does not.
  h.on.get = async (name) => {
    if (name === 'identityActivity' || name === 'health') await slow.passed;
    return structuredClone(h.stored.get(name));
  };
  const refused = h.call('a1', { signal: stop.signal });
  await turns();
  assert.equal(await settledNow(refused), LATE, 'held after the mark');
  stop.abort();
  slow.open();
  await turns();
  assert.ok(served(await settledNow(h.call('a1'))));
});

test('a rule riding on a result the host dropped rides again', async () => {
  const h = host(toolRule('Agent', false));
  const stop = new AbortController(), acting = gate();
  const dropped = h.call('a1', { signal: stop.signal, act: async () => { await acting.passed; return {}; } });
  await turns();
  stop.abort();
  acting.open();
  assert.equal(await settledNow(dropped), undefined);
  assert.match((await settledNow(h.call('a1'))).context.join('\n'), /Rule text\./);
});

test('a prompt that meets a late prompt carrying the same rule carries its own copy', async () => {
  const h = host(promptRule);
  void h.raise('prompt.submit', { text: 'deploy now' }, { act: never });
  await turns();
  const seen = [];
  const second = h.raise('prompt.submit', { text: 'deploy again' }, { act: async (e) => { seen.push(e); return {}; } });
  await turns();
  assert.deepEqual(h.expire(WAIT), [WAIT]);
  await settledNow(second);
  assert.match(seen[0].context.join('\n'), /Prompt rule text\./);
});

test('near the end of the hook budget a call waits for nobody and still gets its rules', async () => {
  const h = host();
  h.on.read = never;
  void h.call('a1');
  await turns();
  h.on.read = undefined;
  const second = await settledNow(h.call('a2', { budget: { ms: 10_000, remainingMs: 1_500 } }));
  assert.ok(served(second));
  assert.equal(h.asked.filter((ms) => ms !== 2_000).length, 0);
});

test('slow bookkeeping leaves the last part of the allowance to the agent-type lookup another call sent', async () => {
  const h = host();
  h.on.agents = never;
  void h.call('a1');
  await turns();
  h.asked.length = 0;
  const second = h.call('a1');
  await turns();
  assert.ok(h.asked.includes(ALLOWANCE), `the lookup may use the whole allowance: ${h.asked}`);
  h.expire(ALLOWANCE);
  assert.ok(served(await settledNow(second)), 'the type stays unknown: refused, and nothing is waited for after it');
});

// What Claude Code was measured to do on an interruption: the signal first, then the answers still awaited are rejected.
for (const [what, name] of [['the rules directory is listed', 'list'], ['a rule file is read', 'read']]) {
  test(`an agent interrupted while ${what} gets the whole set at its next call, and so does a call beside it`, async () => {
    const h = host();
    const stop = new AbortController();
    h.on[name] = (path) => (path.startsWith(DIR) ? new Promise((_, reject) => { stop.signal.addEventListener('abort', () => reject(new Error('aborted'))); }) : []);
    const first = h.call('a1', { signal: stop.signal });
    await turns();
    const beside = h.call('a1');
    await turns();
    h.on = {};
    stop.abort();
    assert.equal(await settledNow(first), undefined);
    assert.ok(served(await settledNow(beside)), 'the call beside it');
    assert.deepEqual(await settledNow(h.call('a1')), {}, 'served once');
  });
  test(`an agent interrupted alone while ${what} gets the whole set at its next call`, async () => {
    const h = host();
    const stop = new AbortController();
    h.on[name] = (path) => (path.startsWith(DIR) ? new Promise((_, reject) => { stop.signal.addEventListener('abort', () => reject(new Error('aborted'))); }) : []);
    const first = h.call('a1', { signal: stop.signal });
    await turns();
    h.on = {};
    stop.abort();
    assert.equal(await settledNow(first), undefined);
    assert.ok(served(await settledNow(h.call('a1'))));
  });
}

test('a prompt the host dropped does not count its rule as served', async () => {
  const h = host(promptRule);
  const stop = new AbortController(), acting = gate();
  const dropped = h.raise('prompt.submit', { text: 'deploy now' }, { signal: stop.signal, act: async () => { await acting.passed; return {}; } });
  await turns();
  stop.abort();
  acting.open();
  await settledNow(dropped);
  const seen = [];
  await settledNow(h.raise('prompt.submit', { text: 'deploy again' }, { act: async (e) => { seen.push(e); return {}; } }));
  assert.match(String(seen[0].context?.join('\n')), /Prompt rule text\./);
});

test('a turn end stops waiting for a slow model, and the verdict is written when it comes', async () => {
  const h = host(modelRule);
  await settledNow(h.call('a1'));
  const slow = gate();
  h.on.classify = async () => { await slow.passed; return 'followed'; };
  const ended = h.raise('turn.complete', { agentId: 'a1' });
  await turns();
  assert.deepEqual(h.waits(), [WAIT]);
  h.expire();
  assert.notEqual(await settledNow(ended), LATE);
  slow.open();
  await turns();
  assert.deepEqual(h.verdicts().map((row) => row.verdict), ['followed']);
});

test('a turn end writes each verdict as soon as it is judged, whatever the others take', async () => {
  for (const stuck of [1, 2]) {
    const h = host(modelRule);
    await settledNow(h.call('a1'));
    await settledNow(h.call('a1'));
    let asked = 0;
    h.on.classify = () => (++asked === stuck ? never() : Promise.resolve('followed'));
    void h.raise('turn.complete', { agentId: 'a1' });
    await turns();
    assert.equal(asked, 2);
    assert.deepEqual(h.verdicts().map((row) => row.verdict), ['followed'], `model call ${stuck} never answers`);
  }
});

// Eight calls sent together open eight windows of one call each: the next call closes them all.
async function eightDue() {
  const h = host(modelRule.replace(/window: '\d+'/, "window: '1'"));
  const together = gate(), act = async () => { await together.passed; return {}; };
  const calls = Array.from({ length: 8 }, () => h.call('a1', { act }));
  await turns();
  together.open();
  await Promise.all(calls);
  await turns();
  h.asked.length = 0;
  return h;
}

test('eight verdicts due in one call are waited for within one allowance', async () => {
  const h = await eightDue();
  let judged = 0, ran = false;
  h.on.classify = () => { judged++; return never(); };
  const call = h.raise('tool.call', { tool: 'Bash', command: 'ls', agentId: 'a1' }, { act: async () => { ran = true; return {}; } });
  await turns();
  assert.deepEqual([judged, ran], [8, true], 'the tool runs before any verdict');
  h.expire();
  assert.notEqual(await settledNow(call), LATE);
  assert.deepEqual(h.asked.filter((ms) => ms === WAIT), [WAIT], 'one wait for all of them');
});

test('a slow model on one window due in a call holds up no other verdict', async () => {
  const h = await eightDue();
  let asked = 0;
  h.on.classify = () => (++asked === 1 ? never() : Promise.resolve('followed'));
  void h.raise('tool.call', { tool: 'Bash', command: 'ls', agentId: 'a1' });
  await turns();
  assert.equal(h.verdicts().length, 7);
});

test('a verdict is filed under the session it judges, when the session changes during the model call', async () => {
  for (const agentId of [undefined, 'a1']) {
    const h = host(modelRule);
    await settledNow(h.call(agentId));
    const slow = gate();
    h.on.classify = async () => { await slow.passed; return 'followed'; };
    void h.raise('turn.complete', { agentId });
    await turns();
    h.on.id = async () => 'next-session';
    slow.open();
    await turns();
    assert.deepEqual(h.verdicts().map((row) => row.sessionId), ['sample-session']);
    const sessions = h.stored.get('sessions');
    assert.ok(sessions['sample-session'].contexts[agentId ? 'agent:a1' : '0'].lastClose);
    assert.equal(sessions['next-session'], undefined);
  }
});

test('a verdict due during a call is filed under the session of that call', async () => {
  const h = host(modelRule.replace(/window: '\d+'/, "window: '1'"));
  await settledNow(h.call('a1'));
  const slow = gate();
  h.on.classify = async () => { await slow.passed; return 'followed'; };
  void h.raise('tool.call', { tool: 'Bash', command: 'ls', agentId: 'a1' });
  await turns();
  h.on.id = async () => 'next-session';
  slow.open();
  await turns();
  assert.deepEqual(h.verdicts().map((row) => row.sessionId), ['sample-session']);
});

test('what a cleared conversation left to judge is filed under its own session', async () => {
  const h = host(modelRule);
  await settledNow(h.call());
  h.on.id = async () => 'next-session';
  h.on.run = async () => ({ exitCode: 0, stdout: JSON.stringify({ ...SCAN, path: '/next.jsonl', identity: '1:2' }), stderr: '' });
  await settledNow(h.raise('turn.complete', {}));
  assert.deepEqual(h.verdicts().map((row) => row.sessionId), ['sample-session']);
  assert.deepEqual(h.stored.get('sessions')['next-session'].contexts['0'].resets, { 'session-changed': 1 });
});

test('a turn end written late never moves the last activity back', async () => {
  const h = host(modelRule);
  await settledNow(h.raise('tool.call', { tool: 'Agent' }));
  const slow = gate();
  h.on.classify = async () => { await slow.passed; return 'followed'; };
  const ended = h.raise('turn.complete', {});
  await turns();
  h.expire();
  await settledNow(ended);
  mock.timers.tick(60_000);
  const later = new Date().toISOString();
  await settledNow(h.raise('tool.call', { tool: 'Agent' }));
  slow.open();
  await turns();
  const session = h.stored.get('sessions')['sample-session'];
  assert.ok(session.contexts['0'].lastClose);
  assert.deepEqual([session.last, session.contexts['0'].last], [later, later]);
});

test('an interruption that cuts the wait of a refusal does not leave the rule refused at every call', async () => {
  const h = host();
  h.on.get = never;
  const stop = new AbortController();
  void h.call('a1', { signal: stop.signal });
  await turns();
  assert.deepEqual(h.waits(), [WAIT]);
  stop.abort();
  h.cutWaits();
  await turns();
  assert.ok(served(await settledNow(h.call('a1'))));
  assert.equal(served(await settledNow(h.call('a1'))), false, 'the retry runs');
});

test('a refusal interrupted during its log line counts nothing', async () => {
  const h = host(modelRule.replace("unconditional: 'true'", "unconditional: 'true'\n      before-first-act: 'true'"));
  const line = gate(), stop = new AbortController();
  h.on.log = async () => { await line.passed; };
  void h.call('a1', { signal: stop.signal });
  await turns();
  stop.abort();
  line.open();
  await turns();
  assert.equal(h.stored.get('served'), undefined);
  await settledNow(h.raise('turn.complete', { agentId: 'a1' }));
  assert.deepEqual(h.verdicts(), [], 'no window was opened');
});

test('a refusal interrupted during its bookkeeping leaves no window to judge', async () => {
  const h = host(modelRule.replace("unconditional: 'true'", "unconditional: 'true'\n      before-first-act: 'true'"));
  const slow = gate(), stop = new AbortController();
  h.on.get = async (name) => { await slow.passed; return structuredClone(h.stored.get(name)); };
  void h.call('a1', { signal: stop.signal });
  await turns();
  stop.abort();
  slow.open();
  await turns();
  await settledNow(h.raise('turn.complete', { agentId: 'a1' }));
  assert.deepEqual(h.verdicts(), []);
});

test('once late bookkeeping is done, the next calls wait for their own again', async () => {
  const h = host();
  const slow = gate();
  h.on.get = async (name) => { await slow.passed; return structuredClone(h.stored.get(name)); };
  const first = h.call('a1');
  await turns();
  h.expire();
  await settledNow(first);
  slow.open();
  await turns();
  h.on.get = never;
  void h.call('a2');
  await turns();
  assert.deepEqual(h.waits(), [WAIT]);
});

test('a turn end written late is filed under its own conversation and time', async () => {
  const h = host(modelRule);
  await settledNow(h.raise('tool.call', { tool: 'Agent' }));
  const slow = gate();
  h.on.get = async (name) => { await slow.passed; return structuredClone(h.stored.get(name)); };
  const ended = h.raise('turn.complete', {});
  await turns();
  h.expire();
  await settledNow(ended);
  const endedAt = new Date().toISOString();
  mock.timers.tick(60_000);
  h.on.messages = async () => [];
  void h.raise('prompt.context', {});
  await turns();
  slow.open();
  await turns();
  const { contexts } = h.stored.get('sessions')['sample-session'];
  assert.equal(contexts['0'].lastClose?.at, endedAt);
  assert.equal(contexts['1']?.lastClose, undefined);
});

test('a call interrupted while it reads the rules itself, beside a first load that is stuck, leaves nothing behind', async () => {
  const h = host();
  const stop = new AbortController();
  const held = [];
  h.on.list = (dir) => (dir === DIR ? new Promise((_, reject) => { held.push(reject); }) : []);
  void h.call('a1');
  await turns();
  const beside = h.call('a1', { signal: stop.signal });
  await turns();
  h.expire();
  await turns();
  assert.equal(held.length, 2, 'the second call reads the rules itself');
  h.on = {};
  stop.abort();
  held[1](new Error('aborted'));
  await settledNow(beside);
  assert.ok(served(await settledNow(h.call('a1'))));
});
