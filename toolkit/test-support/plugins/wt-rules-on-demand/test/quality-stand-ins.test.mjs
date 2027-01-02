import { test } from 'node:test';
import assert from 'node:assert/strict';
import { completeQuality, incompleteQuality, emptyQuality } from './quality-stand-ins.mjs';

test('quality stand-ins preserve inline results and fresh nested objects', async () => {
  const originals = [
    async () => ({ complete: true, scan: { filesFailed: 0, badLines: 0, linesRead: 1 }, coverage: { missingTimestamps: 0 }, scopes: [] }),
    async () => ({ complete: false, scan: { filesFailed: 1 }, coverage: {}, scopes: [] }),
    async () => ({ complete: true, scan: {}, coverage: {}, scopes: [] }),
  ];
  for (const [index, helper] of [completeQuality, incompleteQuality, emptyQuality].entries()) {
    assert.deepEqual(await helper(), await originals[index]());
    assert.notEqual((await helper()).scan, (await helper()).scan);
  }
});
