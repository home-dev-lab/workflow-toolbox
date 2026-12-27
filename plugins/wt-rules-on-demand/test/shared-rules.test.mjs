import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
// The engine reads the clock at import and on every call: a frozen synthetic instant replaces the real one.
const FROZEN_NOW = 1800000000000;
mock.timers.enable({ apis: ['Date'], now: FROZEN_NOW });
const { register, resetForSelftest } = await import('../hooks/hooks.js');
const { nextTurn } = await import('./compaction-clock.mjs');
mock.timers.reset();
beforeEach(() => mock.timers.enable({ apis: ['Date'], now: FROZEN_NOW }));
afterEach(() => mock.timers.reset());

const JOIN_MS = 4_000;
const USER = '/sample-config/rules-on-demand';
const USER_STATIC = '/sample-config/rules';
const PROJECT = '/sample-project/.claude/rules-on-demand';
const ruleText = (body, tool = 'Agent') => `---\non-demand:\n  triggers:\n    - kind: 'tool'\n      tool: '^${tool}$'\n      unconditional: 'true'\n      before-first-act: 'true'\n  compliance:\n    kind: 'none'\n    reason: 'no mechanical check'\n---\n${body}\n`;
const EIGHT = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8'];
const turns = async (count = 200) => { for (let i = 0; i < count; i++) await nextTurn(); };
const gate = () => { let open; const passed = new Promise((resolve) => { open = resolve; }); return { passed, open }; };

// Files in memory, each with its own modification time; `before(op, path, agent)` runs ahead of every file call.
class Files {
  constructor(texts) { this.time = 1_700_000_000_000; this.tree = new Map(); for (const [path, text] of Object.entries(texts)) this.set(path, text); }
  set(path, text, more = {}) { this.tree.set(path, { text, mtimeMs: ++this.time, ctimeMs: this.time, ino: this.time, ...more }); }
  delete(path) { this.tree.delete(path); }
  isDir(path) { return [...this.tree.keys()].some((file) => file.startsWith(`${path}/`)); }
  missing(op, path) { return new Error(`${op} ${path} failed: ENOENT`); }
  entry(path) {
    const file = this.tree.get(path);
    if (!file) return this.isDir(path) ? { kind: 'dir', size: 0, mtimeMs: 0 } : null;
    if (file.link) return { kind: 'other', isLink: true, size: 0, mtimeMs: 0 };
    return { kind: 'file', size: file.text.length, mtimeMs: file.mtimeMs, ctimeMs: file.ctimeMs, ino: file.ino };
  }
  target(path) { const file = this.tree.get(path); return file?.link ?? path; }
  list(dir) {
    if (!this.isDir(dir)) throw this.missing('list', dir);
    const names = new Set([...this.tree.keys()].filter((file) => file.startsWith(`${dir}/`)).map((file) => file.slice(dir.length + 1).split('/')[0]));
    return [...names].map((name) => ({ name, isLink: false, ...this.entry(`${dir}/${name}`) }));
  }
  stat(path) {
    const info = this.entry(this.target(path));
    if (!info) throw this.missing('stat', path);
    return { ...info, isLink: false, realPath: this.target(path) };
  }
  read(path) {
    const file = this.tree.get(this.target(path));
    if (!file) throw this.missing('read', path);
    return file.text;
  }
}

