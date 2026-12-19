import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { frontmatter, splitRuleIdentity } from '../scripts/rule-lifecycle-lib.mjs';

const rollback = fileURLToPath(new URL('../scripts/rollback-check.mjs', import.meta.url));
const spec = { triggers: [{ kind: 'tool', tool: '^Agent$', unconditional: true }], compliance: { kind: 'check', check: 'agent-model' } };

beforeEach((t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  t.mock.method(performance, 'now', () => 0);
});

// Run the original unconditional CLI body with its actual filesystem imports and an isolated host.
async function runRollback(project, store) {
  const source = await readFile(rollback, 'utf8');
  const bindings = {};
  for (const match of source.matchAll(/^import \{ ([^}]+) \} from '([^']+)';$/gm)) {
    const imported = await import(new URL(match[2], pathToFileURL(rollback)).href);
    for (const name of match[1].split(', ')) bindings[name] = imported[name];
  }
  let stdout = '', stderr = '';
  const process = { argv: ['node', rollback, '--project', project, '--store', store, '--dry-run', '--json'],
    env: { HOME: project, CLAUDE_CONFIG_DIR: join(project, 'config') }, cwd: () => project, exitCode: 0,
    exit: (status) => { throw new Error(`unexpected exit ${status}`); } };
  const qualityDataDir = bindings.qualityDataDir;
  bindings.qualityDataDir = (config) => qualityDataDir(config, process.env);
  const console = { log: (text) => { stdout += `${text}\n`; }, error: (text) => { stderr += `${text}\n`; } };
  // Only the committed rollback entry is executable; fixture contents remain filesystem data.
  // eslint-disable-next-line sonarjs/code-eval
  await runInNewContext(`(async () => {${source.replace(/^#![^\n]*\n/, '').replace(/^import .*\n/gm, '')}\n})()`,
    { ...bindings, process, console, Date });
  return { status: process.exitCode, stdout, stderr };
}

// macOS hands out temp dirs under /var, whose real path is /private/var; Windows can hand out a short 8.3 name
// (RUNNER~1) whose real path is the long one. The hook records the path it saw; the CLI resolves real paths. Reproduce
// that difference on Linux by recording identities through a symlinked alias of the project root.
async function aliasedProject(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'rod-alias-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const real = join(base, 'real');
  const alias = join(base, 'alias');
  await mkdir(join(real, '.claude/rules-on-demand'), { recursive: true });
  await symlink(real, alias, 'dir');
  await writeFile(join(real, '.claude/rules-on-demand/sample.md'), `${frontmatter(spec)}Body\n`);
  // Alias/compliance compatibility is independent of provisional exposure requirements.
  const ledger = join(real, '.claude/rules-on-demand-ledger.jsonl');
  await writeFile(ledger, JSON.stringify({ action: 'migrate', rule: 'sample.md', time: '2027-01-15T08:00:00.000Z' }) + '\n');
  return { real, alias, aliasIdentity: `project:${join(alias, '.claude/rules-on-demand')}:sample.md` };
}

test('store-only attention holds when the store recorded the project through a path alias', async (t) => {
  const f = await aliasedProject(t);
  const store = join(f.real, 'store.json');
  const at = new Date(Date.now() + 1000).toISOString();
  await writeFile(store, JSON.stringify({ sessions: { s: { last: at, contexts: { '0': { governedActs: [{ ruleIdentity: f.aliasIdentity, at }] } } } } }));
  const result = await runRollback(f.real, store);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).map((row) => row.action), ['attention']);
});

test('aliased verdict identities still count toward a rollback decision', async (t) => {
  const f = await aliasedProject(t);
  const store = join(f.real, 'store.json');
  const line = () => JSON.stringify({ rule: 'sample.md', ruleIdentity: f.aliasIdentity, verdict: 'not followed', decidedAt: new Date(Date.now() + 1000).toISOString() });
  await writeFile(store, JSON.stringify({ 'compliance-verdicts-jsonl': Array.from({ length: 5 }, line).join('\n') }));
  const result = await runRollback(f.real, store);
  assert.equal(result.status, 0, result.stderr);
  // The aliased rows are counted; store-only evidence has no static baseline, so the rule is flagged, never reverted.
  const [row] = JSON.parse(result.stdout);
  assert.equal(row.applicable, 5);
  assert.equal(row.action, 'attention');
  assert.match(row.reason, /no static baseline/);
});

test('a Windows rule identity splits on its outer separators, not the drive colon', () => {
  const dir = win32.join('C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\p', '.claude', 'rules-on-demand');
  assert.deepEqual(splitRuleIdentity(`project:${dir}:sample.md`), { scope: 'project', dir, name: 'sample.md' });
  assert.deepEqual(splitRuleIdentity('user:/home/u/.claude/rules-on-demand:a.md'), { scope: 'user', dir: '/home/u/.claude/rules-on-demand', name: 'a.md' });
  assert.equal(splitRuleIdentity('no-separators'), null);
});
