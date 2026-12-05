import assert from 'node:assert/strict';
import { test } from 'node:test';
import { actorWorktreeName } from '../../../../plugin/bin/lib/host/pane-paths.mjs';

test('recorded actor paths keep their POSIX and Windows display spelling', () => {
  for (const [value, expected] of [
    ['/project/.claude/worktrees/topic/nested', 'topic/nested'],
    ['C:\\project\\.claude\\worktrees\\topic\\nested', 'topic/nested'],
    ['/project/topic/', 'topic'],
    ['C:\\project\\topic\\', 'topic'],
    ['/worktrees/first/worktrees/last', 'last'],
    ['/worktrees/', ''],
    ['', null],
    [undefined, null],
  ]) assert.equal(actorWorktreeName(value), expected);
});
