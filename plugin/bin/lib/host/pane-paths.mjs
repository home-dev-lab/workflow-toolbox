// Pure display projection: do not resolve or normalize away recorded path segments.
export function actorWorktreeName(value) {
  const worktree = String(value || '').replaceAll('\\', '/');
  if (worktree.includes('/worktrees/')) return worktree.slice(worktree.lastIndexOf('/worktrees/') + 11);
  let end = worktree.length;
  while (end > 0 && worktree[end - 1] === '/') end -= 1;
  return worktree.slice(0, end).split('/').at(-1) || null;
}
