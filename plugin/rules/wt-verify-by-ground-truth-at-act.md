# Verify by ground truth, not plausibility — at act

## A gate is its exit code, never its printed text

**Gate = EXIT CODE. Not printed text.** Redirect command to file. Write `$?` to same file right
after. Read file back.

Never pipe gate. Pipe exit status belong to LAST element. Failing gate piped anywhere report
success.

⚠ Code you read must belong to GATE. Not to thing that ran AFTER. Any command between gate and
read replace value. Wrapper script final `echo` succeed even when gate it wrap failed. Last
command in chain almost always the one whose code survive. Rarely the one that matter.
Real case: batch report `exit 0`. Typecheck had failed `exit 2`. Number read back was wrapper
trailing `echo`, not gate.
**Corroborate with SECOND signal that fail differently** — tool own summary line, failure count,
error marker in log. Read BESIDE code. Not instead of code.
One instrument agree with itself = not corroboration.

## A gate must certify the intended tree

**Exit code: COMMAND, never SUBJECT.** Correctly-read own code, un-piped gate can certify WRONG
TREE: aborted merge leaves subject unchanged; chained gate honestly certifies stale tree.
Before trusting green, establish WHICH TREE ran, separately from "did gate succeed".

**Branch adds tests → merged count STRICTLY GREATER, never merely not-lower.** Equal → merge
never landed, whatever gate code. Enforce mechanically: EXECUTING threshold beats recall.

`wt-merge-chain-guard-hook.mjs` enforces (PreToolUse Bash): journals `git merge` chained to gate/
unclassified command via `&&`, `;`, `|`, `||`, newline; diagnostic read silent but journaled.
Deliberately ignores merge preceded by commands and `git merge --abort/--continue/--quit`:
merge alone, read result, then gate. Additional-context warning, subagents included, if gate
failure cannot stop later `git commit`: gate alone, read exit, then commit, or chain with `&&`.

`wt-piped-gate-exit-code-guard-hook.mjs` enforces (PreToolUse Bash): warns, never blocks, on piped
control gate whose `$?` reads last element's code. Capture: `command > file; echo EXIT=$? >> file`,
or zsh `${pipestatus[1]}`.