// `ids`: which calls give a change time and a file id. The host of today gives them in none.
function host(texts, { config = '/sample-config', times = true, ids = [], sessionRoot = true, clock = true } = {}) {
  resetForSelftest();
  const handlers = new Map();
  register((event, handler) => handlers.set(event, handler), { enabled: true });
  const files = new Files(texts);
  const h = { files, reads: [], listed: [], logs: [], sleeps: [], before: async () => {}, logLine: async (line) => { h.logs.push(line); } };
  const stored = new Map();
  const given = (op) => ({ mtimeMs, ctimeMs, ino, ...info }) => ({ ...info, ...(times && { mtimeMs }), ...(ids.includes(op) && { ctimeMs, ino }) });
  // One `$` per invocation, as in the real host: `agent` and `root` belong to the caller.
  const handle = (agent, root, profile) => ({
    env: { get: async (name) => ({ CLAUDE_CONFIG_DIR: profile, HOME: '/sample-home' })[name] },
    fs: {
      list: async (dir) => { h.listed.push(dir); await h.before('list', dir, agent); return files.list(dir).map(given('list')); },
      stat: async (path) => { await h.before('stat', path, agent); return given('stat')(files.stat(path)); },
      read: async (path) => { h.reads.push(path); await h.before('read', path, agent); const text = files.read(path); await h.after?.('read', path, agent); return text; },
    },
    clock: { now: async () => Date.now(), sleep: (ms, { signal } = {}) => {
      if (!clock) return Promise.reject(new Error('no clock'));
      if (ms === 0) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const wait = { ms, resolve };
        h.sleeps.push(wait);
        signal?.addEventListener('abort', () => { h.sleeps.splice(h.sleeps.indexOf(wait), 1); reject(new Error('aborted')); });
      });
    } },
    ui: { log: (line) => h.logLine(line) },
    store: { get: async (name) => stored.get(name), set: async (name, value) => stored.set(name, value) },
    session: { id: async () => 'sample-session', messages: async () => [], repo: async () => null, root: async () => (sessionRoot ? root : null) },
  });
  h.call = (agentId, { root = '/sample-project', profile = config, tool = 'Agent' } = {}) =>
    handlers.get('tool.call')(handle(agentId, root, profile), { tool, agentId, cwd: root }, async () => ({}));
  // Every wait on another call's work ends now.
  h.expireJoins = () => {
    const due = h.sleeps.filter(({ ms }) => ms === JOIN_MS);
    for (const wait of due) wait.resolve();
    return due.length;
  };
  h.expireFirstJoin = () => h.sleeps.find(({ ms }) => ms === JOIN_MS).resolve();
  h.readsOf = (path) => h.reads.filter((read) => read === path).length;
  return h;
}
const served = (result) => [...String(result?.deny ?? '').matchAll(/<rule name="([^"]+)">/g)].map((match) => match[1]);
const SET = { [`${USER}/u.md`]: ruleText('User rule.'), [`${PROJECT}/p.md`]: ruleText('Project rule.'), [`${PROJECT}/q.md`]: ruleText('Second project rule.') };

test('eight agents arriving together read each rule file once and get the same rules', async () => {
  const h = host(SET);
  const results = await Promise.all(EIGHT.map((agent) => h.call(agent)));
  for (const result of results) assert.deepEqual(served(result), ['u.md', 'p.md', 'q.md']);
  assert.equal(new Set(results.map(({ deny }) => deny)).size, 1, 'one text for all');
  for (const path of Object.keys(SET)) assert.equal(h.readsOf(path), 1, path);
});

test('an agent that starts later reads no rule file again', async () => {
  const h = host(SET);
  const first = await h.call('a1');
  h.reads.length = 0;
  assert.equal((await h.call('a2')).deny, first.deny);
  assert.deepEqual(h.reads.filter((path) => path.endsWith('.md')), []);
});

test('an edit reaches the agent that starts after it, and not the one already running', async () => {
  const h = host(SET);
  await h.call('a1');
  h.files.set(`${PROJECT}/p.md`, ruleText('Edited rule.'));
  assert.match((await h.call('a2')).deny, /Edited rule\./);
  const scans = h.listed.length;
  assert.equal((await h.call('a1'))?.deny, undefined, 'a running agent keeps the set it was served');
  assert.equal(h.listed.length, scans);
});

test('an edit that keeps size and time is not seen until the file is touched', async () => {
  const h = host(SET);
  const path = `${PROJECT}/p.md`;
  await h.call('a1');
  const text = ruleText('project rule.');
  assert.equal(text.length, SET[path].length);
  h.files.tree.get(path).text = text;
  assert.match((await h.call('a2')).deny, /Project rule\./, 'the documented limit');
  h.files.set(path, text);
  assert.match((await h.call('a3')).deny, /project rule\./);
});

