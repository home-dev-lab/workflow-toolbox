// A host-faithful plugin store and a real-filesystem `$` for hook tests that must see the store limit and the archives.
// The host contract (`$.store.set`): "Rejects ... a store over 4 MiB of JSON text in all"; measured on the real store
// as the length of the compact JSON text of the WHOLE store object, with the message shape below.
import { mkdir, mkdtemp, readFile, readdir, rm, stat, lstat, realpath, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { register, resetForSelftest } from '../hooks/hooks.js';
import { measureInputs } from '../scripts/quality-check.mjs';

export const HOST_STORE_LIMIT = 4_194_304;
export const HOST_FILE_LIMIT = 4 * 1024 * 1024;
const copy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

export function hostStore(initial = {}, { limit = HOST_STORE_LIMIT, refuse = () => null } = {}) {
  const map = new Map(Object.entries(initial));
  let refusals = 0;
  const textOf = (entries) => JSON.stringify(Object.fromEntries(entries));
  const api = {
    get: async (key) => copy(map.get(key)),
    set: async (key, value) => {
      const refusal = refuse(key, value);
      if (refusal) throw new Error(refusal);
      const next = new Map(map);
      next.set(key, copy(value));
      const size = textOf(next).length;
      if (size > limit) refusals++;
      if (size > limit) throw new Error(`the store would be ${size} characters, over the ${limit} limit`);
      map.set(key, copy(value));
    },
    delete: async (key) => { map.delete(key); },
    keys: async () => [...map.keys()],
  };
  return { map, api, size: () => textOf(map).length, snapshot: () => Object.fromEntries(map), refusals: () => refusals };
}

// The Function Hooks `$.fs` surface over the real filesystem: what an archive write leaves is what a reader reads.
const hostFsSurface = JSON.parse(await readFile(new URL('./fixtures/host-fs-surface.json', import.meta.url), 'utf8')).fs;
const fsOperations = {
  read: async (path) => readFile(path, 'utf8'),
  // The host contract (index.d.ts, `$.fs`): "A read or write over 4 MiB rejects".
  write: async (path, text) => {
    if (Buffer.byteLength(String(text)) > HOST_FILE_LIMIT) throw new Error(`write of ${Buffer.byteLength(String(text))} bytes is over 4 MiB`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  },
  exists: async (path) => lstat(path).then(() => true, () => false),
  list: async (path) => Promise.all((await readdir(path, { withFileTypes: true })).map(async (entry) => {
    const kind = entry.isFile() ? 'file' : entry.isDirectory() ? 'dir' : 'other';
    // Measured (host-fs-surface.json `list`): only a file has its size and its time; every other entry has 0 for both.
    const { size, mtimeMs } = kind === 'file' ? await stat(join(path, entry.name)) : { size: 0, mtimeMs: 0 };
    return { name: entry.name, kind, isLink: entry.isSymbolicLink(), size, mtimeMs };
  })),
  stat: async (path, options) => {
    const info = await stat(path);
    return { kind: info.isFile() ? 'file' : info.isDirectory() ? 'dir' : 'other', size: info.size, mtimeMs: info.mtimeMs,
      isLink: (await lstat(path)).isSymbolicLink(), ...(options?.resolve ? { realPath: await realpath(path) } : {}) };
  },
  ancestors: async (path) => {
    const paths = [];
    for (let parent = dirname(path); ; parent = dirname(parent)) {
      paths.push(parent);
      if (dirname(parent) === parent) return paths;
    }
  },
};

// The hook runs work in the background without awaiting it (hooks.js trackedEvent dispatches its flight-recorder writes,
// scheduleFlights its harvest), so a call can return while a write into the sandbox is still running or still to come.
// Every host call the fixture hands the hook ($.fs, $.store, $.ui, $.session, $.env, $.model) is tracked, so a sandbox
// is removed only once the hook waits on nothing: the hooks set no timers, so a continuation is always chained on a
// tracked host call or on a microtask. Outside this reach: a test that holds its own `next` open or aborts a call owns
// that continuation and must settle it before the test ends.
const pendingHostOps = new Set();
export function trackHostOp(promise) {
  pendingHostOps.add(promise);
  const forget = () => { pendingHostOps.delete(promise); };
  promise.then(forget, forget);
  // Track the original, but leave the caller's rejection unhandled unless the caller handles it.
  return promise.then((value) => value);
}

const tracked = (call) => (...args) => {
  const result = call(...args);
  return result && typeof result.then === 'function' ? trackHostOp(Promise.resolve(result)) : result;
};
// The same members, each call tracked; a non-function member is kept as it is.
const trackedMembers = (surface) => Object.fromEntries(Object.entries(surface).map(([name, member]) =>
  [name, typeof member === 'function' ? tracked(member) : member]));

const SETTLE_LIMIT_MS = 10_000;
// Plan-clock mocks must never disable the teardown's total bound on churning host calls.
const teardownNow = performance.now.bind(performance);
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
const expiry = (ms) => {
  let timer;
  const promise = new Promise((resolve) => { timer = setTimeout(resolve, ms); });
  return { promise, cancel: () => clearTimeout(timer) };
};

function abandonHostOps(limitMs) {
  const abandoned = [...pendingHostOps];
  // A forgotten call can still resume and touch its sandbox; abandoning it avoids poisoning later teardowns.
  for (const promise of abandoned) pendingHostOps.delete(promise);
  throw new Error(`${abandoned.length} host call(s) still pending after ${limitMs} ms`);
}

// The teardown's own clock: the monotonic clock bound at load and a real timer. A case may hand in another one.
const teardownClock = Object.freeze({ now: teardownNow, expiry });

// Waits until a full event-loop turn passes with no host call pending: a call chained after another one starts in the
// microtasks of the first one's settlement, so it is visible by the next turn. A call that never settles fails the
// teardown after SETTLE_LIMIT_MS of the monotonic clock instead of hanging it.
export async function settleHostOps(limitMs = SETTLE_LIMIT_MS, clock = teardownClock) {
  const deadline = clock.now() + limitMs;
  for (await nextTurn(); pendingHostOps.size > 0; await nextTurn()) {
    if (clock.now() >= deadline) abandonHostOps(limitMs);
    const remaining = deadline - clock.now();
    const timeout = clock.expiry(Math.max(0, remaining));
    try {
      const settled = await Promise.race([Promise.allSettled([...pendingHostOps]).then(() => true), timeout.promise.then(() => false)]);
      if (!settled) abandonHostOps(limitMs);
    } finally { timeout.cancel(); }
  }
}

// Same retry policy as plugin/bin/lib/suite-lock.mjs: Windows EPERM/EBUSY can outlive our own writers.
export const SANDBOX_REMOVE_OPTIONS = { recursive: true, force: true, maxRetries: 10, retryDelay: 20 };

// Removes a sandbox once every host call has settled; a teardown that times out still removes it, then fails.
export async function removeSandbox(root, { limitMs = SETTLE_LIMIT_MS, beforeDrain, beforeRemove, remove = rm, clock } = {}) {
  try { beforeDrain?.(); await settleHostOps(limitMs, clock); }
  finally { beforeRemove?.(); await remove(root, SANDBOX_REMOVE_OPTIONS); }
}

// A fresh sandbox directory, removed after the test once the hook's background writes have settled.
export async function sandboxRoot(t, prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => removeSandbox(root));
  return root;
}

// Only the recorded members exist; any other member reads as undefined, as on the host, so calling it is a TypeError.
export const realFs = Object.freeze(Object.fromEntries(hostFsSurface.map((name) => {
  const operation = fsOperations[name];
  if (typeof operation !== 'function') throw new Error(`missing fake for host fs member ${name}`);
  return [name, (...args) => trackHostOp(operation(...args))];
})));

export const bashRule = `---\non-demand:\n  triggers:\n    - kind: 'bash'\n      regex: 'git push'\n  compliance:\n    kind: 'bash-command'\n    window: '2'\n    on-close: 'not applicable'\n    act-regex: 'git push'\n    require-regex: 'origin'\n---\nCheck destination.\n`;

// A trigger clock that jumps past the regex call budget's 2 s deadline on every read: the budget is exhausted at its
// first check, before any scanning. Tests that only need an exhausted-budget trigger error get one in microseconds
// instead of running the 64M-step scan (~0.4 s per call) to reach the same error.
export const exhaustedBudgetClock = () => { let t = 0; return () => (t += 5000); };

// One registered hook over a real config dir and project, with the given store. `triggerClock` is passed to register as
// the regex budget's clock (default: the real Date.now). `messages` is `$.session.messages`: called with `{ as: 'api' }` (and
// `agentId` for a sub-agent) it answers the conversation the next request is built from. `usage`, when given, is
// `$.session.usage`; absent, the fixture has no such capability, as an older host. `clock`, when given, is `$.clock`;
// absent, the host has no clock, so a host read has no deadline. `processRun` is `$.process.run`; absent, the host has
// no such noun, as an older one.
export async function hookFixture(root, store, { sessionId = 'sample-session', fs = realFs, hooks = { register, resetForSelftest }, triggerClock, messages = async () => [], usage, log, clock, processRun } = {}) {
  const config = join(root, 'config'), project = join(root, 'project');
  await mkdir(join(config, 'rules-on-demand'), { recursive: true });
  await mkdir(project, { recursive: true });
  await writeFile(join(config, 'rules-on-demand', 'sample.md'), bashRule);
  await writeFile(join(config, 'rules-on-demand-ledger.jsonl'), `${JSON.stringify({ action: 'migrate', rule: 'sample.md', time: '2020-01-01T00:00:00.000Z' })}\n`);
  hooks.resetForSelftest();
  const handlers = new Map();
  hooks.register((event, handler) => handlers.set(event, handler), { enabled: true }, triggerClock);
  const logs = [];
  // `log`, when given, also receives each $.ui.log line (a test can hold the log open to widen a window).
  const $ = Object.fromEntries(Object.entries({
    env: { get: async (name) => ({ CLAUDE_CONFIG_DIR: config, HOME: root })[name] },
    fs,
    ui: { log: async (line) => { logs.push(line); await log?.(line); } },
    store: store.api,
    session: { id: async () => sessionId, messages, root: async () => project, ...(usage ? { usage } : {}) },
    model: { classify: async () => 'followed' },
    ...(clock ? { clock } : {}),
    ...(processRun ? { process: { run: processRun } } : {}),
  }).map(([name, surface]) => [name, trackedMembers(surface)]));
  const call = (event, next = async () => ({})) => handlers.get('tool.call')($, { tool: 'Bash', cwd: project, ...event }, next);
  const identity = `user:${await realpath(join(config, 'rules-on-demand'))}:sample.md`;
  return { $, handlers, logs, call, config, project, identity, quality: join(config, 'plugins', 'data', 'wt-rules-on-demand', 'quality') };
}

// A store shaped like the measured one (verdicts ~2.43M of JSON text, one session of ~1.75M whose main context carries
// 830 deliveries and ~560 agent contexts of 3-20k each, served ~7k, health ~1.2k), padded so the whole store is EXACTLY
// at the limit. Rows carry padded evidence and agent contexts padded trigger errors: the byte shape is the measured
// one with fewer rows, so the readers' own row-join cost stays small.
function fullStoreOptions(options) {
  const { sessionId = 'sample-session', limit = HOST_STORE_LIMIT, verdictChars = 2_430_000, sessionChars = 1_750_000, evidenceChars = 2_000, segs = false } = options;
  return { sessionId, limit, verdictChars, sessionChars, evidenceChars, segs };
}

export function atLimitStore(identity, options = {}) {
  const { sessionId, limit, verdictChars, sessionChars, evidenceChars, segs } = fullStoreOptions(options);
  const at = (n) => new Date(Date.parse('2026-09-30T00:00:00.000Z') + n * 1000).toISOString();
  const delivery = (n) => ({ rule: 'sample.md', ruleIdentity: identity, at: at(n), deliveryId: `oldtok-${n}`, deliverySeq: n, servingSeq: n });
  const lines = [];
  let verdictLength = 2;
  for (let n = 1; verdictLength < verdictChars; n++) {
    const line = JSON.stringify({ rule: 'sample.md', ruleIdentity: identity, trigger: 'tool.call:Bash', verdict: n % 4 ? 'followed' : 'not followed',
      evidence: `Bash: git push ${'e'.repeat(evidenceChars)}`, sessionId, agentId: null, injectedAt: at(n), decidedAt: at(n), verdictId: `oldtok-${n}`, actSeq: n, deliveryId: `oldtok-${n}`, deliverySeq: n, servingSeq: n });
    lines.push(line);
    verdictLength += JSON.stringify(`${line}\n`).length - 2;
  }
  const main = { served: { 'sample.md': 830 }, suppressedCap: {}, governedActs: [{ rule: 'sample.md', ruleIdentity: identity, at: at(1), last: at(830), count: 830 }],
    complianceInjected: Array.from({ length: 830 }, (_, i) => delivery(i + 1)), servedIdentity: { [identity]: 830 }, lastClose: { token: 'oldtok', seq: 900, at: at(900) } };
  const contexts = { 0: main };
  let next = 100_000;
  let sessionLength = JSON.stringify(contexts).length;
  for (let agent = 0; sessionLength < sessionChars; agent++) {
    const count = 2 + (agent % 2);
    const pad = 2_000 + (agent % 9) * 250;
    contexts[`agent:a${agent}`] = { served: { 'sample.md': count }, suppressedCap: {}, governedActs: [{ rule: 'sample.md', ruleIdentity: identity, at: at(next), last: at(next + count), count }],
      complianceInjected: Array.from({ length: count }, () => delivery(next++)), servedIdentity: { [identity]: count },
      triggerErrors: [{ rule: 'sample.md', kind: 'tool', error: 't'.repeat(pad), at: at(next), channel: 'tool.call' }], ...(segs ? { seg: `seg-a${agent}` } : {}) };
    sessionLength += JSON.stringify(`agent:a${agent}`).length + JSON.stringify(contexts[`agent:a${agent}`]).length + 2;
  }
  const served = { 'sample.md': { count: 5000, last: at(5000), byChannel: { 'tool.call': 5000 } } };
  for (let i = 0; JSON.stringify(served).length < 6_800; i++) served[`other-rule-${i}.md`] = { count: i + 1, last: at(i), byChannel: { 'tool.call': i + 1 } };
  const health = { days: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`2026-09-${String(i + 10).padStart(2, '0')}`, { calls: 100, errors: 0, totalMs: 900, maxMs: 40, slow: 0 }])), lastErrors: [] };
  const store = { 'compliance-verdicts-jsonl': `${lines.join('\n')}\n`, sessions: { [sessionId]: { first: at(0), last: at(next), contexts } }, served, health };
  fitVerdictLines(store, lines, limit);
  return store;
}

