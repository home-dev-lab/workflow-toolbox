import { testRestoreVault, testVaultSnapshot } from './token-vault.js';

// These fixtures deliberately create bulk matching state. Later hook tests must
// not publish/hash it or copy/rebuild it on every freshVault entry and exit.
const BULK_FIXTURE = /^V(?:34|54|56|58|60|62) /;
export const bulkFixtureCounts = [];

export async function runSelftestCase(name, run) {
  const before = BULK_FIXTURE.test(name) ? testVaultSnapshot() : undefined;
  const realNow = Date.now;
  // Failure-memory windows are exercised by explicit clock advances in the
  // cases, never by how long a loaded machine takes to execute earlier cases.
  Date.now = () => 1_800_000_000_000;
  try { return await run(); }
  finally {
    Date.now = realNow;
    if (before) {
      testRestoreVault(before);
      bulkFixtureCounts.push({ name, before: before.tokens.size, after: testVaultSnapshot().tokens.size });
    }
  }
}