for (const [name, change] of [['change time', { ctimeMs: 1 }], ['file id', { ino: 1 }]])
  test(`an edit that keeps size and time is seen by its ${name} where the host gives one`, async () => {
    const h = host(SET, { ids: ['list', 'stat'] });
    const path = `${PROJECT}/p.md`;
    await h.call('a1');
    await h.call('a2');
    assert.equal(h.readsOf(path), 1, 'one reading while nothing changes');
    Object.assign(h.files.tree.get(path), { text: ruleText('Project tule.'), ...change });
    assert.match((await h.call('a3')).deny, /Project tule\./);
  });

test('a host that gives a change time and a file id in one call only still shares the reading', async () => {
  for (const op of ['list', 'stat']) {
    const h = host(SET, { ids: [op] });
    await h.call('a1');
    await h.call('a2');
    assert.equal(h.readsOf(`${PROJECT}/p.md`), 1, op);
  }
});

test('an added, removed or renamed rule and a new or edited static twin reach the next agent', async () => {
  const h = host(SET);
  assert.deepEqual(served(await h.call('a1')), ['u.md', 'p.md', 'q.md']);
  h.files.set(`${PROJECT}/r.md`, ruleText('Added.'));
  assert.deepEqual(served(await h.call('a2')), ['u.md', 'p.md', 'q.md', 'r.md']);
  h.files.delete(`${PROJECT}/r.md`);
  assert.deepEqual(served(await h.call('a3')), ['u.md', 'p.md', 'q.md']);
  h.files.delete(`${USER}/u.md`);
  h.files.set(`${USER}/v.md`, ruleText('User rule.'));
  assert.deepEqual(served(await h.call('a4')), ['v.md', 'p.md', 'q.md']);
  h.files.set(`${USER_STATIC}/p.md`, 'Project rule.\n');
  assert.deepEqual(served(await h.call('a5')), ['v.md', 'q.md'], 'a rule already loaded statically is not served');
  h.files.set(`${USER_STATIC}/p.md`, 'Another rule.\n');
  assert.deepEqual(served(await h.call('a6')), ['v.md', 'p.md', 'q.md']);
});

test('a linked rule is read again when its target changes, or when it leads to another file of the same size and time', async () => {
  const h = host(SET);
  h.files.set('/sample-shared/one.md', ruleText('Linked one.'));
  h.files.set('/sample-shared/two.md', ruleText('Linked two.'));
  h.files.tree.get('/sample-shared/two.md').mtimeMs = h.files.tree.get('/sample-shared/one.md').mtimeMs;
  h.files.set(`${PROJECT}/p.md`, '', { link: '/sample-shared/one.md' });
  assert.match((await h.call('a1')).deny, /Linked one\./);
  h.files.set(`${PROJECT}/p.md`, '', { link: '/sample-shared/two.md' });
  assert.match((await h.call('a2')).deny, /Linked two\./);
  h.files.set('/sample-shared/two.md', ruleText('Linked edited.'));
  assert.match((await h.call('a3')).deny, /Linked edited\./);
});

test('an agent that starts after an edit made while another one is reading gets the edited rule', async () => {
  const h = host(SET);
  const held = gate();
  let holding = false;
  // The first agent has read the old text of p.md and is held before it can finish.
  h.after = async (op, path, agent) => { if (agent === 'a1' && path === `${PROJECT}/p.md`) { holding = true; await held.passed; } };
  const first = h.call('a1');
  await turns();
  assert.ok(holding);
  h.files.set(`${PROJECT}/p.md`, ruleText('Edited rule.'));
  assert.match((await h.call('a2')).deny, /Edited rule\./);
  held.open();
  assert.match((await first).deny, /Project rule\./);
  assert.match((await h.call('a3')).deny, /Edited rule\./, 'the older reading, settled last, replaces nothing');
});

