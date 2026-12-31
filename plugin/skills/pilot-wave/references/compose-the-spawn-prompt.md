This reference belongs to the pilot-wave skill. Its text moved here verbatim from that skill's SKILL.md, so every path and link in it means what it meant there: a link to another reference file resolves from the skill directory (the parent of this references/ folder), and a project or repository path keeps its own base.

## Step 3 — compose the spawn prompt (with model elevation)

Before composing any pilot or orchestrator spawn, run the shipped model resolver CLI:

```bash
node <plugin-root>/bin/wt-pilot-models.mjs
```

It resolves `WT_PILOT_MODEL`, `WT_PILOT_HARD_MODEL`, and `WT_ORCHESTRATOR_MODEL` in that order
from the plugin option, the process environment, the active `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json`
`env` block, or the shipped default (`opus`). The CLI prints each resolved value and its source, then one effort
line per role (`pilotEffort`, `pilotHardEffort`, `orchestratorEffort`) from `WT_PILOT_VARIANT`,
`WT_PILOT_HARD_VARIANT` and `WT_ORCHESTRATOR_VARIANT`.
Use `model=<value>` from that output on the corresponding spawn: `pilot` for an ordinary card,
`pilotHard` when the card is classified hard by the stated criteria, and `orchestrator` for a
wave. The prompt must name the same `model=<value> (source=<env|settings|default>[, effective=<model> via ANTHROPIC_DEFAULT_<ALIAS>_MODEL (<env|settings>)])` — a GPT pilot is the same alias under a profile that remaps it, never a separate runner; never let an
unresolved value inherit the session model. A refused value stops the spawn and names the
opencode-runner follow-up rather than falling back.

⚠ **A `name` on a typed spawn costs you the observer — unless you also pass `isolation`.**

In a session that already has addressable teammates, a named spawn is routed down the
in-process-teammate path, and that path **rebuilds** the agent definition instead of using it:
the `observer:` pairing is never read, `permissionMode` is overwritten, and the definition's
system prompt survives only as an appendix to a generic base prompt. Read from the harness
source (CLI 2.1.220) and confirmed by measurement.

The condition is narrow and invisible at the moment you spawn — the same call keeps everything
in a headless run and loses the observer in an interactive one — so do not reason about
whether it holds. **Two shapes are safe, and both were verified end to end:**

| Shape | Observer | Tools | Your name visible |
|---|---|---|---|
| anonymous (no `name`) | attached | intact | no |
| `name` **+** `isolation` | **attached** | intact | **yes** |
| `name` alone | **dropped** | intact | yes |

`isolation` keeps the spawn on the normal path (the harness's own condition excludes it), so
naming is free again as long as it travels with it. Measured: a named+isolated pilot got its
watchdog 4 seconds after spawn, ran Bash, and had the destructive-action guard refuse a
publish attempt.

Two practical notes on `isolation`, both measured:

- It puts the agent in a worktree of the repo, and **the agent can still create its own**
  worktree on top if its brief calls for one — nested creation works and cleans up. In most
  cases it no longer needs to.
- It requires the **spawning session's** working directory to be inside a git repository, not
  the repo you are targeting. On an umbrella project holding several repos, a spawn succeeds
  or fails depending on where the shell happens to be; the failure is explicit, not silent.

If you spawn anonymously, `SendMessage` still reaches the agent by the agent id the spawn
result gives you.

Spawn the orchestrator (wave) or pilot (single card) via the Agent tool. **Elevate the model
AT SPAWN**: the shipped agent definitions deliberately OMIT a `model:` field. With no pin, the
agent inherits the SESSION's own model — which is available by construction, because it is the
model already running this session. A PINNED `model:`, by contrast, could name a tier the
user's account cannot access, and that hard-fails the spawn. Omitting the pin is therefore what
makes the definition portable; YOU, the spawner, still SHOULD elevate explicitly here — the
Agent tool's `model` parameter overrides the frontmatter, so pin the strongest model you can
reliably call, falling back down the tiers if the top one is not available. **Pass the effort the
resolver printed** (`effort=<value>`) on the same call: the definitions carry one only as the fallback
of a spawn that names none.

One pairing fact behind why adoption is required at all: current Claude Code versions do not
honor the `observer:` frontmatter for plugin-REGISTERED agents — a pilot spawned that way
would run WITHOUT its `pilot-watchdog` observer attached, silently. That is why the pilot
suite ships as templates rather than registered agents: there is no namespaced
"workflow-toolbox:pilot" type to spawn as a fallback, only an adopted copy.
**Resolution rule for every spawn this skill composes: check the project's `.claude/agents/`
first, then the user config dir's `agents/` (`${CLAUDE_CONFIG_DIR:-~/.claude}/agents/`) — if
either carries a `pilot.md` (and, for a wave, a `pilot-orchestrator.md`), spawn the BARE names
(`pilot`, `pilot-orchestrator`). A project copy shadows a user copy of the same name, so keep
ONE adopted copy per name: two copies drift apart silently.**
**When no adopted copy exists in either place, PROPOSE the adoption before spawning anything — don't tell the
user to go do it and don't invent a namespaced type to spawn instead**: explain that without
an adopted copy there is nothing to spawn (the templates are inert on their own), name exactly
what would be installed where (`pilot.md` + `pilot-watchdog.md` — plus `pilot-orchestrator.md`
and `pilot-orchestrator-watchdog.md` for a wave — from the plugin's `agent-templates/`
directory into the project's `.claude/agents/` for one project, or with `--global` into the
user config dir's `agents/` for every project of that profile; bare names, trivially reversible). Make the
copy through the `workflow-toolbox:adopt` skill (`--set agents --install`), NOT a raw
file copy: adopt stamps each copy with a version banner + content fingerprint, so a
later `--check` DETECTS when the plugin has moved ahead of the copy (a hand copy has no
staleness detection). Then spawn the bare names. If the user declines the adoption, this
skill cannot proceed — say so plainly rather than falling back to something that no longer
exists.

What the spawn prompt must carry, and how the agent id reaches the delegate, is written once: in SKILL.md,
Step 3, "The spawn prompt must carry".

For an orchestrator, write the number of pilots it may run at once as a `PILOT-CAP: <n>` line
at column 0. That is the base cap the definition's pace rule moves (no new pilot under slow down,
one above it under take more work); a pacing hook reads the same line.
