import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { assertProfiles } from '../scripts/profile-check.mjs';

// A synthetic recent day: profile checks never read health, so its value only has to be a valid store key.
export const HEALTH_DAY = '2026-03-14';
export const healthStore = () => JSON.stringify({ health: { days: { [HEALTH_DAY]: { calls: 1 } } } });
export const comparisons = [];

const values = (args, flag) => args.flatMap((arg, i) => arg === flag ? [args[i + 1]] : []);

async function seedHealth(profiles, stores) {
  for (const profile of profiles) {
    const store = join(profile, 'plugins', 'store');
    const backup = `${store}.matrix-backup`;
    let existed = false;
    try { await fs.rename(store, backup); existed = true; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    stores.push({ store, backup, existed });
    await fs.mkdir(store, { recursive: true });
    for (const source of ['local', 'inline']) await fs.writeFile(join(store, `wt-rules-on-demand_${source}-0123456789ab.json`), healthStore());
  }
}

async function restore(stores) {
  for (const { store, backup, existed } of stores) {
    await fs.rm(store, { recursive: true, force: true });
    if (existed) await fs.rename(backup, store);
  }
}

export function policyOutcome(env, policy) {
  return async (primary, mirrors, assumed) => {
    try { await assertProfiles(primary, mirrors, assumed, env, { ...policy, warn: () => {} }); return 'ALLOW'; }
    catch { return 'REFUSE'; }
  };
}

// Health presence must never change a migrate --user outcome; the row's stores are restored either way.
export async function compareHealth(args, outcome) {
  const primary = values(args, '--config-dir')[0];
  const profiles = [primary, ...values(args, '--mirror-dir')];
  const stores = [];
  try {
    await seedHealth(profiles, stores);
    const present = await outcome(primary, profiles.slice(1), values(args, '--assume-loaded'));
    for (const { store } of stores) await fs.rm(store, { recursive: true, force: true });
    const absent = await outcome(primary, profiles.slice(1), values(args, '--assume-loaded'));
    comparisons.push({ args, present, absent });
    assert.equal(present, absent, `health presence must never change a fixture outcome:\nrow=${JSON.stringify(args)}\nwith health=${present}\nwithout health=${absent}`);
  } finally { await restore(stores); }
}