test('a text read after an edit is never kept for the version listed before it', async () => {
  const h = host(SET);
  const path = `${PROJECT}/p.md`;
  const old = { ...h.files.tree.get(path) };
  h.before = async (op, file) => { if (op === 'stat' && file === path) h.files.set(path, ruleText('Passing edit.')); };
  assert.match((await h.call('a1')).deny, /Passing edit\./);
  h.before = async () => {};
  h.files.tree.set(path, old);
  assert.match((await h.call('a2')).deny, /Project rule\./);
});

test('a text edited between its check and its read is never kept for the version listed before it', async () => {
  const h = host(SET);
  const path = `${PROJECT}/p.md`;
  const old = { ...h.files.tree.get(path) };
  h.before = async (op, file) => { if (op === 'read' && file === path) h.files.set(path, ruleText('Passing edit.')); };
  assert.match((await h.call('a1')).deny, /Passing edit\./, 'it serves the call that read it');
  h.before = async () => {};
  h.files.tree.set(path, old);
  assert.match((await h.call('a2')).deny, /Project rule\./);
});

test('a static twin edited before its read never removes the rule for the agents after it', async () => {
  const twin = `${USER_STATIC}/p.md`;
  const h = host({ ...SET, [twin]: 'Another rule.\n' });
  const old = { ...h.files.tree.get(twin) };
  h.before = async (op, file) => { if (op === 'read' && file === twin) h.files.set(twin, 'Project rule.\n'); };
  assert.deepEqual(served(await h.call('a1')), ['u.md', 'q.md']);
  h.before = async () => {};
  h.files.tree.set(twin, old);
  assert.deepEqual(served(await h.call('a2')), ['u.md', 'p.md', 'q.md']);
});

test('a rule removed just after its read still serves the call that read it', async () => {
  const h = host(SET);
  const path = `${PROJECT}/p.md`;
  h.after = async (op, file) => { if (file === path) h.files.delete(path); };
  assert.deepEqual(served(await h.call('a1')), ['u.md', 'p.md', 'q.md']);
});

for (const [name, op, path] of [
  ['a rule', 'read', `${PROJECT}/p.md`], ['the state of a rule', 'stat', `${PROJECT}/p.md`], ['the rule directory', 'list', PROJECT],
]) test(`${name} that cannot be read is missing now and read again by the next agent`, async () => {
  const h = host(SET);
  h.before = async (asked, file) => { if (asked === op && file === path) throw new Error(`${op} ${file} failed: EIO`); };
  const together = await Promise.all(EIGHT.map((agent) => h.call(agent)));
  for (const result of together) { assert.ok(!served(result).includes('p.md')); assert.ok(served(result).includes('u.md')); }
  if (op !== 'list') assert.ok(h.logs.some((line) => line.includes(`skipped ${path}`)), h.logs.join('\n'));
  h.before = async () => {};
  assert.deepEqual(served(await h.call('late')), ['u.md', 'p.md', 'q.md']);
});

test('a shadowed copy that cannot be read is compared again for the next agent', async () => {
  const h = host({ ...SET, [`${USER}/p.md`]: ruleText('Outer.') });
  h.before = async (op, path) => { if (op === 'read' && path === `${USER}/p.md`) throw new Error('read failed: EIO'); };
  await h.call('a1');
  assert.ok(!h.logs.some((line) => line.includes('shadowed:')));
  h.before = async () => {};
  await h.call('a2');
  assert.ok(h.logs.some((line) => line.includes('shadowed:')), h.logs.join('\n'));
});

for (const [twin, body, later] of [['different', 'Another rule.\n', ['u.md', 'p.md', 'q.md']], ['identical', 'Second project rule.\n', ['u.md', 'p.md']]]) {
  test(`a ${twin} static twin that cannot be read is compared again for the next agent`, async () => {
    const h = host({ ...SET, [`${USER_STATIC}/q.md`]: body });
    h.before = async (op, path) => { if (op === 'read' && path === `${USER_STATIC}/q.md`) throw new Error('read failed: EIO'); };
    await h.call('a1');
    h.before = async () => {};
    assert.deepEqual(served(await h.call('a2')), later);
  });
}

