import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertProfiles } from '../scripts/profile-check.mjs';
import { claudeVersion, modsOnByDefault } from '../scripts/claude-version.mjs';
import { installFixture } from '../test-support/profile-fixture.mjs';

// Claude Code 2.1.287 loads mods (Function Hooks plugins) by default and ignores CLAUDE_CODE_ENABLE_FUNCTION_HOOKS.
// The profile check requires readable enablement and engine presence, independent of prior activity.

const OLD = { CLAUDE_CODE_EXECPATH: '/opt/claude/versions/2.1.286' };
const NEW = { CLAUDE_CODE_EXECPATH: '/opt/claude/versions/2.1.287' };
// Health days are fixture data only: the profile check never reads the clock or the health store.
const RECENT_DAY = '2027-01-15';
const STORE = 'wt-rules-on-demand_inline-0123456789ab.json';

test('claudeVersion reads the running binary from CLAUDE_CODE_EXECPATH, then AI_AGENT, else unknown', () => {
  assert.deepEqual(claudeVersion({ CLAUDE_CODE_EXECPATH: '/home/u/.local/share/claude/versions/2.1.287' }), { version: '2.1.287', source: 'CLAUDE_CODE_EXECPATH' });
  assert.deepEqual(claudeVersion({ CLAUDE_CODE_EXECPATH: 'C:\\Users\\u\\.local\\share\\claude\\versions\\2.1.290.exe' }), { version: '2.1.290', source: 'CLAUDE_CODE_EXECPATH' });
  assert.deepEqual(claudeVersion({ CLAUDE_CODE_EXECPATH: '/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js', AI_AGENT: 'claude-code_2-1-288_agent' }), { version: '2.1.288', source: 'AI_AGENT' });
  assert.deepEqual(claudeVersion({ CLAUDE_CODE_EXECPATH: '/v/2.1.287', AI_AGENT: 'claude-code_2-1-287_agent' }), { version: '2.1.287', source: 'CLAUDE_CODE_EXECPATH' });
  assert.equal(claudeVersion({ CLAUDE_CODE_EXECPATH: '/v/2.1.287', AI_AGENT: 'claude-code_2-1-278_agent' }), null, 'two sources that disagree are unknown');
  assert.equal(claudeVersion({ AI_AGENT: 'claude-code_2-1-287_other' }), null);
  assert.equal(claudeVersion({ AI_AGENT: 'gh-copilot' }), null);
  assert.equal(claudeVersion({}), null);
});

test('modsOnByDefault: 2.1.287 and later are on, earlier builds are not, unknown stays unknown', () => {
  assert.equal(modsOnByDefault('2.1.286'), false);
  assert.equal(modsOnByDefault('2.1.287'), true);
  assert.equal(modsOnByDefault('2.1.1000'), true);
  assert.equal(modsOnByDefault('2.2.0'), true);
  assert.equal(modsOnByDefault('3.0.0'), true);
  assert.equal(modsOnByDefault('1.9.999'), false);
  assert.equal(modsOnByDefault(null), null);
  assert.equal(modsOnByDefault('not-a-version'), null);
});

// The profile check the `migrate --user` CLI runs first, with the CLI's arguments: no mirrors, no assumed
// directories. Environment, managed policy and the warning sink are injected; mods-default.integration covers
// the CLI wiring (refusal stops the migration, acceptance migrates).
async function profile(t) {
  const root = await mkdtemp(join(tmpdir(), 'rod-mods-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config');
  const storeDir = join(config, 'plugins', 'store');
  await mkdir(config, { recursive: true });
  await installFixture(config);
  const settings = (value) => writeFile(join(config, 'settings.json'), JSON.stringify(value));
  const storeRaw = async (days, name = STORE) => {
    await rm(storeDir, { recursive: true, force: true });
    await mkdir(storeDir, { recursive: true });
    await writeFile(join(storeDir, name), JSON.stringify({ served: {}, health: { days } }));
  };
  const store = (days, name) => storeRaw(Object.fromEntries(days.map((day) => [day, { calls: 1, errors: 0, totalMs: 1, slow: 0, maxMs: 1 }])), name);
  const warnings = [];
  const options = { managedFile: join(root, 'absent-managed', 'managed-settings.json'), warn: (message) => warnings.push(message) };
  const check = (env) => assertProfiles(config, [], [], { CLAUDE_CONFIG_DIR: config, ...env }, options)
    .then(() => ({ accepted: true, message: '' }), (error) => ({ accepted: false, message: error.message }));
  return { settings, store, storeRaw, check, warnings };
}
const enabled = { enabledPlugins: { 'wt-rules-on-demand@local': true }, pluginConfigs: { 'wt-rules-on-demand@local': { options: { enabled: true } } } };

test('old build (2.1.286) without the variable is refused; with it, accepted', async (t) => {
  const p = await profile(t);
  await p.settings(enabled);
  const refused = await p.check(OLD);
  assert.equal(refused.accepted, false);
  assert.match(refused.message, /Function Hooks not known to be on: Claude Code 2\.1\.286/);
  await p.settings({ ...enabled, env: { CLAUDE_CODE_ENABLE_FUNCTION_HOOKS: '1' } });
  assert.deepEqual(await p.check(OLD), { accepted: true, message: '' });
  assert.ok(p.warnings.length > 0 && p.warnings.every((message) => /unexamined/.test(message)), 'each check names the unexamined policy sources');
});

test('new build (2.1.287) without the variable is accepted', async (t) => {
  const p = await profile(t);
  await p.settings(enabled);
  assert.deepEqual(await p.check(NEW), { accepted: true, message: '' });
});

test('unknown version: refused without the variable and names the assumption limit, accepted with it', async (t) => {
  const p = await profile(t);
  await p.settings(enabled);
  const run = await p.check({});
  assert.equal(run.accepted, false);
  assert.match(run.message, /version unknown/);
  assert.match(run.message, /--assume-loaded/);
  assert.deepEqual(await p.check({ CLAUDE_CODE_ENABLE_FUNCTION_HOOKS: '1' }), { accepted: true, message: '' });
});

test('listed in enabledPlugins but the engine option is not on: refused', async (t) => {
  const p = await profile(t);
  await p.settings({ enabledPlugins: enabled.enabledPlugins });
  const run = await p.check(NEW);
  assert.equal(run.accepted, false);
  assert.match(run.message, /engine not enabled/);
});

test('an explicit engine-off wins over recent activity', async (t) => {
  const p = await profile(t);
  await p.store([RECENT_DAY]);
  await p.settings({ pluginConfigs: { 'wt-rules-on-demand@inline': { options: { enabled: false } } } });
  const run = await p.check(NEW);
  assert.equal(run.accepted, false);
  assert.match(run.message, /engine switched off/);
});

test('health evidence from a plugin source disabled in enabledPlugins does not count; disableAllHooks always refuses', async (t) => {
  const p = await profile(t);
  await p.store([RECENT_DAY], 'wt-rules-on-demand_my-market-0123456789ab.json');
  await p.settings({ enabledPlugins: { 'wt-rules-on-demand@my-market': false } });
  assert.match((await p.check(NEW)).message, /plugin not enabled in settings\.json/);
  await p.settings({ disableAllHooks: true });
  assert.match((await p.check(NEW)).message, /disableAllHooks/);
});
