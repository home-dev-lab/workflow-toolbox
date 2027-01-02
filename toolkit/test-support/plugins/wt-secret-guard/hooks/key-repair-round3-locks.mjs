import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

const localPlanner = new URL('./prompt-storage.js', import.meta.url);
const planner = process.env.WT_KEY_REPAIR_PLANNER ?? (existsSync(localPlanner)
  ? localPlanner.href : new URL('../../../../../plugins/wt-secret-guard/hooks/prompt-storage.js', import.meta.url).href);
const { locateReplacements } = await import(planner);
const target = { kind: 'tool-use', toolUseId: 'k' };
const record = (input) => JSON.stringify({ type: 'tool_use', id: 'k', input });
const replacement = (raw) => ({ raw, token: 'masked' });

function repair(text, replacements) {
  const bytes = Buffer.from(text);
  let changes;
  assert.doesNotThrow(() => { changes = locateReplacements(text, replacements, target); }, 'excluded identifier fragment must not exhaust key repair');
  for (const change of changes) {
    assert.equal(Buffer.byteLength(change.replacement), change.length, 'repair changed UTF-8 byte length');
    assert.equal(bytes.subarray(change.offset, change.offset + change.length).toString(), change.expected, 'repair spans overlap');
    Buffer.from(change.replacement).copy(bytes, change.offset);
    assert.doesNotThrow(() => JSON.parse(bytes.toString()), 'repair corrupted JSON');
  }
  assert.equal(bytes.length, Buffer.byteLength(text));
  return { text: bytes.toString(), input: JSON.parse(bytes.toString()).input, changes };
}

export function assertExcludedFragment() {
  for (const held of ['FAKESECRET', 'FAKE🔑SECRET']) {
    for (const key of [`${held}-order918273427560`, `order918273427560-${held}`, `${held}-order918273427560:7342`]) {
      const result = repair(record({ [key]: 1, text: held, pin: '7342' }), [held, '7342'].map(replacement));
      assert.equal(result.changes.length, 3, 'key and both values must be repaired');
      assert.equal(result.text.includes(held), false, 'held key or value survived repair');
      assert.equal(result.input.pin.includes('7342'), false, 'held PIN value survived repair');
      assert.ok(Object.keys(result.input)[0].includes('order918273427560'), 'excluded identifier fragment was changed');
      assert.equal(result.text.split('7342').length - 1, 1, 'only the excluded identifier fragment may remain');
    }
  }
}

export function assertOverlappingOccurrences() {
  for (const [raw, key, maskedValue] of [['X-X', 'aX-X-X', 'a*****'], ['X-X', 'X-X-X', '*****'], ['ABABAB', 'prefix-ABABABAB-suffix', 'prefix-masked**-suffix'], ['é-é', 'aé-é-é', 'amasked**']]) {
    for (const escaped of [false, true]) {
      const text = record({ [key]: 1, text: raw, overlap: key });
      const result = repair(escaped ? text.replace(raw[0], () => `\\u${raw.charCodeAt(0).toString(16).padStart(4, '0')}`) : text, [replacement(raw)]);
      assert.equal(Object.keys(result.input)[0].includes(raw), false, 'boundary-valid overlapping held key occurrence survived repair');
      assert.equal(result.text.includes(raw), false, 'overlapping held value occurrence survived repair');
      assert.equal(result.input.overlap, maskedValue, 'every overlapping value occurrence must be included in one repair span');
      assert.deepEqual(Object.values(result.input).slice(0, 1), [1], 'repair changed the key payload');
    }
  }
}

export async function runRoundThreeLocks(f) {
  await f.test('key repair: excluded identifier fragments cannot discard key and value repairs', assertExcludedFragment);
  await f.test('key repair: overlapping held occurrences in keys and values are repaired atomically', assertOverlappingOccurrences);
}
