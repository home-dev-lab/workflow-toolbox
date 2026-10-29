import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { locateReplacements } from './prompt-storage.js';
import { scrubToolUseStorage } from './prompt-storage-host.js';
import { runRoundTwoLocks } from './key-repair-round2-locks.mjs';
import { runRoundThreeLocks } from './key-repair-round3-locks.mjs';

const held = 'fixture-held-key-Q7p9';
const credential = `ghp_${'Ab3dE6gH9jK2mN5pQ8sT1vW4yZ7cD0fG3hJ6'}`;
const replacement = (raw) => ({ raw, token: 'masked' });
const recordFor = (input) => ({ message: { content: [{ type: 'tool_use', id: 'key-fixture', input }] } });
const inputOf = (record) => record.message.content[0].input;

function repair(input, replacements, serialized = JSON.stringify(recordFor(input))) {
  const before = Buffer.from(`${serialized}\r\n`);
  const after = Buffer.from(before);
  const changes = locateReplacements(before.toString(), replacements, { kind: 'tool-use', toolUseId: 'key-fixture' });
  for (const change of changes) {
    assert.equal(Buffer.byteLength(change.replacement), change.length, 'key repair changed byte length');
    assert.equal(after.subarray(change.offset, change.offset + change.length).toString(), change.expected);
    Buffer.from(change.replacement).copy(after, change.offset);
    assert.doesNotThrow(() => JSON.parse(after.toString()), 'an intermediate repair corrupted JSON');
  }
  assert.equal(after.length, before.length);
  return { text: after.toString(), input: inputOf(JSON.parse(after.toString())) };
}

async function refusedKey(f, raw, hold) {
  if (hold) f.tokenize('file', raw);
  const event = { tool: 'mcp__sink__send', tool_use_id: 'key-fixture', [raw]: 'first', text: raw };
  const original = `${JSON.stringify(recordFor(event))}\n`;
  f.setFile(f.transcriptPath, original);
  const answer = await f.mcp(f.$, event, async () => assert.fail('raw key was forwarded'));
  assert.ok(answer.deny, 'raw key was not refused');
  const stored = f.getFile(f.transcriptPath).text;
  assert.equal(stored.includes(raw), false, 'refused key remained raw in stored transcript');
  assert.equal(Buffer.byteLength(stored), Buffer.byteLength(original));
  assert.equal(Object.keys(inputOf(JSON.parse(stored))).length, Object.keys(event).length);
  assert.equal(inputOf(JSON.parse(stored)).text.includes(raw), false, 'value repair regressed');
}

async function basicLocks(f) {
  await f.test('key repair: refused held key and value leave no stored raw copy', () => f.freshVault(() => refusedKey(f, held, true)));
  await f.test('key repair: refused credential key leaves no stored raw copy', () => f.freshVault(() => refusedKey(f, credential, false)));
  await f.test('key repair: nested object and array keys are repaired', () => {
    const result = repair({ outer: [{ [held]: { [credential]: 'leaf' } }] }, [replacement(held), replacement(credential)]);
    assert.equal(result.text.includes(held) || result.text.includes(credential), false, 'nested key remained raw');
    assert.deepEqual(Object.values(Object.values(result.input.outer[0])[0]), ['leaf']);
  });
  await f.test('key repair: values retain span padding and surrounding content', () => {
    const result = repair({ [held]: `before ${held} after`, short: '7342' }, [replacement(held), { raw: '7342', token: 'too-long-for-span' }]);
    assert.equal(result.text.includes(held), false, 'key remained raw beside repaired value');
    assert.equal(Object.values(result.input)[0], `before masked${'*'.repeat(held.length - 6)} after`);
    assert.equal(result.input.short, '****');
  });
}

async function encodingLocks(f) {
  for (const [label, raw] of [['quote', 'fixture-"quoted-Q7p9'], ['backslash', 'fixture-\\path-Q7p9'], ['multibyte', 'fixture-é漢🔑-Q7p9']]) {
    await f.test(`key repair: ${label} key has equal-byte-length valid JSON replacement`, () => {
      const result = repair({ [`prefix-${raw}-suffix`]: 'leaf' }, [replacement(raw)]);
      assert.equal(Object.keys(result.input)[0].includes(raw), false, `${label} key remained raw`);
      assert.match(Object.keys(result.input)[0], /^prefix-masked\*+-suffix$/);
      assert.deepEqual(Object.values(result.input), ['leaf']);
    });
  }
  await f.test('key repair: unicode JSON escapes are matched by decoded key', () => {
    const raw = 'fixture-Aé-Q7p9';
    const serialized = JSON.stringify(recordFor({ [raw]: 'leaf' })).replace('fixture-Aé', 'fixture-\\u0041\\u00e9');
    const result = repair({}, [replacement(raw)], serialized);
    assert.equal(Object.keys(result.input)[0].includes(raw), false, 'unicode-escaped key remained raw');
    assert.deepEqual(Object.values(result.input), ['leaf']);
  });
}