function fitVerdictLines(store, lines, limit) {
  // Whole-row generation overshoots its approximate budgets differently for each path identity.
  // Keep the complete store below the cap before padding its final evidence to the exact limit.
  while (JSON.stringify(store).length > limit && lines.length > 1) {
    lines.pop();
    store['compliance-verdicts-jsonl'] = `${lines.join('\n')}\n`;
  }
  const missing = limit - JSON.stringify(store).length;
  if (missing < 0) throw new Error(`synthetic store already over the limit by ${-missing}`);
  // Pad the last verdict line's evidence: one ASCII character of evidence is one character of JSON text.
  const last = JSON.parse(lines.at(-1));
  lines[lines.length - 1] = JSON.stringify({ ...last, evidence: `${last.evidence}${'x'.repeat(missing)}` });
  store['compliance-verdicts-jsonl'] = `${lines.join('\n')}\n`;
  if (JSON.stringify(store).length !== limit) throw new Error('synthetic store is not exactly at the limit');
}

const script = (name) => fileURLToPath(new URL(`../scripts/${name}`, import.meta.url));

// What the readers SEE: compliance-report (served counter, verdict rows), serve-verdict-reconcile (deliveries joined),
// rollback-check (applicable and followed verdicts of the rule), each run as a process over the dumped store plus
// whatever archives sit in the config dir's quality directory.
export async function readerTotals(f, storeObject) {
  const storePath = join(f.config, 'plugins', 'store', 'wt-rules-on-demand_test.json');
  await mkdir(dirname(storePath), { recursive: true });
  await writeFile(storePath, JSON.stringify(storeObject));
  const env = { ...process.env, CLAUDE_CONFIG_DIR: f.config, HOME: dirname(f.config), CLAUDE_PLUGIN_DATA: '', CLAUDE_PLUGIN_ROOT: '' };
  const run = (name, args) => {
    const result = spawnSync(process.execPath, [script(name), ...args], { encoding: 'utf8', env, cwd: f.project, maxBuffer: 1 << 28 });
    if (result.status !== 0) throw new Error(`${name} exited ${result.status}: ${result.stderr}`);
    return JSON.parse(result.stdout);
  };
  // No --store: every reader takes the config dir's newest store and that config dir's archives, as the daily job does.
  const reports = run('compliance-report.mjs', ['--config-dir', f.config, '--rules-dir', join(f.config, 'rules-on-demand'), '--json']);
  const report = reports['sample.md'] ?? {};
  const reconcile = run('serve-verdict-reconcile.mjs', ['--config-dir', f.config, '--json']);
  const rollback = run('rollback-check.mjs', ['--user', '--config-dir', f.config, '--dry-run', '--json'])[0] ?? {};
  const inputs = await measureInputs([f.config], [], join(f.config, 'measures'));
  const triggerErrors = Object.values(inputs.store.sessions).reduce((sum, session) => sum + Object.values(session.contexts ?? {}).reduce((n, ctx) => n + (ctx.triggerErrors?.length ?? 0), 0), 0);
  const total = (field) => Object.values(reports).reduce((sum, row) => sum + (Number(row?.[field]) || 0), 0);
  return { served: report.served ?? 0, verdictRows: report.injections ?? 0, deliveries: reconcile.result.serves, joinedRows: reconcile.result.rows,
    applicable: rollback.applicable ?? 0, followed: rollback.followed ?? 0, servedTotal: total('served'), copies: total('copies'), triggerErrors };
}

