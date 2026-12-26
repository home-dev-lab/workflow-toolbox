import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runSelftestCase } from './selftest-isolation.mjs';
import { testRestoreVault, testVaultSnapshot, tokenize } from './token-vault.js';

for (const name of ['V34 overlap', 'V54 bulk', 'V56 prefix', 'V58 alternatives', 'V60 oversized', 'V62 shared']) {
  test(`${name} restores every snapshotted vault field on success and failure`, async () => {
    const before = testVaultSnapshot();
    try {
      const result = await runSelftestCase(name, () => { tokenize('file', 'synthetic-isolated-value'); return 'result'; });
      assert.equal(result, 'result');
      assert.deepEqual(testVaultSnapshot(), before, 'bulk fixture leaked vault state');
      const error = new Error('synthetic failure');
      await assert.rejects(runSelftestCase(name, () => { tokenize('file', 'synthetic-failing-value'); throw error; }), (caught) => caught === error);
      assert.deepEqual(testVaultSnapshot(), before, 'failed bulk fixture leaked vault state');
    } finally { testRestoreVault(before); }
  });
}
test('ordinary cases retain deliberate shared vault state', async () => {
  const before = testVaultSnapshot();
  try {
    await runSelftestCase('shared case', () => tokenize('file', 'synthetic-shared-value'));
    assert.equal(testVaultSnapshot().tokens.size, before.tokens.size + 1);
  } finally { testRestoreVault(before); }
});
test('case clocks are synthetic and restored even after an exception', async () => {
  const before = Date.now;
  // Capture the clock the case sees instead of reading it: the test itself never reads a real clock.
  let installed;
  await runSelftestCase('clock case', () => { installed = Date.now; });
  assert.notEqual(installed, before);
  assert.equal(installed(), 1_800_000_000_000);
  assert.equal(Date.now, before);
  await assert.rejects(runSelftestCase('failed clock case', () => { throw new Error('fixture failure'); }));
  assert.equal(Date.now, before);
});