test('a log line that fails never removes a rule for the agents after it', async () => {
  const h = host({ ...SET, [`${USER_STATIC}/p.md`]: 'Another rule.\n' });
  const log = h.logLine;
  h.logLine = async (line) => {
    if (line.includes('same name')) throw new Error('log unavailable');
    return log(line);
  };
  await h.call('a1');
  h.logLine = log;
  assert.deepEqual(served(await h.call('a2')), ['u.md', 'p.md', 'q.md']);
});

test('a rule refused for its content is read once, and again after it is repaired', async () => {
  const h = host({ ...SET, [`${PROJECT}/bad.md`]: '---\non-demand: [\n---\nBroken.\n', [`${PROJECT}/big.md`]: ruleText('x'.repeat(2_000_000)) });
  assert.deepEqual(served(await h.call('a1')), ['u.md', 'p.md', 'q.md']);
  h.reads.length = 0;
  assert.deepEqual(served(await h.call('a2')), ['u.md', 'p.md', 'q.md']);
  assert.deepEqual(h.reads.filter((path) => path.endsWith('.md')), []);
  h.files.set(`${PROJECT}/bad.md`, ruleText('Repaired.'));
  assert.ok(served(await h.call('a3')).includes('bad.md'));
});

test('two projects and two profiles in one process each get their own rules', async () => {
  const other = '/sample-other/.claude/rules-on-demand', work = '/sample-work/rules-on-demand';
  const h = host({ ...SET, [`${other}/p.md`]: ruleText('Other project.'), [`${work}/u.md`]: ruleText('Work profile.') });
  const cases = [
    [{}, /User rule\.[^]*Project rule\./, /Other project|Work profile/],
    [{ root: '/sample-other' }, /User rule\.[^]*Other project\./, /Second project|Work profile/],
    [{ profile: '/sample-work' }, /Work profile\.[^]*Project rule\./, /User rule|Other project/],
    [{ root: '/sample-other', profile: '/sample-work' }, /Work profile\.[^]*Other project\./, /User rule|Second project/],
  ];
  for (const round of ['together', 'later']) {
    const results = await Promise.all(cases.map(([options], index) => h.call(`${round}-${index}`, options)));
    results.forEach(({ deny }, index) => { assert.match(deny, cases[index][1]); assert.doesNotMatch(deny, cases[index][2]); });
  }
});

// The first agent's file calls never answer from `stuckOn` on: its hook was interrupted.
async function interrupted(h, stuckOn) {
  h.before = (op, path, agent) => (agent === 'a1' && op === 'read' && path === stuckOn ? new Promise(() => {}) : Promise.resolve());
  void h.call('a1');
  await turns();
}
test('an agent waiting for a reading that never ends reads for itself after one bounded wait', async () => {
  const h = host(SET);
  await interrupted(h, `${PROJECT}/p.md`);
  const waiting = [h.call('a2'), h.call('a3')];
  await turns();
  assert.equal(h.expireJoins(), 2);
  for (const result of await Promise.all(waiting)) assert.deepEqual(served(result), ['u.md', 'p.md', 'q.md']);
  h.reads.length = 0;
  await h.call('a4');
  assert.equal(h.readsOf(`${PROJECT}/p.md`), 0);
  assert.equal(h.sleeps.filter(({ ms }) => ms === JOIN_MS).length, 0, 'the dead reading costs one wait, not one per agent');
});

