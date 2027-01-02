import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { enabledSettings, installFixture } from '../test-support/profile-fixture.mjs';
import { comparisons, compareHealth, policyOutcome } from '../test-support/health-matrix.mjs';

// The existing CLI fixture matrix: every discovered profile policy/safety unit file registers its tests in this run,
// and each of their `migrate --user` rows is compared with and without health by the shared in-process runner.
const directory = new URL('./', import.meta.url);
const files = readdirSync(directory).filter((name) => /^profile-(?:policy[^.]*|safety)\.test\.mjs$/.test(name)).sort();
for (const name of files) await import(new URL(name, directory).href);

test('health never changes outcomes across the dynamically discovered existing profile fixture matrix', () => {
  assert.ok(files.length > 0, 'profile fixture matrix must not be empty');
  assert.deepEqual(files, ['profile-policy-r3.test.mjs', 'profile-policy-r4.test.mjs', 'profile-policy-r5.test.mjs', 'profile-policy-r6.test.mjs', 'profile-safety.test.mjs']);
  assert.ok(comparisons.length >= 40, `the existing CLI fixtures must actually be compared (${comparisons.length})`);
  for (const row of comparisons) assert.equal(row.present, row.absent, JSON.stringify(row));
  assert.ok(comparisons.some((row) => row.present === 'ALLOW') && comparisons.some((row) => row.present === 'REFUSE'), 'both outcomes must occur in the matrix');
});

async function profileRow(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'rod-health-diagnostic-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const profile = join(root, 'profile');
  await installFixture(profile);
  const store = join(profile, 'plugins', 'store');
  await fs.mkdir(store);
  await fs.writeFile(join(store, 'sentinel.json'), 'original store');
  return { root, profile, store, args: ['migrate', 'sample.md', '--user', '--config-dir', profile] };
}

async function assertStoreRestored(store) {
  assert.deepEqual(await fs.readdir(store), ['sentinel.json']);
  assert.equal(await fs.readFile(join(store, 'sentinel.json'), 'utf8'), 'original store');
  await assert.rejects(fs.stat(join(dirname(store), 'store.matrix-backup')), { code: 'ENOENT' });
}

test('a forced health difference names the fixture row and both outcomes and restores its store', async (t) => {
  const row = await profileRow(t);
  // Introduce a synthetic IO dependence: the outcome permits only the health-present half.
  const outcome = async () => fs.stat(join(row.store, 'wt-rules-on-demand_local-0123456789ab.json')).then(() => 'ALLOW', () => 'REFUSE');
  const failure = await compareHealth(row.args, outcome).then(() => null, (error) => error);
  assert.ok(failure, 'a health-dependent outcome must fail the invariant');
  assert.ok(failure.message.includes(`row=${JSON.stringify(row.args)}`), `difference must identify its fixture row:\n${failure.message}`);
  assert.match(failure.message, /with health=ALLOW/);
  assert.match(failure.message, /without health=REFUSE/);
  t.diagnostic(failure.message.split('\n').filter((line) => /^(row=|with health=|without health=)/.test(line)).join('\n'));
  await assertStoreRestored(row.store);
});

test('the real profile outcome is compared with the injected env and managed policy', async (t) => {
  const row = await profileRow(t);
  const managedFile = join(row.root, 'managed-settings.json');
  await fs.writeFile(join(row.profile, 'settings.json'), JSON.stringify(enabledSettings));
  const env = { CLAUDE_CONFIG_DIR: row.profile, CLAUDE_CODE_EXECPATH: '/v/2.1.287' };
  const before = comparisons.length;
  await compareHealth(row.args, policyOutcome(env, { managedFile }));
  await fs.writeFile(managedFile, '{"disableAllHooks":true}');
  await compareHealth(row.args, policyOutcome(env, { managedFile }));
  assert.deepEqual(comparisons.slice(before).map(({ present, absent }) => [present, absent]), [['ALLOW', 'ALLOW'], ['REFUSE', 'REFUSE']]);
  await assertStoreRestored(row.store);
});

test('a failing outcome check fails the row with its own error and restores its store', async (t) => {
  const row = await profileRow(t);
  const forced = Object.assign(new Error('forced outcome failure'), { code: 'EIO' });
  await assert.rejects(compareHealth(row.args, async () => { throw forced; }), (error) => error === forced);
  await assertStoreRestored(row.store);
});

test('the comparison waits for an outcome to complete, without any clock', async (t) => {
  const row = await profileRow(t);
  const pending = [];
  const outcome = () => new Promise((resolve) => pending.push(resolve));
  let settled = false;
  const comparison = compareHealth(row.args, outcome).then(() => { settled = true; });
  while (pending.length === 0) await new Promise((resolve) => setImmediate(resolve));
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'an outcome that has not completed must not be decided');
  pending.shift()('ALLOW');
  while (pending.length === 0) await new Promise((resolve) => setImmediate(resolve));
  pending.shift()('ALLOW');
  await comparison;
  assert.equal(settled, true);
  await assertStoreRestored(row.store);
});