// The session units of one parsed store archive, in either format: 1 (`value` = sessions object) or 2 (`value` = units).
export function archivedUnits(archive) {
  if (archive?.key !== 'sessions') return [];
  if (Array.isArray(archive.value)) return archive.value.map((unit) => ({ sessionId: unit.sessionId, key: unit.key ?? null, context: unit.context ?? null }));
  return Object.entries(archive.value ?? {}).flatMap(([sessionId, session]) => {
    const contexts = Object.entries(session.contexts ?? {});
    return contexts.length ? contexts.map(([key, context]) => ({ sessionId, key, context })) : [{ sessionId, key: null, context: null }];
  });
}
export async function readArchives(directory) {
  const names = (await readdir(directory).catch(() => [])).filter((name) => /^rod-store-archive-\d+-\d+\.json$/.test(name));
  return Promise.all(names.map(async (name) => ({ name, ...JSON.parse(await readFile(join(directory, name), 'utf8')) })));
}
// The deliveries a shrink result holds, kept or evicted, whatever the evicted format.
export function shrinkDeliveries(segment) {
  const contexts = Array.isArray(segment) ? segment.map((unit) => unit.context).filter(Boolean)
    : Object.values(segment ?? {}).flatMap((session) => Object.values(session.contexts ?? {}));
  return contexts.flatMap((ctx) => (ctx.complianceInjected ?? []).map((item) => item.deliveryId));
}