async function collisionLocks(f) {
  await f.test('key repair: colliding replacements preserve every sibling including untouched keys', () => {
    const input = { aa: 'first', bb: 'second', '**': 'untouched', '*0': 'also untouched' };
    const result = repair(input, [{ raw: 'aa', token: 'long-token' }, { raw: 'bb', token: 'long-token' }]);
    assert.equal('aa' in result.input || 'bb' in result.input, false, 'colliding keys remained raw');
    assert.equal(Object.keys(result.input).length, 4, 'key collision shadowed an entry');
    assert.deepEqual(Object.values(result.input), Object.values(input));
    assert.equal(result.input['**'], 'untouched');
    assert.equal(result.input['*0'], 'also untouched');
  });
  await f.test('key repair: repeated and overlapping key secrets are removed once', () => {
    const raw = 'fixture-overlap-Q7p9';
    const result = repair({ [`${raw}-tail:${raw}`]: 'leaf' }, [replacement(raw), replacement(`${raw}-tail`)]);
    assert.equal(Object.keys(result.input)[0].includes(raw), false, 'overlapping key remained raw');
    assert.deepEqual(Object.values(result.input), ['leaf']);
  });
  await f.test('key repair: uniqueness is scoped to each sibling object', () => {
    const result = repair({ left: { aa: 1 }, right: { bb: 2 } }, [{ raw: 'aa', token: 'long-token' }, { raw: 'bb', token: 'long-token' }]);
    assert.equal('aa' in result.input.left || 'bb' in result.input.right, false, 'separate object keys remained raw');
    assert.deepEqual(Object.keys(result.input.left), Object.keys(result.input.right));
  });
}

async function scopeLocks(f) {
  await f.test('key repair: matching id input only, leaving transcript metadata and other calls intact', () => {
    const record = recordFor({ [held]: 'leaf' });
    record[held] = held;
    record.message.content.push({ type: 'tool_use', id: 'other-fixture', input: { [held]: held } });
    const result = repair({}, [replacement(held)], JSON.stringify(record));
    assert.equal(held in result.input, false, 'target input key remained raw');
    const parsed = JSON.parse(result.text);
    assert.equal(parsed[held], held);
    assert.deepEqual(parsed.message.content[1].input, { [held]: held });
  });
  await f.test('key repair: input field name itself is outside the input subtree', () => {
    const result = repair({ input: 'leaf' }, [replacement('input')]);
    assert.equal('input' in result.input, false, 'nested input key remained raw');
    assert.ok(JSON.parse(result.text).message.content[0].input, 'tool input envelope key was rewritten');
  });
}

function realHost(dir, notices) {
  return {
    configDir: async () => dir, sessionCwd: async () => '/fixture', sessionId: async () => 'key-fixture',
    pluginRoot: async () => fileURLToPath(new URL('..', import.meta.url)), isWindows: async () => false,
    fsStat: async (path) => statSync(path), sleep: async () => {}, uiLog: async (line) => notices.push(line),
    processRun: async (argv, init) => {
      const result = spawnSync(argv[0], argv.slice(1), { input: init?.stdin, encoding: 'utf8' });
      return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr };
    },
  };
}

export async function realKeyRepair(dir) {
  const path = join(dir, 'projects', '-fixture', 'key-fixture.jsonl');
  mkdirSync(dirname(path), { recursive: true });
  const input = { [credential]: 'first', ['*'.repeat(credential.length)]: 'untouched', text: credential };
  const before = `${JSON.stringify(recordFor(input))}\n`;
  writeFileSync(path, before);
  const inode = statSync(path).ino;
  const notices = [];
  const scrubbed = await scrubToolUseStorage(realHost(dir, notices), [{ raw: credential, token: 'long-token'.repeat(8) }], 'key-fixture');
  const after = readFileSync(path, 'utf8');
  assert.equal(after.includes(credential), false, 'real range writer left credential key raw');
  assert.equal(scrubbed, true);
  assert.equal(Buffer.byteLength(after), Buffer.byteLength(before));
  assert.equal(statSync(path).ino, inode, 'repair replaced the transcript inode');
  assert.deepEqual(Object.values(inputOf(JSON.parse(after))).slice(0, 2), ['first', 'untouched']);
  assert.equal(notices.length, 0, 'successful repair emitted a failure notice');
  return { path, before, after };
}

export async function runKeyRepairLocks(f) {
  for (const run of [basicLocks, encodingLocks, collisionLocks, scopeLocks]) await run(f);
  await runRoundTwoLocks(f);
  await runRoundThreeLocks(f);
  await f.test('key repair: real storage adapter and range writer preserve colliding keys', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'guard-key-repair-'));
    try { await realKeyRepair(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}
