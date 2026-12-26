import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { privateAdoptCli, privateAdoptEnv } from './helpers/private-adopt-cli.js'

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const SCRIPT = join(ROOT, 'plugin/skills/adopt/scripts/install.mjs')
const RULES = [
  'wt-concurrent-sessions-worktree',
  'wt-delegation-ladder',
  'wt-proportionate-verification',
  'wt-sdlc',
  'wt-task-tracking',
  'wt-verify-by-ground-truth',
] as const
const ACT_RULES = [
  'wt-concurrent-sessions-worktree',
  'wt-delegation-ladder',
  'wt-proportionate-verification',
  'wt-sdlc',
  'wt-task-tracking',
  'wt-verify-by-ground-truth',
] as const
const SPLIT_LOCKS = {
  'wt-concurrent-sessions-worktree': { lines: 53, union: '94fd849c0f35b3c3e8fea29371ded3ebbad866f15fa59f1367e885ca5f55ada6', core: '8937b8dff80951f1d687e20488e697b41c1976e684871a18dce313212674bc55', act: 'be2414462b4f360d6136234641cdf361171bed524a242dcb0fdfe0970d129ab2' },
  // Current split-byte inventory moves with the ladder's reviewed new-route escalation wording.
  'wt-delegation-ladder': { lines: 197, union: '1671de5a14fc2b34b2b97e299e151ffdc7ff8c6387348245b3557220c9858fd6', core: '4855c766802b498b48d963c367987513414d02f8a762282ac01d3b1498d0f524', act: '1460f1a92bd0e061c71b577c882a7b14d2023e1a8aceda3d163f750d7ba42c68' },
  // Eight inline levers became headings, adding five nonblank lines; subset proof is in .lane/subset.log.
  'wt-proportionate-verification': { lines: 135, union: 'b958c4324042132d4ea0d7cf095637ec514c7fa7ead583826600f85d51ef6ee8', core: 'e3a38aad95c8bf652fb2bb5e6897c198fca109972e77c24132405699981a0680', act: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' },
  'wt-sdlc': { lines: 84, union: '5c8f577d28fefb30dd3116818c83b5e4cd4f8690f3c459129d25b39fcfb509b3', core: '00f1aa92edb29e139bb03bf447395c13ea6de192322b7698bb3bda534fac83a9', act: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' },
  'wt-task-tracking': { lines: 64, union: '4596f598a9972d55a6c821142378883eb5b5d1c64a1956bcb4552e9bd3605931', core: '9bf7869dc1535f99c3380e6a6e29e594fc49796b40991477b9ae00474bed0524', act: '49dce9023c7cc951fd0a1af3e42f8ca055961cfd6f4a79bed954d15ee8f8bdd7' },
  'wt-verify-by-ground-truth': { lines: 185, union: 'ad2b4ff26b08f5fb1df60eb82cea4e85e0aa3befa13314b776f57706dcd1d681', core: 'de00f4263b887b4b4590875ecbb53799370e7b9637064fdb88ac804caa6eb070', act: 'fc3220e0a922017eeadcf5377a8590563e67e79b33e48ee3d2798b804db5fa39' },
} as const
// Frozen from `git show 434b5cf2^:plugin/rules/<name>.md`, before the split.
const ORIGINAL_RULE_FIXTURE = {
  'wt-concurrent-sessions-worktree': { count: 7, union: '9a774e8cd7b092d0d15f3bf5e875759cbfd9916244ed37999adab7a1e4e1d4eb' },
  'wt-delegation-ladder': { count: 92, union: '7993b1d170c32aeb750f020a46f855d2cd3f084d8aec669b2336d4a3fb84ca95' },
  'wt-proportionate-verification': { count: 26, union: '8deb93f4a8a0c2c6191428d8e4adff9ba87e6ad17895f8e417a2a8602c2ef514' },
  'wt-sdlc': { count: 33, union: '2d26e483886d18200accf9b32252f8ad967fb8633d715fba180850cddd389561' },
  'wt-task-tracking': { count: 14, union: 'cb744c35ca8fc939bb340ecdfd7d73b275d97a0c1a251fddb3cc46781af34f9d' },
  'wt-verify-by-ground-truth': { count: 58, union: '76354be330b71110c5942bd60fb66dbfbfbd0b668c06d46f332028f268afdc43' },
} as const
const INTENDED_REWORDINGS: Partial<Record<typeof RULES[number], Array<{ original?: string, replacement?: string, reason: string }>>> = {
  'wt-concurrent-sessions-worktree': [{ replacement: '81a8f744ca67daabd3935269eeee23fee18b43028e79d34c5f1b0b1a2e81496b', reason: 'Keep the pre-edit isolation decision in CORE while detailed procedures remain act-bound.' }],
  'wt-delegation-ladder': [{ original: 'dd43326cc967840a1b75ec45a81df9341c762c55ccb0b64a1a5ed5f1df2202c8', replacement: '1863be732237839d5b00dbe1674182243dc3337d9cbb894244d9b435da510620', reason: 'Rationale pointer removed with the retired rationale files (card 1871370375661618822).' }],
  'wt-sdlc': [{ original: 'dd778e92f5ea2be65f38c3f347147e6c6e459b89a879936a07ece01f59f78e51', reason: 'Standalone rationale pointer paragraph deleted with the retired rationale files (card 1871370375661618822).' }],
  'wt-verify-by-ground-truth': [
    { original: '01352201c89226f231c65f565b157437c7809504628e5e07a620c57f45f0bc7f', replacement: '8cbcc46abd5d0bfb7ed8e976d5889a9bce417634ba149bfea1ff8315d96cd061', reason: 'Retain the reviewed same-capture-path clarification; the control reference is restored.' },
    { original: 'c9021da1f771bdfd33466c496770783e49bbb09c5eca37a16899f928f65fa962', replacement: 'd2bffa0877373c83293082674c62078dd9f9596441599754de2680367272835a', reason: 'Merge-chain rationale pointer removed with the retired rationale files (card 1871370375661618822).' },
    { original: '54510d09c69bb33c533f6f90c70512c6dff1f223d60b2c98f4a48a0ab66ae29a', replacement: '07bfeb883f27d487efd55da0bd71100505e8d2f12a92470d2964d932db2be15d', reason: 'Seam-review rationale pointer removed with the retired rationale files (card 1871370375661618822).' },
  ],
}

const digest = (lines: string[]) => createHash('sha256').update(lines.join('\n')).digest('hex')
const nonBlank = (file: string) => readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
const paragraphs = (file: string, generated: RegExp) => readFileSync(file, 'utf8')
  .replace(/^<!-- embedded-copy:mutation-red-proof:(?:start|end) -->\n?/gm, '')
  .trim()
  .split(/\n\s*\n/)
  .slice(1)
  .filter((paragraph) => !generated.test(paragraph))

// The act-bound half of wt-verify-by-ground-truth, beside the gate file that keeps the rule's name.
const VERIFY_FAMILY = ['wt-seam-review', 'wt-loaded-subject', 'wt-delegate-report', 'wt-claims-match-code', 'wt-hosted-platform', 'wt-shipping-verdict'] as const
type Trigger = { kind?: string, regex?: string, tool?: string, flags?: string, 'input-regex'?: string, unconditional?: boolean, 'before-first-act'?: boolean }
const RIDE_ALONG: Record<string, (trigger: Trigger) => string | undefined> = {
  'wt-verify-by-ground-truth': () => 'Verification guidance governs reading the result.',
  'wt-loaded-subject': () => 'Verification guidance governs reading the result.',
  'wt-hosted-platform': () => 'Verification guidance governs reading the result.',
  'wt-delegate-report': () => 'Spawn-result guidance remains available without blocking delegation.',
  'wt-sdlc': (trigger) => trigger.tool === '^(?:Write|Edit|MultiEdit|NotebookEdit)$' ? 'An edit is undone by an edit.' : undefined,
  'wt-claims-match-code': () => 'An edit is easy to correct, so its guidance does not cost a second call.',
  // A push of a working branch is routine; the publish and release trigger beside it refuses.
  'wt-shipping-verdict': (trigger) => trigger['before-first-act'] ? undefined : 'A push is read beside its result.',
}
const rideAlongReason = (name: string, trigger: Trigger): string | undefined => RIDE_ALONG[name]?.(trigger)
const COMMAND_HEAD = String.raw`^(?:(?:(?:[^'";&|()\n]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')*(?:;|&&|\|\||\||&(?!&)|\()\s*)|(?:[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s;&|()]+))\s+|(?:timeout(?:(?:\s+(?:-s|--signal|-k|--kill-after)\s+\S+|\s+--(?:signal|kill-after)=\S+|\s+--(?:foreground|preserve-status|verbose))*)\s+\S+|nice(?:\s+(?:-[^\s]+|\d+))*|time|nohup|setsid|sudo(?:\s+(?:-[ugChpRT]\s+\S+|--(?:user|group|close-from|host|prompt|role|type)(?:=\S+|\s+\S+)|-[^\s]+))*|npx|pnpm\s+exec|env(?:\s+(?:-[uC]\s+\S+|--(?:unset|chdir)(?:=\S+|\s+\S+)|-[^\s]+|[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s;&|()]+)))*)\s+|(?:ba)?sh\s+-c\s+['"]\s*|(?:if|then|do|else|elif|while|until)\s+|\{\s*|!\s*)*`
type ActRule = typeof ACT_RULES[number] | typeof VERIFY_FAMILY[number]
const triggersFor = (name: ActRule) => JSON.parse(
  readFileSync(join(ROOT, 'plugin/rules', `${name}-at-act.spec.json`), 'utf8'),
)['on-demand'].triggers as Trigger[]
const matchesBash = (name: ActRule, command: string) => triggersFor(name)
  .some((trigger) => trigger.kind === 'bash' && new RegExp(trigger.regex ?? '', trigger.flags).test(command))

const MOVED_BLOCKS = [
  ['wt-proportionate-verification', 'wt-proportionate-verification', `### 3. Hypothesis independence.
Each verifier construct its OWN explanation BEFORE seeing anyone
else's, and state what it could NOT verify. Verifier handed a conclusion to check is anchored on
it.`],
  ['wt-proportionate-verification', 'wt-proportionate-verification', `### 4. Information diversity.
Different sources, tools, slices. Shared source list cap coverage at
what it happened to include.`],
  ['wt-proportionate-verification', 'wt-proportionate-verification', `### 5. Functional diversity.
Distinct lenses, distinct objectives (correctness, security,
performance, does-it-reproduce). Not N identical reviewers.`],
  ['wt-proportionate-verification', 'wt-proportionate-verification', `### 6. Model-family diversity — ONE axis among these. NOT the master lever.
Real and worth using, documented reason: LLM judges score their OWN outputs higher AND rate
same-family outputs higher — >5000 prompt-completion pairs against expert human annotation, nine
judges (arXiv:2508.06709). Same-family verifier is not merely blind in same places. It is BIASED
IN FAVOUR of the work.
But different family does NOT buy independence on every axis. Two different families can share a
ROLE-LEVEL blind spot — severity ranking is the observed one: one lane flatten it, another is
unstable across runs on the same input.`],
  ['wt-proportionate-verification', 'wt-proportionate-verification', `## Never buy independence then spend it on a debate

Verdicts are collected in PARALLEL and in ISOLATION. Moment one verifier see another's answer, the
independence you paid for is GONE. It does not degrade gracefully.
Inter-agent sycophancy collapse debate into premature consensus before the correct conclusion is
reached. Measured multi-agent debate under it score LOWER than a single agent on the same task,
through distinct debater-driven and judge-driven failure modes (arXiv:2509.23055).
So: no sequential rounds where agents read each other. No "reviewer 2 comments on reviewer 1". No
consensus-seeking step. Aggregate MECHANICALLY (majority, or any-critical-wins). Arbiter resolve
the disagreement — **disagreement is the signal you were buying**, not a defect to smooth away
before reporting.

Cross-family verifier has no project context. Weight its findings BY TYPE: high signal on
checkable / reproducible-crash issues, low on "this convention is wrong". It is INPUT, never an
autonomous verdict. You stay arbiter. A verdict contradicting your richer in-context read does not
auto-win.`],
  ['wt-sdlc', 'wt-sdlc', `## Plan, task, and test

Before non-trivial coding, state the problem, expected behavior, affected areas, strategy,
tests, validation, and risks. Break work into dependency-ordered tasks; mark each complete only
after its own verification passes.

Use red, green, refactor where practical. A bug fix carries a regression test that fails before
the fix and passes after it. When strict TDD is impractical, tests still accompany the change;
do not retrofit a superficial test merely to satisfy the protocol.`],
  ['wt-sdlc', 'wt-sdlc', `Make the simplest correct change using the project's conventions. Do not add unrelated changes,
duplication, or abstractions that the problem does not require.`],
  ['wt-sdlc', 'wt-sdlc', `Tests cover relevant happy paths, branches, boundaries, invalid input, expected failures, and
regressions. A coverage number without a measuring gate is not evidence. For affected
user-facing flows, exercise the real UI end to end: primary flow, validation errors, navigation,
state, negative cases, and touched existing scenarios.`],
  ['wt-sdlc', 'wt-sdlc', `An agent or skill shipped to act on another project is e2e'd from that project's own session:
deploy it to the copy that project runs, then have that session invoke it. A run driven from the
builder's session proves the tool, not the agent; the builder never applies the agent's output to
the other project itself.`],
  ['wt-sdlc', 'wt-sdlc', `Observe an assumption about the host before building anything on it; treat the observation as
evidence, not the assumption as a premise.`],
  ['wt-sdlc', 'wt-sdlc', `## Revise only blocking critic findings

Revise only for the blocking findings. Keep every previously accepted part unchanged. Do not
restart the plan from scratch. For each blocking finding, state what changed.`],
  ['wt-sdlc', 'wt-sdlc', `## Proportionality

| Change range | Required judgment shape |
| --- | --- |
| Feature, production logic, or high risk | Full five-lens review plus independent refuter |
| Follow-up implementing an approved finding | One targeted independent verifier, or the arbiter's diff-read plus gates, stated explicitly |
| Test-only or docs-only | Diff-read plus gates; no agents |

Classify mechanically, not by feel: the lightweight range requires at most three files, at most
one hundred lines, no untested caller, and no risk category. Otherwise use the higher range.`],
  ['wt-verify-by-ground-truth', 'wt-claims-match-code', `## Summary asserting a guarantee is verified against its body, SAME pass

Docstring, header, comment claim a PROPERTY — "this path is literal", "cursor derive from
acknowledgements", "return everything after X"? Read the body under it before moving on. Not
later. Not as review step. Same pass — claim and code diverge at the moment code change and claim
does not.

Failure is not carelessness. Treating it as carelessness is why it repeat. Rewrite body, then
adjust summary → you describe what you INTENDED, not what you WROTE. That summary is exactly what
next reader trust when checking quickly. So it mislead exactly when it matter.

This is a GESTURE. No suspicion needed. No knowledge of code history needed. Tell that it is
needed: the sentence is reassuring.`],
  ['wt-verify-by-ground-truth', 'wt-hosted-platform', `**Claim about what a PLATFORM does — CI trigger fired, webhook did not, rate limit hit, permission
refused? Deciding source is THAT PLATFORM's reference.** Your repository, your logs, your event
metadata say what YOU did. They never say what the platform does with it. So the sentence tying the
two together is INVENTED — and invented confidently, because every fact under it is true and
correctly read.`],
  ['wt-verify-by-ground-truth', 'wt-hosted-platform', `⚠ **Tell is grammatical, needs no suspicion**: a sentence of the form *"it must have fired because
<something I changed>"* about a system whose rules you have not read this turn.`],
  ['wt-verify-by-ground-truth', 'wt-hosted-platform', `⚠ **Corollary, and it is what makes this expensive**: a correction built the same way inherits the
same defect. It READS as progress, because each version fits more evidence than the last. Two wrong
explanations in a row is the signature — stop building the third from the same material.`],
  ['wt-verify-by-ground-truth', 'wt-shipping-verdict', `**High impact or high risk — guard, safety mechanism, money, security, data loss, availability,
published surface — answer all three:**
1. Was the failure it prevent actually exercised? Not happy-path test written from same
   understanding as the code.
2. Did it run under real conditions and volume, or only fixtures? Name which.
3. What can go wrong in the MECHANISM itself? Not the problem it address.
Shipping with a "no" is legitimate. Letting reader assume the questions were asked is not.
Say which of the three you can answer and which you cannot, SAME prominence as result.
Check deferred to later step is NOT done until that step own record name it. Read executing
system trace. Never a summary silence.`],
  ['wt-verify-by-ground-truth', 'wt-shipping-verdict', `**Guard with wrong model of system it protect does not degrade. It INVERTS.** It grant confidence
exactly when guarded thing is about to break. That is why question 3 check the mechanism, not the
hazard.`],
  ['wt-delegation-ladder', 'wt-delegation-routing', `Compose pilot/orchestrator spawn (environment brief + model elevation) via
\`workflow-toolbox:pilot-wave\` skill.`],
  ['wt-delegation-ladder', 'wt-delegation-addressing', `The cost is invisible from both sides. Whoever obeys a stale fence reports work correctly blocked
and names the fence as the trigger; whoever set it reads a well-formed refusal. Both are right, and
the work stopped for nothing.`],
  ['wt-delegation-ladder', 'wt-delegation-addressing', `So name the EXPIRY IN the fence, never the fence alone: *"until the compression pass finishes"* is
checkable by the reader, *"don't touch Y"* is forever.`],
  ['wt-delegation-ladder', 'wt-delegation-addressing', `⚠ **Writing the expiry is only half — an expiry nobody re-reads is inert.** A stale fence reads
exactly like a live one: same text, and no way for a reader to tell which. The cheap remedies:

- name the fence's condition where whatever SATISFIES it gets recorded, so closing the work and
  lifting the fence are one act rather than two;
- when a fence quotes a state, quote the SOURCE that decides it, so a reader checks in one command
  instead of trusting the sentence;`],
  ['wt-task-tracking', 'wt-task-tracking', `Managed board keeps small fixed set of lists for lifecycle stages (e.g. Backlog, Next, In
Progress, Blocked, Done, plus catch-all for descoped work) so "what's open" is mechanical query,
not per-card judgment call. Every card carries three label axes — priority, type, effort (e.g.
P0–P2, feature/chore/bug/research, S/M/L) — card missing any of three can't be scheduled: axes
are what queue is ordered by, not decoration. Trackers without native dependency links need
written convention (e.g. \`Depends-on: #<id>\` in description) plus mechanical check that only
proposes or starts a card once all dependencies Done.`],
] as const

let target: string | undefined
afterEach(() => {
  if (target) rmSync(target, { recursive: true, force: true })
  target = undefined
})

const readRuleFile = (file: string) => readFileSync(join(ROOT, 'plugin/rules', file), 'utf8')
const normalizeText = (text: string) => text.replace(/\s+/g, ' ').trim()
const ruleSpec = (name: string) => JSON.parse(readRuleFile(`${name}-at-act.spec.json`))

function checkMovedBlock(core: string, companion: string, block: string) {
  expect(normalizeText(readRuleFile(`${core}.md`)), `${core} moved block remains static`).not.toContain(normalizeText(block))
  expect(normalizeText(readRuleFile(`${companion}-at-act.md`)), `${companion} moved block missing`).toContain(normalizeText(block))
}

const SERVED_BEFORE_TOOL = [
  ['wt-proportionate-verification', 'Agent', {}],
  ['wt-proportionate-verification', 'Task', {}],
  ['wt-proportionate-verification', 'Workflow', {}],
  ['wt-proportionate-verification', 'Skill', { skill: 'second-opinion' }],
  ['wt-proportionate-verification', 'Skill', { skill: 'independent-analysis' }],
  ['wt-sdlc', 'Agent', {}],
  ['wt-sdlc', 'Task', {}],
  ['wt-sdlc', 'Workflow', {}],
  ['wt-sdlc', 'Skill', { skill: 'second-opinion' }],
  ['wt-sdlc', 'Skill', { skill: 'independent-analysis' }],
] as const

function triggerServesToolBeforeAct(trigger: Trigger, tool: string, input: unknown): boolean {
  return trigger.kind === 'tool'
    && trigger['before-first-act'] === true && new RegExp(trigger.tool ?? '').test(tool)
    && Boolean(trigger.unconditional || new RegExp(trigger['input-regex'] ?? '$a').test(JSON.stringify(input)))
}

// The hosted-platform reasoning, the CI-job rule and the three answers are read on these acts.
const PLATFORM_AND_SHIPPING_ACTS = [
  'gh run view 123 --json jobs',
  'gh run list --workflow cross-os.yml --limit 3',
  'gh workflow run cross-os.yml --ref main',
  'gh api repos/owner/repo/actions/runs',
  'gh pr checks 12',
  'gh pr status',
  'gh pr view 12 --json statusCheckRollup',
  'gh pr merge 12 --squash',
  'gh release create v1.0.0',
  'gh release edit v1.0.0 --draft=false',
  'glab ci status',
  'glab api projects/1/pipelines',
  'glab mr merge 3',
  'glab release create v1.0.0',
  'yarn publish',
  'yarn npm publish',
  'yarn workspace pkg publish',
  'npm -w pkg publish',
  'npm --workspace=pkg publish',
  'pnpm --recursive publish',
  'npx changeset publish',
  'pnpm changeset publish',
  'git push origin card/x',
  'git -C repo push public HEAD',
  'pnpm publish',
  'npm --prefix toolkit publish',
  'cd toolkit && pnpm -F pkg publish',
] as const
const PLATFORM_AND_SHIPPING_NON_ACTS = [
  'gh issue close 123',
  'gh pr view 12',
  'gh auth status',
  'gh pr checkout 12',
  'gh release view v1.0.0',
  'git pull',
  'git stash push',
  'npm install',
  'changeset version',
] as const

function checkServedBeforeTool(name: typeof ACT_RULES[number], tool: string, input: unknown) {
  expect(triggersFor(name).some((trigger) => triggerServesToolBeforeAct(trigger, tool, input)), `${name} before ${tool}`).toBe(true)
}

const STATIC_ANCHORS = {
  'wt-proportionate-verification': ['Collect verdicts in parallel and in isolation', 'arbiter resolves the disagreement', 'never an autonomous verdict'],
  // The before-coding sections govern inspection and planning, which precede the first edit, so they stay static.
  'wt-sdlc': ['Every brief carries the e2e in its definition of done', 'says `e2e not run` with a reason',
    'Inspect the real code, tests, configuration', 'Name real consumers where they exist'],
  'wt-verify-by-ground-truth': [
    'claims a property against the body under it in the same pass',
    "Read the platform's own documentation FIRST, and QUOTE the reference in the claim.",
    'say which of the three you can answer and which you cannot',
    'A deferred check is not done until its own record names it.',
    'stop building a third from the same material',
    'CI claim = the JOB that exercise behaviour.',
  ],
  'wt-delegation-ladder': ['Fence expiry, re-reading and lifting: `wt-delegation-addressing-at-act.md`'],
  'wt-task-tracking': ['or with a dependency not Done, is never proposed or started', 'where the tracker has no native dependency links'],
}

const SDLC_POINTERS = ['Revise only blocking critic findings', 'Proportionality']

function checkCorePointer(heading: string) {
  const pointer = readRuleFile('wt-sdlc.md').split('\n').find((line) => line.includes(`**${heading}**`))
  expect(pointer, `wt-sdlc core pointer to ${heading}`).toMatch(/^- Served at act, before the first /)
  expect(readRuleFile('wt-sdlc-at-act.md'), `wt-sdlc at-act heading ${heading}`).toContain(`\n## ${heading}\n`)
}

function checkStaticAnchors() {
  // Static anchors that keep a moved duty in force where its companion's trigger does not fire.
  const flat = (name: string) => readRuleFile(`${name}.md`).replace(/\s+/g, ' ')
  for (const [name, anchors] of Object.entries(STATIC_ANCHORS)) {
    for (const anchor of anchors) expect(flat(name), `${name} anchor: ${anchor}`).toContain(anchor)
  }
}

const GENERATED_LINE_PREFIXES = ['The act-bound half', 'Its act-bound half']
const GENERATED_LINES = new Set([
  'served on demand where an engine is installed.',
  'where an engine is installed.',
  'demand where an engine is installed.',
  'on demand where an engine is installed.',
  'engine is installed.',
  '## At-act companion',
])
const generatedLine = (line: string) => GENERATED_LINE_PREFIXES.some((prefix) => line.startsWith(prefix))
  || GENERATED_LINES.has(line)
  || /^<!-- embedded-copy:mutation-red-proof:(?:start|end) -->$/.test(line)

function checkHistoricalSplit() {
  for (const name of RULES) {
    const core = nonBlank(join(ROOT, 'plugin/rules', `${name}.md`)).filter((line) => !generatedLine(line))
    const actPath = join(ROOT, 'plugin/rules', `${name}-at-act.md`)
    const act = existsSync(actPath) ? nonBlank(actPath).slice(1).filter((line) => !generatedLine(line)) : []
    const lock = SPLIT_LOCKS[name]
    expect(core.length + act.length, `${name} line count`).toBe(lock.lines)
    expect(digest([...core, ...act].sort()), `${name} lossless multiset`).toBe(lock.union)
    expect(digest(core), `${name} core order`).toBe(lock.core)
    expect(digest(act), `${name} act order`).toBe(lock.act)
  }
}

function checkTriggersBeforeOwnCall() {
  const afterTheActReasons = new Set<string>()
  for (const name of ACT_RULES) {
    for (const [index, trigger] of triggersFor(name).entries()) {
      const identity = `${name}:${index}`
      const reason = rideAlongReason(name, trigger)
      if (reason) afterTheActReasons.add(reason)
      expect(
        trigger['before-first-act'],
        `${identity}: ${reason ?? 'This duty governs the call itself.'}`,
      ).toBe(reason === undefined)
    }
  }
  expect(afterTheActReasons.size).toBe(2)
}

type Rewording = { original?: string, replacement?: string, reason: string }
function applyRewording(name: string, change: Rewording, paragraphHashes: string[]) {
  expect(change.reason, `${name} rewording reason`).not.toBe('')
  expect(change.original ?? change.replacement, `${name} rewording names a paragraph`).toBeDefined()
  if (change.replacement) {
    const replacement = paragraphHashes.indexOf(change.replacement)
    expect(replacement, `${name} reviewed replacement`).toBeGreaterThanOrEqual(0)
    paragraphHashes.splice(replacement, 1)
  }
  if (change.original) paragraphHashes.push(change.original)
}

function checkHistoricalParagraphs() {
  for (const name of RULES) {
    const core = paragraphs(join(ROOT, 'plugin/rules', `${name}.md`), /^(?:(?:The|Its) act-bound half|## At-act companion)/)
    const actPath = join(ROOT, 'plugin/rules', `${name}-at-act.md`)
    const act = existsSync(actPath) ? paragraphs(actPath, /$a/) : []
    const paragraphHashes = [...core, ...act].map((paragraph) => digest([paragraph]))
    const lock = ORIGINAL_RULE_FIXTURE[name]
    for (const change of INTENDED_REWORDINGS[name] ?? []) applyRewording(name, change, paragraphHashes)
    expect(paragraphHashes, `${name} paragraph count`).toHaveLength(lock.count)
    expect(digest(paragraphHashes.sort()), `${name} whole-paragraph multiset`).toBe(lock.union)
  }
}

function checkInventoriedOrders() {
  const staticRules = ['wt-memory-hygiene', 'wt-delegation-ladder', 'wt-verify-by-ground-truth']
    .map((name) => readRuleFile(`${name}.md`)).join('\n')
  for (const phrase of [
    'Rationale/field cases are not kept beside a rule, and no pointer leads to them',
    "Floor of ladder ≠ cheapest model — it's code",
    'Symptom vanish right after your change = CORRELATION',
    'Read the platform\'s own documentation FIRST, and QUOTE',
  ]) expect(staticRules, phrase).toContain(phrase)
}

const AT_ACT_BODY_RULES = [
  'wt-delegation-addressing', 'wt-delegation-routing', 'wt-distributed-twins',
  'wt-memory-hygiene', 'wt-memory-maintenance', 'wt-reporting-monitor',
  'wt-workflows-as-reasoning', ...ACT_RULES, ...VERIFY_FAMILY,
]

function checkAtActBody(name: string) {
  const body = readRuleFile(`${name}-at-act.md`)
  const spec = ruleSpec(name) as { 'on-demand': { triggers: Trigger[] } }
  expect(body.length, name).toBeLessThan(9500)
  expect(spec['on-demand'].triggers.length, name).toBeGreaterThan(0)
  for (const [index, trigger] of spec['on-demand'].triggers.entries()) {
    const reason = rideAlongReason(name, trigger)
    expect(trigger['before-first-act'], `${name}:${index}: ${reason ?? 'This duty governs the call itself.'}`).toBe(reason === undefined)
  }
}

const CORE_CLAUSES = [
  ['wt-concurrent-sessions-worktree', 'before the\nfirst edit'],
  ['wt-delegation-ladder', 'When this policy meets a contradicting instruction, fix the SCOPE'],
  ['wt-proportionate-verification', '2. Method diversity'],
  ['wt-sdlc', 'Never claim a check passed unless it ran'],
  ['wt-task-tracking', 'Tracker unreachable? Buffer task state'],
  ['wt-verify-by-ground-truth', 'same capture path'],
] satisfies Array<[string, string]>

function checkCoreClauses() {
  const readRule = (name: string, atAct = false) => readRuleFile(`${name}${atAct ? '-at-act' : ''}.md`)
  expect(Buffer.byteLength(readRule('wt-delegation-ladder'), 'utf8'), 'delegation decision-time byte budget').toBeLessThanOrEqual(4200)
  for (const [name, clause] of CORE_CLAUSES) {
    expect(readRule(name), `${name} CORE`).toContain(clause)
    if ((ACT_RULES as readonly string[]).includes(name)) expect(readRule(name, true), `${name} ACT`).not.toContain(clause)
  }
}

const UNCONDITIONAL_DUTIES = {
  'wt-verify-by-ground-truth': ['ANY surprise', 'first occurrence, mid-flow, off-task', 'Shipping anything requires an explicit CROSS-PLATFORM verdict', 'silently returning a plausible value'],
  'wt-workflows-as-reasoning': ['ANY multi-agent fan-out', 'many fresh-context agents OR a Workflow'],
  'wt-step-back-architectural': ['ANYTHING distributed', 'SOURCE at a named revision', 'never an installed copy'],
  // Card 1874342400453773073 review: the counting trigger opens a step-back that may keep a route still narrowing the problem.
  'wt-delegation-ladder': ['two failed attempts', 'one repeated diagnosis', '~15–20 min', 'IMPLEMENTATION', 'REVIEW separately', 'the current route included while its attempts still narrow the problem'],
  'wt-delegation-routing-at-act': ['two failed attempts at same', 'the current route included while its attempts still narrow the problem', 'never to the owner'],
  'wt-delegation-addressing-at-act': ['So name the EXPIRY IN the fence', 'quote the SOURCE that decides it', 'where whatever SATISFIES it gets recorded', 'For a fence you did not write:', 'generalise the lift in the same act', 'SURVIVES the lift'],
  'wt-task-tracking': ['Periodically sweep the whole Blocked list', 'without waiting for a closure', 'no `Depends-on:` line'],
  'wt-memory-hygiene': ['every disk fact is reachable AND every index/hub reference resolves', 'deliberate', 'operative principle and the invariant', 'no narrative, incident stories'],
  'wt-answer-first-reporting': ["nothing hands control back", "watcher's emission to an idle session", 'watcher IS the engine'],
}

function checkUnconditionalDuties() {
  for (const [name, duties] of Object.entries(UNCONDITIONAL_DUTIES)) {
    for (const duty of duties) expect(readRuleFile(`${name}.md`), `${name}: ${duty}`).toContain(duty)
  }
  const triggers = ruleSpec('wt-workflows-as-reasoning')['on-demand'].triggers as Trigger[]
  for (const tool of ['Workflow', 'Agent', 'Task']) {
    expect(triggers.some((trigger) => trigger.kind === 'tool' && trigger['before-first-act'] && new RegExp(trigger.tool ?? '').test(tool)), tool).toBe(true)
  }
  expect(readRuleFile('wt-workflows-as-reasoning-at-act.md')).toContain('give COMPLETE listings')
  expect(readRuleFile('wt-task-tracking-at-act.md')).toContain('The dependency-start check covers one direction only')
}

function checkOriginalReferences() {
  expect(readRuleFile('wt-verify-by-ground-truth.md')).toContain('Same family as control readable in both outcomes')
  expect(readRuleFile('wt-proportionate-verification.md')).toContain('Its lock proven red the same way as any other fix.')
}

function checkNarrowTriggers() {
  const trackerTool = triggersFor('wt-task-tracking').find((trigger) => trigger.kind === 'tool')!
  expect(new RegExp(trackerTool.tool ?? '').test('mcp__github__get_pull_request')).toBe(false)
  expect(new RegExp(trackerTool.tool ?? '').test('mcp__planka__update_card')).toBe(true)
  expect(matchesBash('wt-delegation-ladder', 'cat .lane/brief.md')).toBe(false)
  expect(matchesBash('wt-delegation-ladder', 'cat > .lane/brief.md')).toBe(true)
  expect(matchesBash('wt-concurrent-sessions-worktree', 'git merge-base main HEAD')).toBe(false)
  expect(matchesBash('wt-verify-by-ground-truth', 'git merge-base main HEAD')).toBe(false)
}

function checkHeredocLimit() {
  const heredoc = "git commit -m \"$(cat <<'EOF'\nsummary\npnpm test\nEOF\n)\""
  expect(ACT_RULES.some((name) => matchesBash(name, heredoc))).toBe(true)
  expect(readRuleFile('README.md')).toContain('This quote handling is line-local')
}

function checkCommandHeadPattern() {
  for (const name of [...ACT_RULES, ...VERIFY_FAMILY]) {
    for (const trigger of triggersFor(name).filter((candidate) => candidate.kind === 'bash')) {
      expect(trigger.flags, `${name} uses multiline command heads`).toContain('m')
      expect(trigger.regex, `${name} uses COMMAND_HEAD`).toMatch(new RegExp(`^${COMMAND_HEAD.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
    }
  }
}

const POSITIVE_COMMANDS: Array<[ActRule, string]> = [
  ['wt-concurrent-sessions-worktree', 'git -C .claude/worktrees/p1 reset --hard tip'],
  ['wt-concurrent-sessions-worktree', 'cd x && git -C y merge branch'],
  ['wt-concurrent-sessions-worktree', 'git --git-dir=.git merge branch'],
  ['wt-concurrent-sessions-worktree', 'git --no-pager pull'],
  ['wt-concurrent-sessions-worktree', 'git -c color.ui=false worktree add next'],
  ['wt-concurrent-sessions-worktree', 'gh pr merge 123'],
  ['wt-verify-by-ground-truth', '(pnpm test)'],
  ['wt-verify-by-ground-truth', 'env FOO=1 pnpm test'],
  ['wt-verify-by-ground-truth', 'env -u DEBUG pnpm test'],
  ['wt-verify-by-ground-truth', 'CI=1 pnpm test'],
  ['wt-verify-by-ground-truth', 'timeout 600 pnpm test'],
  ['wt-verify-by-ground-truth', 'timeout -s KILL 600 pnpm test'],
  ['wt-verify-by-ground-truth', 'nice pnpm test'],
  ['wt-verify-by-ground-truth', 'time pnpm test'],
  ['wt-verify-by-ground-truth', 'nohup pnpm test &'],
  ['wt-verify-by-ground-truth', 'setsid pnpm test'],
  ['wt-verify-by-ground-truth', 'sudo -u build pnpm test'],
  ['wt-verify-by-ground-truth', "bash -c 'pnpm test'"],
  ['wt-verify-by-ground-truth', 'sh -c "pnpm test"'],
  ['wt-verify-by-ground-truth', "nohup bash -c 'cd toolkit && pnpm test > log 2>&1; echo EXIT=$? >> log' &"],
  ['wt-verify-by-ground-truth', 'if ready; then pnpm test; fi'],
  ['wt-verify-by-ground-truth', 'for pkg in a; do pnpm test; done'],
  ['wt-verify-by-ground-truth', '{ pnpm test; }'],
  ['wt-verify-by-ground-truth', '! pnpm test'],
  ['wt-verify-by-ground-truth', 'printf ready & pnpm test'],
  ['wt-verify-by-ground-truth', 'printf ready\npnpm test'],
  ['wt-verify-by-ground-truth', 'npx vitest run'],
  ['wt-verify-by-ground-truth', 'pnpm vitest run'],
  ['wt-verify-by-ground-truth', 'pnpm exec vitest run'],
  ['wt-verify-by-ground-truth', 'pnpm -C toolkit test'],
  ['wt-verify-by-ground-truth', 'pnpm --dir toolkit test'],
  ['wt-verify-by-ground-truth', 'pnpm -F pkg test'],
  ['wt-verify-by-ground-truth', 'pnpm --filter=pkg test'],
  ['wt-verify-by-ground-truth', 'pnpm -r test'],
  ['wt-verify-by-ground-truth', 'pnpm --silent test'],
  ['wt-verify-by-ground-truth', 'pnpm --filter @scope/pkg run test'],
  ['wt-verify-by-ground-truth', 'npm --prefix toolkit test'],
  ['wt-verify-by-ground-truth', 'npm run test'],
  ['wt-verify-by-ground-truth', 'yarn test'],
  ['wt-verify-by-ground-truth', 'bun test'],
  ['wt-verify-by-ground-truth', 'node --test'],
  ['wt-verify-by-ground-truth', 'make test'],
  ['wt-verify-by-ground-truth', 'jest'],
  ['wt-verify-by-ground-truth', 'vitest run'],
  ['wt-verify-by-ground-truth', 'pytest'],
  ['wt-verify-by-ground-truth', 'go test ./...'],
  ['wt-verify-by-ground-truth', 'cargo test'],
  ['wt-verify-by-ground-truth', 'tsc --noEmit'],
  ['wt-verify-by-ground-truth', 'mypy src'],
  ['wt-verify-by-ground-truth', 'ruff check .'],
  ['wt-verify-by-ground-truth', 'eslint .'],
  ['wt-verify-by-ground-truth', 'cargo clippy'],
  ['wt-loaded-subject', 'ps aux'],
  ['wt-loaded-subject', 'curl -s http://127.0.0.1:5174/'],
  ['wt-loaded-subject', 'node ../plugin/bin/wt-observe.mjs start'],
  ['wt-seam-review', 'cd x && git -C y merge branch'],
  ['wt-seam-review', 'gh pr merge 123'],
  ['wt-task-tracking', 'gh issue close 123'],
  ['wt-task-tracking', 'gh project item-list 1'],
  ['wt-task-tracking', 'jira issue view PROJ-1'],
  ['wt-delegation-ladder', "cat > .lane/brief.md <<'EOF'"],
]

function checkCommandCorpus() {
  for (const [name, command] of POSITIVE_COMMANDS) expect(matchesBash(name, command), `${name}: ${command}`).toBe(true)

  const sharedCorpus: Array<[string, typeof RULES[number][]]> = [
    ['cd x && git -C y merge branch', ['wt-concurrent-sessions-worktree', 'wt-verify-by-ground-truth']],
    ['setsid nohup pnpm test', ['wt-verify-by-ground-truth']],
    ["cat > .lane/brief.md <<'EOF'", ['wt-delegation-ladder', 'wt-proportionate-verification', 'wt-sdlc']],
    ['gh issue close 123', ['wt-task-tracking']],
  ]
  for (const [command, expected] of sharedCorpus) {
    for (const name of ACT_RULES) expect(matchesBash(name, command), `${name}: ${command}`).toBe(expected.includes(name))
  }

  for (const command of ['cat toolkit/packages/build/src/x.ts', 'ls some/test/', 'curl https://example.test/latest', 'git diff --check', 'git commit -m "fix; pnpm test flake"', "grep '&& git merge'"]) {
    expect(ACT_RULES.some((name) => matchesBash(name, command)), command).toBe(false)
  }
}

function checkBriefPathTrigger() {
  const delegation = triggersFor('wt-delegation-ladder')
  const briefPath = delegation.find((trigger) => trigger.kind === 'path')
  const briefRegex = () => new RegExp(briefPath?.regex ?? '')
  expect(briefPath?.tool).toBe('^(?:Write|Edit|MultiEdit)$')
  expect(briefRegex().test('.lane/brief.md')).toBe(true)
  expect(briefRegex().test('plans/briefs/executor.md')).toBe(true)
  expect(briefRegex().test('plans/briefs/task.md')).toBe(true)
  expect(briefRegex().test('debrief.md')).toBe(false)
  expect(briefRegex().test('briefing-notes.md')).toBe(false)
  expect(briefRegex().test('README.md')).toBe(false)
  expect(delegation).not.toContainEqual(expect.objectContaining({ kind: 'tool', tool: '^Skill$' }))

  expect(JSON.stringify(triggersFor('wt-task-tracking'))).not.toMatch(/board-list|planka-tool/)
}

function checkCommandHeadsAndCorpus() {
  checkCommandHeadPattern()
  checkCommandCorpus()
  checkBriefPathTrigger()
}

function checkAdoptsBothHalves() {
  target = mkdtempSync(join(tmpdir(), 'wt-rule-splits-'))
  const env = privateAdoptEnv(join(target, 'env'), { CLAUDE_PLUGIN_ROOT: join(ROOT, 'plugin') })
  mkdirSync(join(target, 'env')) // the in-process installer runs from here
  const install = privateAdoptCli(process.execPath, [SCRIPT, '--set', 'rules', '--install', '--dir', target], {
    encoding: 'utf8',
    env,
  })
  expect(install.status, install.stderr).toBe(0)

  for (const name of ACT_RULES) {
    const atAct = `${name}-at-act.md`
    expect(existsSync(join(target, `${name}.md`)), `${name} core`).toBe(true)
    expect(existsSync(join(target, atAct)), `${name} at-act`).toBe(true)
    expect(install.stdout).toContain(`${atAct}: WROTE`)

    const spec = ruleSpec(name) as { 'on-demand'?: { triggers?: unknown[] } }
    expect(spec['on-demand']?.triggers?.length, `${name} trigger spec`).toBeGreaterThan(0)
  }

  const check = privateAdoptCli(process.execPath, [SCRIPT, '--set', 'rules', '--check', '--dir', target], {
    encoding: 'utf8',
    env,
  })
  expect(check.status, check.stderr).toBe(0)
  for (const name of ACT_RULES) expect(check.stdout).toContain(`${name}-at-act.md: UP-TO-DATE`)
}

describe('shipped at-act moves', () => {
  it.each(MOVED_BLOCKS)('moves %s block to %s at act: %s', checkMovedBlock)

  it.each(SERVED_BEFORE_TOOL)('serves %s before %s with %j', checkServedBeforeTool)

  it('does not serve proportionate verification for a diagnostic diff', () => {
    expect(matchesBash('wt-proportionate-verification', 'git diff --check')).toBe(false)
  })

  it('keeps a static anchor for every moved duty', checkStaticAnchors)

  it.each(SDLC_POINTERS)('keeps a core pointer that names when %s is served', checkCorePointer)

  it.each(PLATFORM_AND_SHIPPING_ACTS)('serves the hosted-platform or the three-answers file on %s', (command) => {
    expect(matchesBash('wt-hosted-platform', command) || matchesBash('wt-shipping-verdict', command)).toBe(true)
  })

  it.each(PLATFORM_AND_SHIPPING_NON_ACTS)('serves neither the hosted-platform nor the three-answers file on %s', (command) => {
    expect(matchesBash('wt-hosted-platform', command) || matchesBash('wt-shipping-verdict', command)).toBe(false)
  })
})

describe('shipped split rules', () => {
  it.skip('locks the historical R3 split (superseded by the operative-order inventory)', checkHistoricalSplit)

  it('serves every trigger that governs its own call before that call', checkTriggersBeforeOwnCall)

  it.skip('keeps historical whole paragraphs (replaced by directive-level checks)', checkHistoricalParagraphs)

  it('retains every inventoried order, including the private-rule static anchors', checkInventoriedOrders)

  it.each(AT_ACT_BODY_RULES)('keeps %s within the fallback slot and registers every pre-act trigger', checkAtActBody)

  it('keeps decision-time and unavailable-service obligations in CORE', checkCoreClauses)

  it('makes unconditional duties available without an act trigger and serves fan-out details on either route', checkUnconditionalDuties)

  it('restores the original in-file control and red-proof references', checkOriginalReferences)

  it('limits tracker, brief-write, and merge triggers to acts governed by their rules', checkNarrowTriggers)

  it('documents the multiline quoted-text limit without claiming shell-parser precision', checkHeredocLimit)

  it('uses one command-head pattern and matches the shared repository command corpus without quoted-text false positives', checkCommandHeadsAndCorpus)

  it('ships machine-triggered at-act halves and adopts both halves statically', checkAdoptsBothHalves)
})
