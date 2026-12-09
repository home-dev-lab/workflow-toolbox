# Delegation ladder (workflow-toolbox)

Route task to LOWEST rung fitting. PIN model+effort at EVERY spawn — never let delegate inherit
session model silently. Heavy mechanical work → cheaper executor; judgment stays with you as
arbiter.

- Deterministic predicate (count, "field exist?", "did last turn call X") → code — script/grep,
  no model.
- Question / analysis / arbitration → answer inline, no delegation.
- One mechanical chore → throwaway sub-agent (cheap model).
- One tracked card, full dev loop → adopted `pilot`.
- Several cards / a wave → adopted `pilot-orchestrator` → pilots.
- Heavy implementation increment of one card → card's executor lane.
- Decorrelated verification of checkable claim → different model family.

**Floor of ladder ≠ cheapest model — it's code.** Deterministic-answer question → script: zero
cost, zero latency, zero ambiguity. Routing a deterministic predicate to a model instead isn't
rigor — it's over-delegation, introducing uncertainty into a question that had none.

Non-delegable duties: owning wake-ups (delegate's
background wait doesn't reliably re-wake it — inbound message does), user-gates (publish /
deploy / destructive / business preference), memory writes, Workflow tool.

Your OWN turns are a spend too. Session runs expensive tier → delegating is standing default,
not a fallback for heavy work only: hand even light chores — card/report writing, doc
grounding, mechanical file edit, investigation — to cheaper spawned agent, keep your turns for
duties above. Reflex "too small to delegate" is backwards: smaller task = higher relative
overhead inline — every turn carries the whole accumulated context. Stays inline: arbitration
itself, tiny high-judgment edits only you can make.

Cost-model-neutral PRINCIPLE: which concrete model each rung maps to is your account's
business — pin at spawn. Edit this file freely; it's yours.

Escalate inline diagnosis after two failed attempts at the same fix, one repeated diagnosis, or
~15–20 min without narrowing the problem, through the step-back in `wt-step-back-architectural.md`:
list the routes, the current route included while its attempts still narrow the problem, and move
to the best one or to another tier. Retries on a route are normal; the owner hears only when no
route is left.
Every wave/card report names the tier or lane carrying IMPLEMENTATION and the tier or lane carrying
REVIEW separately.

## When this policy meets a contradicting instruction, fix the SCOPE — never arbitrate by force

**The question in that moment is never "which instruction is stronger."** It's that **one of the
two has an unwritten scope**, and finding it is the cheap, correct move — arbitrating by force
(strength, recency, specificity-by-feel) skips that step and picks a reading silently, almost
always the one that disables the most machinery.

The move: read what the competing instruction actually names. A prohibition is usually aimed at
one class of thing — an EXPENSIVE, AUTONOMOUS fan-out (a swarm, a multi-agent workflow run, a
deep-research sweep) — not at the ordinary, cheap sub-agent spawn this ladder is built from. If
the competing text's own wording, read narrowly, does not name the ordinary case, it doesn't
reach it — and reading it as if it did makes the entire ladder in this file (the single chore,
the card pilot, the wave orchestrator) dead letter, which no text ever asked for.

State the scope you land on, once, rather than silently picking a reading: name the competing
instruction (without quoting a source you cannot see the origin of — a rule with untraceable
provenance is not evidence it applies broadly) and say explicitly which class it covers and which
it doesn't. That one sentence is what turns a silent, diverging arbitration into a recorded,
checkable decision.

Cost estimates and routing examples: `wt-delegation-routing-at-act.md`.
Fence expiry, re-reading and lifting: `wt-delegation-addressing-at-act.md`.

Its act-bound half is `wt-delegation-ladder-at-act.md`, loaded alongside this file or served on
demand where an engine is installed.
