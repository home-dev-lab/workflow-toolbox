import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const planner = process.env.WT_KEY_REPAIR_PLANNER ?? new URL('./prompt-storage.js', import.meta.url).href;
const { locateReplacements } = await import(planner);
const target = { kind: 'tool-use', toolUseId: 'k' };
const record = (input) => JSON.stringify({ type: 'tool_use', id: 'k', input });
const held = 'FAKE_LONG_VALUE_00000000000000000000';
const replacements = [{ raw: held, token: 'secret:file#a1b2c3' }, { raw: 'file#', token: 'secret:file#d4e5f6' }];

function apply(text, reps) {
  const bytes = Buffer.from(text);
  const changes = locateReplacements(text, reps, target);
  for (const change of changes) {
    assert.equal(Buffer.byteLength(change.replacement), change.length, 'repair must preserve UTF-8 byte length');
    assert.equal(bytes.subarray(change.offset, change.offset + change.length).toString(), change.expected);
    Buffer.from(change.replacement).copy(bytes, change.offset);
    assert.doesNotThrow(() => JSON.parse(bytes.toString()));
  }
  assert.equal(bytes.length, Buffer.byteLength(text));
  return { input: JSON.parse(bytes.toString()).input, changes, text: bytes.toString() };
}

export function assertTermination() {
  const result = apply(record({ [`${held}:${held}`]: 1, text: held, extra: 'file#' }), replacements);
  assert.equal(result.changes.length, 3, 'key and both values must be repaired');
  for (const { raw } of replacements) assert.equal(result.text.includes(raw), false, 'held value survived adversarial token repair');
}

function childProof(body) {
  const source = `import * as locks from ${JSON.stringify(import.meta.url)}; ${body}`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8', timeout: 2000 });
  assert.equal(result.error?.code, undefined, 'collision recovery exceeded the 2-second hard bound');
  assert.equal(result.status, 0, result.stderr || 'bounded collision proof failed');
}

export function assertExhaustion() {
  const reps = Array.from('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ!#$%&()*+,-./:;<=>?@[]^_`{|}~', (raw) => ({ raw, token: raw }));
  reps.unshift({ raw: held, token: 'masked' });
  assert.throws(() => apply(record({ [held]: 1 }), reps), /stored key replacement namespace exhausted/);
}

export function assertEmptyRaw() {
  const result = apply(record({ text: 'ordinary' }), [{ raw: '', token: 'masked' }]);
  assert.deepEqual(result.changes, [], 'empty replacement needles must be ignored');
}

async function boundedLocks(f) {
  await f.test('key repair: adversarial repeated token spans finish within 2 seconds without held output', () => childProof('locks.assertTermination()'));
  await f.test('key repair: exhausted replacement namespace terminates within 2 seconds', () => childProof('locks.assertExhaustion()'));
  await f.test('key repair: empty raw replacement cannot stall value planning', () => childProof('locks.assertEmptyRaw()'));
  await f.test('key repair: value tokens containing another held value fall back safely', () => {
    const result = apply(record({ text: held, extra: 'file#' }), replacements);
    for (const { raw } of replacements) assert.equal(result.text.includes(raw), false, 'replacement token reintroduced a held value');
  });
}

async function encodingLocks(f) {
  for (const escaped of [false, true]) await f.test(`key repair: split astral match preserves bytes (${escaped ? 'escaped' : 'literal'})`, () => {
    const text = record({ 'FAKE🔑': 'ok', text: 'FAKE\uD83D' });
    const result = apply(escaped ? text.replace('🔑', '\\ud83d\\udd11') : text, [{ raw: 'FAKE\uD83D', token: 'masked' }]);
    assert.equal(result.input.text.includes('FAKE'), false, 'later value repair was lost');
    assert.equal(Object.keys(result.input)[0].includes('FAKE'), false);
  });
  await f.test('key repair: low-surrogate match never leaves an unmatched high surrogate', () => {
    const result = apply(record({ '🔑-tail': 1 }), [{ raw: '\uDD11-tail', token: 'masked' }]);
    assert.equal(Object.keys(result.input)[0].includes('tail'), false);
  });
}

async function semanticLocks(f) {
  await f.test('key repair: short held values respect the classifier boundary in identifier keys', () => {
    const input = { order918273427560: 'legitimate', '7342': 1, 'pin=7342': 2, '7342-pin': 3, pin: '7342' };
    const result = apply(record(input), [{ raw: '7342', token: 'masked' }]);
    assert.equal(result.input.order918273427560, 'legitimate', 'short PIN mangled an unrelated identifier key');
    assert.equal(result.input.pin, '****');
    assert.equal(Object.keys(result.input).filter((key) => key.includes('7342')).length, 1);
  });
  await f.test('key repair: duplicate source keys remain one effective last-wins entry', () => {
    const text = '{"type":"tool_use","id":"k","input":{"FAKE_KEY_0000":1,"FAKE_KEY_0000":2}}';
    const result = apply(text, [{ raw: 'FAKE_KEY_0000', token: 'masked' }]);
    assert.deepEqual(Object.values(result.input), [2], 'duplicate source key became separate effective entries');
    assert.equal(result.text.includes('FAKE_KEY_0000'), false);
  });
  await f.test('key repair: duplicate decoded keys with different JSON spellings stay duplicate', () => {
    const text = '{"type":"tool_use","id":"k","input":{"FAKE_KEY_0000":1,"FAKE_\\u004bEY_0000":2}}';
    const result = apply(text, [{ raw: 'FAKE_KEY_0000', token: 'masked' }]);
    assert.deepEqual(Object.values(result.input), [2], 'escaped duplicate key became separate effective entries');
  });
}

export async function runRoundTwoLocks(f) {
  for (const run of [boundedLocks, encodingLocks, semanticLocks]) await run(f);
}