test('parallel first calls of one agent wait once for its own first load, then each gets the rules', async () => {
  const h = host(SET);
  await interrupted(h, `${PROJECT}/p.md`);
  h.before = async () => {};
  const second = h.call('a1'), third = h.call('a1');
  await turns();
  assert.equal(h.expireJoins(), 2);
  await turns();
  assert.equal(h.sleeps.filter(({ ms }) => ms === JOIN_MS).length, 0, 'no second wait');
  const results = await Promise.all([second, third]);
  for (const result of results) assert.ok(result.deny, 'no call passes without its rules');
  const all = results.flatMap(served);
  assert.deepEqual([...new Set(all)].sort(), ['p.md', 'q.md', 'u.md']);
});

test('a call whose wait ends after another call published takes that set and loads nothing', async () => {
  const h = host(SET);
  await interrupted(h, `${PROJECT}/p.md`);
  h.before = async () => {};
  const second = h.call('a1'), third = h.call('a1');
  await turns();
  h.expireFirstJoin();
  await second;
  h.files.set(`${PROJECT}/p.md`, ruleText('Edited rule.'));
  const scans = h.listed.length;
  h.expireFirstJoin();
  assert.doesNotMatch((await third)?.deny ?? '', /Edited rule/);
  assert.equal(h.listed.length, scans, 'a running agent keeps its set');
});

test('a slow first load that ends well replaces the poorer set of a call that stopped waiting', async () => {
  const path = `${PROJECT}/p.md`;
  const h = host({ [path]: ruleText('Project rule.', 'Bash') });
  const slow = gate();
  let reads = 0;
  h.before = async (op, file) => {
    if (op !== 'read' || file !== path) return;
    if (++reads === 1) await slow.passed;
    else throw new Error('read failed: EIO');
  };
  const first = h.call('a1');
  await turns();
  const second = h.call('a1');
  await turns();
  h.expireFirstJoin();
  await second;
  slow.open();
  await first;
  assert.deepEqual(served(await h.call('a1', { tool: 'Bash' })), ['p.md']);
});

test('a call that read every rule never takes the poorer set of a call whose read failed', async () => {
  const path = `${PROJECT}/p.md`;
  const h = host({ [path]: ruleText('Project rule.', 'Bash') });
  const own = gate();
  let reads = 0;
  h.before = async (op, file) => {
    if (op !== 'read' || file !== path) return;
    reads += 1;
    if (reads === 1) await new Promise(() => {});
    if (reads === 2) throw new Error('read failed: EIO');
    await own.passed;
  };
  void h.call('a1');
  await turns();
  const failing = h.call('a1'), reading = h.call('a1', { tool: 'Bash' });
  await turns();
  h.expireJoins();
  await failing;
  own.open();
  assert.deepEqual(served(await reading), ['p.md']);
  assert.equal((await h.call('a1', { tool: 'Bash' }))?.deny, undefined, 'its set is the one the agent keeps');
});

test('the first complete set of an agent stays when a slower load ends after an edit', async () => {
  const path = `${PROJECT}/q.md`;
  const h = host({ [`${PROJECT}/p.md`]: ruleText('Project rule.', 'Bash'), [path]: ruleText('First text.', 'Read') });
  const slow = gate();
  let reads = 0;
  h.before = async (op, file) => { if (op === 'read' && file === path && ++reads === 1) await slow.passed; };
  const first = h.call('a1', { tool: 'Grep' });
  await turns();
  const second = h.call('a1', { tool: 'Bash' });
  await turns();
  h.expireFirstJoin();
  assert.deepEqual(served(await second), ['p.md']);
  h.files.set(path, ruleText('Edited text.', 'Grep'));
  slow.open();
  assert.equal((await first)?.deny, undefined, 'the slow call uses the set the agent already has');
  assert.equal((await h.call('a1', { tool: 'Grep' }))?.deny, undefined);
  assert.match((await h.call('a1', { tool: 'Read' })).deny, /First text\./);
});

