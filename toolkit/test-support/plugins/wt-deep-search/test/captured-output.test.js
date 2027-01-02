import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendValue, outputWriter } from './captured-output.js';

test('append stand-in preserves values, return value and errors', () => {
  const actual = [], previous = [];
  const old = (_path, value) => previous.push(value);
  for (const value of ['text', undefined, {}]) assert.equal(appendValue(actual)('/file', value), old('/file', value));
  assert.deepEqual(actual, previous);
  assert.throws(() => appendValue(Object.freeze([]))('/file', ''), TypeError);
});

test('output stand-in preserves channel writes, coercion and errors', () => {
  const actual = { stdout: '', stderr: '' }, previous = { stdout: '', stderr: '' };
  for (const channel of ['stdout', 'stderr']) {
    const old = text => { previous[channel] += text; };
    for (const text of ['a', 1, null]) assert.equal(outputWriter(actual, channel)(text), old(text));
  }
  assert.deepEqual(actual, previous);
  assert.throws(() => outputWriter(actual, 'stdout')(Symbol()), TypeError);
});
