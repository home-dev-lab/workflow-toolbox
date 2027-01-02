// Integration: the real git binary is the purpose here. extractCases' default git adapter (no `git` option) must read
// a rule's committed version from a real repository; every other extraction case injects a git double.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { extractCases } from '../scripts/judge-extract.mjs';
import { judgeCases } from '../scripts/judge-cases.mjs';

const source = (kind = 'tool', name = 'Agent') => {
  const head = kind === 'tool' ? `tool: '^${name}$'\n      unconditional: true` : "regex: 'checkpoint'";
  return `---\non-demand:\n  triggers:\n    - kind: ${kind}\n      ${head}\n---\nDo it.`;
};
async function fixture(t, records, rule = source()) {
  const root = await mkdtemp(join(tmpdir(), 'judge-structural-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rules = join(root, 'rules'), transcript = join(root, 'session.jsonl');
  await mkdir(rules); await writeFile(join(rules, 'r.md'), rule);
  await writeFile(transcript, records.map((r) => typeof r === 'string' ? r : JSON.stringify(r)).join('\n') + '\n');
  return { root, rules, transcript, out: join(root, 'output'), casesFile: join(root, 'cases.jsonl') };
}
const serve = (id, text = 'Do it.') => ({ type: 'attachment', timestamp: '2026-01-01T00:00:00Z', attachment: { type: 'hook_additional_context', ...(id ? { toolUseID: `${id}-context` } : {}), content: `<rule name="r.md">${text}</rule>` } });
const call = (...ids) => ({ type: 'assistant', message: { content: ids.map((id) => ({ type: 'tool_use', id, name: 'Agent', input: {} })) } });
const result = (...ids) => ({ type: 'user', message: { content: ids.map((id) => ({ type: 'tool_result', tool_use_id: id, content: `result ${id}` })) } });
const extract = (f) => extractCases({ transcripts: [f.transcript], rulesDirs: [f.rules], configDir: f.root });
const readRows = async (path) => (await readFile(path, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);

test('owned excerpts alone cannot bypass overlapping serves or id-less attachment ownership', async (t) => {
  const f = await fixture(t, []);
  const git = (...args) => {
    // The fixture requires the installed git binary to create readable history in its temporary repo.
    // eslint-disable-next-line sonarjs/no-os-command-from-path
    const run = spawnSync('git', ['-C', f.rules, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0', GIT_AUTHOR_DATE: '2025-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2025-01-01T00:00:00Z' } });
    assert.equal(run.status, 0, run.stderr);
  };
  git('init', '-q'); git('add', 'r.md'); git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'rule');
  for (const [label, records, reason] of [
    ['overlap', [call('a', 'b'), serve('a'), serve('b'), result('a', 'b')], /ambiguous overlapping serves/],
    ['id-less', [serve(''), call('a'), result('a')], /id-less attachment owner ambiguous/]
  ]) {
    await t.test(label, async () => {
      await writeFile(f.transcript, records.map(JSON.stringify).join('\n') + '\n');
      const cases = await extract(f);
      assert.ok(cases.length > 0, label);
      assert.ok(cases.every((item) => item.governedActs > 0 && item.excerpt.trim() && item.triggerSource.startsWith('git ')), label);
      await writeFile(f.casesFile, cases.map(JSON.stringify).join('\n') + '\n');
      const run = await judgeCases({ casesFile: f.casesFile, out: f.out, runner: forbiddenRunner(label) });
      assert.ok((await readRows(run.path)).every((row) => row.verdict === 'undecidable' && row.decidedBy === 'code' && reason.test(row.reason)), label);
    });
  }
});
import { forbiddenRunner } from './report-stand-ins.mjs';