test('a call that arrives after another one stopped waiting for the first load joins the live reading, not that load', async () => {
  const path = `${PROJECT}/p.md`;
  const h = host(SET);
  await interrupted(h, path);
  const own = gate();
  let reads = 0;
  h.before = async (op, file) => { if (op === 'read' && file === path && ++reads === 1) await own.passed; };
  const second = h.call('a1');
  await turns();
  h.expireFirstJoin();
  await turns();
  const third = h.call('a1');
  await turns();
  assert.equal(reads, 1, 'the reading of the second call serves the third');
  own.open();
  const all = (await Promise.all([second, third])).flatMap(served);
  assert.deepEqual([...new Set(all)].sort(), ['p.md', 'q.md', 'u.md']);
});

test('without a clock no agent waits for the reading of another', async () => {
  const h = host(SET, { clock: false });
  await interrupted(h, `${PROJECT}/p.md`);
  assert.deepEqual(served(await h.call('a2')), ['u.md', 'p.md', 'q.md']);
});

test('a load for a directory the agent has left does not replace the set of the current one', async () => {
  const other = '/sample-other/.claude/rules-on-demand';
  const h = host({ ...SET, [`${other}/o.md`]: ruleText('Other project.') }, { sessionRoot: false });
  await h.call('a1');
  h.before = (op, path) => (op === 'read' && path === `${other}/o.md` ? new Promise(() => {}) : Promise.resolve());
  void h.call('a1', { root: '/sample-other' });
  await turns();
  h.before = async () => {};
  const joined = h.call('a1', { root: '/sample-other' });
  await turns();
  await h.call('a1');
  h.expireFirstJoin();
  assert.ok(served(await joined).includes('o.md'));
  const scans = h.listed.length;
  await h.call('a1');
  assert.equal(h.listed.length, scans, 'the current set is still in place');
});

test('a reading that fails for its starter is not handed to the agents waiting for it', async () => {
  const h = host(SET);
  const held = gate();
  h.before = async (op, path, agent) => { if (agent === 'a1' && op === 'read' && path === `${PROJECT}/p.md`) { await held.passed; throw new Error('interrupted'); } };
  const first = h.call('a1');
  await turns();
  const second = h.call('a2');
  await turns();
  held.open();
  assert.deepEqual(served(await second), ['u.md', 'p.md', 'q.md']);
  assert.deepEqual(served(await first), ['u.md', 'q.md']);
});

test('a host that gives no file times shares nothing and still serves every rule', async () => {
  const h = host(SET, { times: false });
  for (const agent of ['a1', 'a2']) assert.deepEqual(served(await h.call(agent)), ['u.md', 'p.md', 'q.md']);
  assert.equal(h.readsOf(`${PROJECT}/p.md`), 2);
});

test('version-control directories under a rules directory are not walked', async () => {
  const names = ['.git', '.hg', '.svn', '.jj', '.bzr', '.sl'];
  const h = host({ ...SET, [`${USER_STATIC}/sub/p.md`]: 'Project rule.\n', ...Object.fromEntries(names.map((name) => [`${USER_STATIC}/${name}/objects/x`, 'x'])) });
  assert.deepEqual(served(await h.call('a1')), ['u.md', 'q.md'], 'an ordinary subdirectory still counts');
  assert.deepEqual(h.listed.filter((dir) => names.some((name) => dir.includes(`/${name}`))), []);
});

test('at most eight rule sets are kept, the least recently used leaves first', async () => {
  const roots = Array.from({ length: 9 }, (_, index) => `/sample-${index}`);
  const h = host(Object.fromEntries(roots.map((root) => [`${root}/.claude/rules-on-demand/r.md`, ruleText(root)])));
  const readsFor = async (agent, root) => { h.reads.length = 0; await h.call(agent, { root }); return h.readsOf(`${root}/.claude/rules-on-demand/r.md`); };
  for (const [index, root] of roots.slice(0, 8).entries()) assert.equal(await readsFor(`x${index}`, root), 1);
  assert.equal(await readsFor('y0', roots[0]), 0);
  assert.equal(await readsFor('y8', roots[8]), 1);
  assert.equal(await readsFor('z0', roots[0]), 0);
  assert.equal(await readsFor('z1', roots[1]), 1);
});
