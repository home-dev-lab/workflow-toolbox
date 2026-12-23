# Existing tools before designing

Before designing a new mechanism — a plan, step-back route, script, guard or
orchestrator — search for open-source or operating-system tools that cover all
or part of the job. Ground each candidate in its own documentation.

Before proposing a tool, check the repository's dependency manifest for prior
use or evaluation; consult another project only through its own session or owner.
Reuse the existing configuration and lessons.

Tell the user before the design proceeds which tools fit, what each covers,
what is left to build and your recommendation. Report "none found" too,
with what was searched. Whoever cannot address the user tells the session that
spawned it, or records it at the top of the plan, and goes on without waiting.

Use or extend an existing tool first. Build from scratch only the uncovered
part, or when a fixed project constraint rules a tool out; name that constraint
(for example privacy, supported hosts or quota).

Every plan includes an `## Existing tools` section recording what was searched
and the decision for each tool found. When the plan designs no new mechanism,
give a reasoned `N/A: <reason>` in that section.

For every proposed tool, report measured health read from its repository,
never from memory: whether archived, licence, last release, number of
releases in 12 months, commits in 180 days, open issues, issues
opened and closed in 90 days, and whether a more recent,
better-maintained alternative exists. Give each tool a verdict of
adopt now / trial / reject and say when to integrate it, with the
earliest-paying integration first.

A tool rejected for health remains a reference design. Record, per rejected
tool, inspiration, fork, or nothing, and why. When its licence permits
(MIT, Apache-2.0, BSD) and it covers most of the job, fork, try and adapt
it before writing from scratch.

When asked to inventory home-built mechanisms — scripts, hooks, guards,
runners or selectors — present one table to the user: for each mechanism,
the open-source or native replacement, what maintenance it removes and the
replacement cost. Replace nothing without the user's approval.

Invariant: rebuilding beside a mature tool pays again in review rounds and
defects for what that tool's users have already paid.
