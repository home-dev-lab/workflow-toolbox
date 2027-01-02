import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acceptingWrite, publishTo, forbiddenRunner } from './report-stand-ins.mjs';

test('publish stand-in preserves mutation, promise result and rejection', async () => {
  const actual = [], previous = [], report = {};
  const old = async (_path, report) => { previous.push(report); };
  assert.equal(await publishTo(actual)('/path', report), await old('/path', report));
  assert.deepEqual(actual, previous);
  assert.equal(actual[0], report);
  await assert.rejects(publishTo(Object.freeze([]))('/path', report), TypeError);
});

test('accepted writes preserve concatenation, return value and errors', () => {
  let actual = '', previous = '';
  const old = text => { previous += text; return true; };
  const write = acceptingWrite(text => { actual += text; });
  for (const value of ['', 'text', 3, null]) assert.equal(write(value), old(value));
  assert.equal(actual, previous);
  assert.throws(() => write(Symbol()), TypeError);
});

test('forbidden runner preserves rejection text and error class', async () => {
  for (const label of ['', 'missing evidence']) {
    const old = async () => { throw new Error(`${label} must not reach runner`); };
    await assert.rejects(old(), { name: 'Error', message: `${label} must not reach runner` });
    await assert.rejects(forbiddenRunner(label)(), { name: 'Error', message: `${label} must not reach runner` });
  }
});
