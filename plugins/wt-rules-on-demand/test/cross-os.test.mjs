import { test } from 'node:test';
import assert from 'node:assert/strict';
import { win32 } from 'node:path';
import { splitRuleIdentity } from '../scripts/rule-lifecycle-lib.mjs';

test('a Windows rule identity splits on its outer separators, not the drive colon', () => {
  const dir = win32.join('C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\p', '.claude', 'rules-on-demand');
  assert.deepEqual(splitRuleIdentity(`project:${dir}:sample.md`), { scope: 'project', dir, name: 'sample.md' });
  assert.deepEqual(splitRuleIdentity('user:/home/u/.claude/rules-on-demand:a.md'), { scope: 'user', dir: '/home/u/.claude/rules-on-demand', name: 'a.md' });
  assert.equal(splitRuleIdentity('no-separators'), null);
});
