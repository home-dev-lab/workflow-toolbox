import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ledger, migrateRule } from '../scripts/rule-lifecycle-lib.mjs';
import { runScript } from './script-run.mjs';

const spec = { triggers: [{ kind: 'tool', tool: '^Agent$', unconditional: true }], compliance: { kind: 'none', reason: 'fixture' } };
const rollback = new URL('../scripts/rollback-check.mjs', import.meta.url).href;
const MIGRATED = '2026-01-01T00:00:00.000Z';
const ACT_AT = '2026-01-01T00:00:01.000Z';
const lock = { pid: () => 4242, hostname: () => 'fixture-host', now: () => Date.parse(MIGRATED), wait: async () => {}, signal: () => {} };
const migrate = (root, io = {}) => migrateRule(root, 'sample.md', spec, {}, { configDir: join(root, 'config'),
  io: { lock, appendLedger: (root, entry, scope) => ledger(root, entry, scope, () => new Date(MIGRATED)), ...io } });

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'rod-seven-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.claude/rules'), { recursive: true });
  await mkdir(join(root, 'config'));
  return root;
}

test('legacy unattributed deliveries cannot turn a governed act into revert evidence', async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, '.claude/rules/sample.md'), 'Body\n');
  await migrate(root);
  const ledger = join(root, '.claude/rules-on-demand-ledger.jsonl');
  await writeFile(ledger, JSON.stringify({ ...JSON.parse(await readFile(ledger, 'utf8')), state: undefined }) + '\n');
  const identity = `project:${join(root, '.claude/rules-on-demand')}:sample.md`;
  const store = join(root, 'store.json');
  const at = ACT_AT;
  await writeFile(store, JSON.stringify({ sessions: { legacy: { last: at, contexts: { '0': {
    served: { 'sample.md': 1 }, governedActs: [{ rule: 'sample.md', ruleIdentity: identity, at }],
  } } } } }));
  const run = await runScript(rollback, ['--project', root, '--store', store, '--dry-run', '--json'],
    { cwd: root, env: { CLAUDE_CONFIG_DIR: join(root, 'config') }, now: () => new Date(ACT_AT) });
  assert.equal(run.status, 0, run.stderr);
  const [result] = JSON.parse(run.stdout);
  assert.equal(result.action, 'attention');
  assert.equal(result.reason, 'trigger miss unproven: store cannot show non-delivery');
});

test('competing destination arriving at publish survives failed ledger append', async (t) => {
  const root = await fixture(t);
  const source = join(root, '.claude/rules/sample.md');
  const destination = join(root, '.claude/rules-on-demand/sample.md');
  await writeFile(source, 'Body\n');
  await assert.rejects(() => migrate(root, {
    linkDestination: async (temp, target) => {
      assert.equal(target, destination);
      await writeFile(destination, 'OTHER WRITER', { flag: 'wx' });
      return link(temp, target);
    },
    appendLedger: async () => { throw new Error('ledger unavailable'); },
  }), /destination exists/);
  assert.equal(await readFile(destination, 'utf8'), 'OTHER WRITER');
  assert.equal(await readFile(source, 'utf8'), 'Body\n');
});

test('unsupported hard link falls back to exclusive destination create', async (t) => {
  const root = await fixture(t);
  const source = join(root, '.claude/rules/sample.md');
  const destination = join(root, '.claude/rules-on-demand/sample.md');
  await writeFile(source, 'Body\n');
  await migrate(root, {
    linkDestination: async () => { throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }); },
  });
  assert.match(await readFile(destination, 'utf8'), /Body\n$/);
  assert.equal(await readFile(source, 'utf8').catch(() => null), null);
});

test('unsupported hard link still refuses an existing destination', async (t) => {
  const root = await fixture(t);
  const source = join(root, '.claude/rules/sample.md');
  const destination = join(root, '.claude/rules-on-demand/sample.md');
  await writeFile(source, 'Body\n');
  await assert.rejects(() => migrate(root, {
    linkDestination: async (_temp, target) => {
      assert.equal(target, destination);
      await writeFile(destination, 'OTHER WRITER', { flag: 'wx' });
      throw Object.assign(new Error('unsupported'), { code: 'EPERM' });
    },
  }), /destination exists/);
  assert.equal(await readFile(destination, 'utf8'), 'OTHER WRITER');
  assert.equal(await readFile(source, 'utf8'), 'Body\n');
});
