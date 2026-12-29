import { runCommand } from './memory-host.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureProfileIdentities, validatedMigrationProfiles } from '../scripts/profile-identities.mjs';
import { migrateRule } from '../scripts/rule-lifecycle-lib.mjs';
import { dailyRollback } from '../scripts/daily-rollback.mjs';
import { cleanEnv } from './clean-env.mjs';

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'profile-identity-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = join(root, 'profile');
  await mkdir(join(profile, 'rules'), { recursive: true });
  return { root, profile };
}

test('new profile identities contain only path and real path', async (t) => {
  const { profile } = await fixture(t);
  assert.deepEqual(await captureProfileIdentities([profile]), [{ path: profile, physical: profile }]);
});

test('path-only and legacy identities validate without disk or file numbers', async (t) => {
  const { profile } = await fixture(t);
  for (const extra of [{}, { dev: 'different-disk', ino: 'different-file' }]) {
    const migration = { profiles: [profile], profileIdentities: [{ path: profile, physical: profile, ...extra }] };
    const before = JSON.stringify(migration);
    assert.deepEqual(await validatedMigrationProfiles(migration), [profile]);
    assert.equal(JSON.stringify(migration), before, 'validation leaves historical records unchanged');
  }
});

test('missing and non-directory profiles retain the missing-profile refusal', async (t) => {
  const { root } = await fixture(t);
  const path = join(root, 'absent');
  const migration = { profiles: [path], profileIdentities: [{ path, physical: path }] };
  await assert.rejects(validatedMigrationProfiles(migration), { message: `recorded profile missing: ${path}` });
  await writeFile(path, 'not a directory');
  await assert.rejects(validatedMigrationProfiles(migration), { message: `recorded profile missing: ${path}` });
});

test('a retargeted profile link retains the changed-profile refusal', async (t) => {
  const { root, profile } = await fixture(t);
  const alias = join(root, 'selected'), other = join(root, 'other');
  await mkdir(other);
  await symlink(profile, alias, 'dir');
  const migration = { profiles: [alias], profileIdentities: await captureProfileIdentities([alias]) };
  await rm(alias);
  await symlink(other, alias, 'dir');
  await assert.rejects(validatedMigrationProfiles(migration), /profile identity changed since migration:/);
});

async function legacyTrial(t) {
  const f = await fixture(t);
  await writeFile(join(f.profile, 'rules', 'sample.md'), 'Keep this synthetic instruction.\n');
  const spec = { triggers: [{ kind: 'tool', tool: '^Agent$', unconditional: true }], compliance: { kind: 'none', reason: 'fixture' } };
  await migrateRule(f.profile, 'sample.md', spec, {}, { scope: 'user', configDir: f.profile });
  const ledger = join(f.profile, 'rules-on-demand-ledger.jsonl');
  const migration = JSON.parse((await readFile(ledger, 'utf8')).trim());
  migration.time = '2020-01-01T00:00:00.000Z';
  migration.profileIdentities = migration.profileIdentities.map((row) => ({ ...row, dev: 'renumbered-disk', ino: 'renumbered-file' }));
  const text = JSON.stringify(migration) + '\n';
  await writeFile(ledger, text);
  return { ...f, ledger, text };
}

test('nightly rollback reverts an expired legacy trial after disk renumbering without repairing its record', async (t) => {
  const f = await legacyTrial(t);
  const previous = process.env;
  process.env = cleanEnv({ HOME: f.root, USERPROFILE: f.root, CLAUDE_CONFIG_DIR: f.profile });
  t.after(() => { process.env = previous; });
  const checkQuality = async () => ({ complete: true, scan: {}, coverage: {}, scopes: [] });
  const run = await dailyRollback({ configDirs: [f.profile], projectsDirs: [], project: f.root,
    dataDir: join(f.root, 'quality'), apply: true, runner: runCommand, checkQuality });
  assert.equal(run.code, 0, JSON.stringify(run.result));
  assert.equal(run.result.reverted.length, 1, 'nightly rollback must revert the expired trial despite changed disk and file numbers');
  assert.deepEqual(run.result.attention, []);
  assert.ok((await readFile(f.ledger, 'utf8')).startsWith(f.text), 'the historical migration record is not rewritten');
  assert.equal(await readFile(join(f.profile, 'rules', 'sample.md'), 'utf8'), 'Keep this synthetic instruction.\n');
});
