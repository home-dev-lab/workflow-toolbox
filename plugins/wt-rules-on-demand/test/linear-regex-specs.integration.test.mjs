import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { safeRegex } from '../hooks/evidence.js';
import { triggerMatches } from '../hooks/trigger-match.js';
import { externalTest } from './external-test.mjs';

const test = externalTest('../../../plugin/rules/', import.meta.url);
function specTrigger(file, entry, flags) {
  const pattern = entry.regex ? safeRegex(file, entry.regex, flags) : null;
  return { kind: entry.kind, regex: pattern, tool: entry.tool ? safeRegex(file, entry.tool) : null,
    input: entry['input-regex'] ? safeRegex(file, entry['input-regex'], flags) : null,
    commandHead: entry['command-head'] === true, onMention: entry.mentions === true };
}

function assertSpecSamples(file, entry, flags) {
  const samples = ['Agent', 'Bash', 'Write', 'wt-lane.mjs', 'pnpm test', 'gh issue', 'jira', 'hello', 'agentId: 123456', 'LIVENESS_AGENT_ID: xyz'];
  for (const source of [entry.regex, entry.tool, entry['input-regex']].filter(Boolean)) {
    const actual = safeRegex(file, source, flags);
    const native = new RegExp(source, flags);
    for (const sample of samples) {
      assert.equal(actual.test(sample), native.test(sample), `${file}: ${source.slice(0, 50)} on ${sample}`);
    }
  }
}

function nativeSpecTrigger(trigger, entry, flags) {
  return { ...trigger, regex: entry.regex ? new RegExp(entry.regex, flags) : null,
    tool: entry.tool ? new RegExp(entry.tool) : null, input: entry['input-regex'] ? new RegExp(entry['input-regex'], flags) : null };
}

function assertEntry(file, entry) {
  const flags = entry.flags ?? '', trigger = specTrigger(file, entry, flags);
  assertSpecSamples(file, entry, flags);
  const nativeTrigger = nativeSpecTrigger(trigger, entry, flags);
  const tools = ['Agent', 'SendMessage', 'Workflow', 'Write', 'Edit', 'MultiEdit', 'Bash', 'Read', 'Task', 'Skill', 'Monitor', 'TaskOutput'];
  const candidates = [
    ...tools.flatMap((tool) => ['.lane/brief.md', 'hooks/example.js', 'MEMORY.md', 'review.md'].map((path) => ({ channel: 'tool', tool, command: 'gh issue', path, input: { command: 'gh issue' } }))),
    ...['git worktree list', 'git merge main', 'pnpm test', 'wt-lane.mjs', 'vitest', 'jira', 'gh issue', 'gh run view 1', 'git push public main', 'curl http://localhost:5174/'].map((command) => ({ channel: 'tool', tool: 'Bash', command, input: { command } })),
    { channel: 'prompt', text: 'Please run tests and review the agent workflow' },
  ];
  let fires = false;
  for (const item of candidates) {
    const expected = triggerMatches(nativeTrigger, item);
    assert.equal(triggerMatches(trigger, item), expected, `${file}: ${entry.kind}`);
    fires ||= expected;
  }
  assert.equal(triggerMatches(trigger, { channel: 'prompt', text: 'completely unrelated' }), triggerMatches(nativeTrigger, { channel: 'prompt', text: 'completely unrelated' }));
  return fires;
}

test('shipped specs compile and each has a firing and non-firing trigger through the real consumer', async (_t, dir) => {
  const files = (await readdir(dir)).filter((file) => file.endsWith('.spec.json'));
  assert.equal(files.length, 19);
  for (const file of files) {
    const spec = JSON.parse(await readFile(new URL(file, dir), 'utf8'));
    let fires = false;
    for (const entry of spec['on-demand'].triggers) fires = assertEntry(file, entry) || fires;
    assert.equal(fires, true, `${file}: no trigger fired in candidate corpus`);
  }
});
