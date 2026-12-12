// gate-red-repair-prompts.ts — prompt builders, one per role. Structured markdown
// (composition rule 6); caller text (log lines, commit subjects, agent claims) is fenced
// with untrusted() (composition rule 8).

import { untrusted } from '@workflow-toolbox/patterns'
import type { BatchCommit, Cause, CausePart, DiagnoseTarget, GateRedRepairInput, ParsedGate, TargetKind } from './gate-red-repair-lib.js'
import { fillFile, fillFiles } from './gate-red-repair-lib.js'

const OUT_RULE =
  '- State what you could NOT verify in `couldNotVerify` ("none" only when every claim was checked).'

function json(value: unknown): string {
  return '```json\n' + JSON.stringify(value, null, 2) + '\n```'
}

/** How every command that may outlive one tool call is run (a single call dies at 600 s). */
export function detachedRunRule(): string {
  return [
    '## How to run a test or a gate',
    '- Never in the foreground: one tool call is killed at 600 s.',
    '- Write the command, exactly as given, into a script `<log>.sh` (first line `cd <dir>`), so its quotes survive.',
    "- Launch: `setsid nohup bash -c 'bash <log>.sh > <log> 2>&1; echo EXIT=$? >> <log>' > /dev/null 2>&1 < /dev/null &`",
    '- Poll in separate short calls (`sleep 60; tail -n 3 <log>`) until the LAST line starts with `EXIT=`.',
    '- Read completion only with `tail`; the exit code is that line, never a summary line.',
  ].join('\n')
}

function admissionRule(input: GateRedRepairInput): string[] {
  if (input.admitCommand === null) return ['- No admission command was given: run without one.']
  return [
    `- Before EVERY test run, run \`${input.admitCommand}\` in the foreground and read its exit code.`,
    '- Non-zero means the machine has no room: `sleep 60` and retry, at most 10 times. Still refused → stop',
    '  the run, report the refusal (it is not a test result) and never run the test without admission.',
  ]
}

export function loadPrompt(input: GateRedRepairInput): string {
  const wantLines = input.gateLines === null
  return [
    '## Role',
    'Verbatim extractor. You change nothing.',
    '## Instructions',
    `- Ref tree head: read \`${input.refTree}/.git\`. When it is a FILE reading \`gitdir: <dir>\`, read \`<dir>/HEAD\`;`,
    `  when it is a directory, read \`${input.refTree}/.git/HEAD\`. Return that HEAD file's content verbatim in \`refTreeHead\`.`,
    wantLines
      ? `- Read the gate log at \`${input.gateLogPath}\` and return, in file order and byte-for-byte, every line that starts with \`RED \`, \`BASE-COMPARE \` or \`VERDICT=\`. No other line; never rephrase or merge lines.`
      : '- Return `lines` as an empty array: the gate lines were supplied inline.',
    '## Output',
    OUT_RULE,
  ].join('\n')
}

function commitBlock(commits: readonly BatchCommit[]): string {
  return untrusted('batch commits (sha, card branch, files it changed)', json(commits))
}

function logLine(label: string, log: string | undefined): string {
  return log === undefined
    ? `- No ${label} was supplied: name that gap in \`couldNotVerify\`.`
    : `- ${label}: \`${log}\`.`
}

function baseRule(target: DiagnoseTarget, input: GateRedRepairInput): string[] {
  if (target.kind === 'batch-broke') {
    return ['- This file is GREEN on base: every failing test is new. Copy `failingTests` into `newFailures`.']
  }
  return [
    '- This file was ALREADY red on base, with different failures. Only the failures ABSENT from the base log are',
    '  this batch\'s: list exactly those in `newFailures` and diagnose only them. None absent → `newFailures: []`.',
    logLine('Base run log for this file', input.baseLogs[target.file]),
  ]
}

/** The attribution agent runs ONE script composed in code (read-only git queries) and relays its output. */
export function attributePrompt(input: GateRedRepairInput, script: string): string {
  return [
    '## Role',
    'Command runner. You run one script exactly as given and relay its output. You decide nothing and change nothing.',
    '## Instructions',
    `- The script only reads git history of \`${input.repo}\`. Run it as ONE Bash tool call, its text exactly as`,
    '  below: do not edit, split, reorder or add to it, and run no other command. It takes seconds.',
    '- Write no file, create no branch, run no command that changes anything.',
    '- Return its COMPLETE standard output in `output`, byte-for-byte, every `@@Q` marker line included.',
    '```bash',
    script,
    '```',
    '## Output',
    OUT_RULE,
  ].join('\n')
}

export function diagnosePrompt(input: GateRedRepairInput, gate: ParsedGate, target: DiagnoseTarget): string {
  return [
    '## Role',
    'Read-only diagnostician for ONE test file that a merge gate found red on the batch tip.',
    '## Context',
    `- Red test file (repository-relative): \`${target.file}\`; gate classification: \`${target.kind}\`.`,
    `- Checkout of the batch tip (ref \`${gate.ref}\`, base \`${gate.base}\`): \`${input.refTree}\`. Read files there.`,
    logLine('Per-file test log of the failing run', input.perFileLogs[target.file]),
    ...baseRule(target, input),
    '- The commits this batch merged, each with its card branch and the files it changed (context to find the',
    '  changed code; a changed-file match is NOT evidence of which commit caused the red):',
    commitBlock(input.commits),
    '## Instructions',
    '- List the failing test names (`not ok` lines). None failed by name (load error, crash, timeout) →',
    '  `outcome: file-level-error`, quote the error, and use the file itself as the failing test.',
    '- `causes`: one entry per DISTINCT faulty code (at most 3). Failures from two different modules are two',
    '  entries. Each entry: `failures` it explains; `causeModule`, the repository-relative path of the module whose',
    '  code is wrong (not the test file, unless the test file itself is what the batch broke); `causeLine` (0 only',
    '  when no line can be named); `summary`; `attributionEvidence`, the file:line facts tying them.',
    '- Inside each cause entry, `importChain`: every import edge from the red test file down to its `causeModule`,',
    '  in order. One edge per import: `importer` (repository-relative file holding the import), `line` (its line',
    '  number there) and `specifier`, copied byte-for-byte from that import statement (e.g. `./helper.mjs`). Empty',
    '  when the faulty code is in the test file itself.',
    '- Do NOT name an originating commit: you have no git. A later step decides it from git history, edge by edge.',
    '- You can only read. A diagnosis that needs a run you cannot do → `could-not-diagnose`, saying why.',
    '## Output',
    OUT_RULE,
  ].join('\n')
}

/** One diagnosed cause part, as the refute-first verifier receives it (the pattern prefixes its own
 *  "try to refute, default to refuted" line). The diagnosis is agent output: fenced, never evidence. */
export interface VerifyClaim { part: string; file: string; kind: TargetKind; cause: CausePart }

export function verifyClaimPrompt(input: GateRedRepairInput, gate: ParsedGate, c: VerifyClaim): string {
  return [
    '## Role',
    'Read-only verifier of ONE diagnosed cause of a red test file. You can only Read, Grep and Glob.',
    '## Claim',
    `- Red test file \`${c.file}\` (gate classification \`${c.kind}\`) fails because of the code at the cause module`,
    '  and line below, reached from the test file through the import chain below.',
    untrusted('diagnosis (another agent\'s output, NOT evidence)', json(c.cause)),
    '## Evidence to read yourself',
    `- Checkout of the batch tip (ref \`${gate.ref}\`): \`${input.refTree}\`. Every path is relative to it.`,
    verifyLogLine('Per-file test log of the failing run', input.perFileLogs[c.file]),
    ...(c.kind === 'different-failure' ? [verifyLogLine('Base run log for this file', input.baseLogs[c.file])] : []),
    '## Instructions',
    '- Open `causeModule` at `causeLine`: does that code produce the named `failures`? Quote the line you read.',
    '- Follow the imports from the test file: they must reach `causeModule`. For each edge, `importer` should hold',
    '  `specifier` byte-for-byte at `line`; the same import found on another line is a wrong line, not a wrong edge.',
    '- When a per-file log was given, the named `failures` must fail there; for a different-failure file they must',
    '  also be absent from the base log.',
    '## Verdict',
    '- `refuted`: the code at `causeModule`:`causeLine` cannot produce the failures, OR the test file does not reach',
    '  `causeModule` through any imports, OR a given log shows the failures passing (or, different-failure, already',
    '  failing on base).',
    '- `partially-confirmed`: the cause holds, but an edge\'s line number or a failure name is off. Say which, and',
    '  what the file really holds.',
    '- `confirmed`: every check holds. `unverifiable`: a file you need is missing from the checkout (name it).',
    '- The reason cites the file:line you read.',
  ].join('\n')
}

/** A missing log narrows what the verifier checks; it never makes every cause unverifiable on its own. */
function verifyLogLine(label: string, log: string | undefined): string {
  return log === undefined
    ? `- No ${label} was supplied: skip that check, judge from the code and the imports, and say so in your reason.`
    : `- ${label}: \`${log}\`.`
}

function causeBlock(input: GateRedRepairInput, cause: Cause): string {
  return untrusted('diagnoses', json(cause.diagnoses.map((d) => ({
    file: d.file, kind: d.kind, baseLog: input.baseLogs[d.file] ?? null, ...d.part,
  }))))
}

/** What "green" means per red file: a file already red on base stays red after a correct fix. */
function greenRule(cause: Cause): string[] {
  const lenient = cause.diagnoses.filter((d) => d.kind === 'different-failure')
  const rows = lenient.map((d) => `   - \`${d.file}\`: green = ${d.part.failures.map((f) => `\`${f}\``).join(', ')} pass by name, and no failing test is absent from its base log (its EXIT may stay non-zero).`)
  return [
    '   A batch-broke file is green only when its last log line reads `EXIT=0`.',
    ...(rows.length === 0 ? [] : ['   A file that was already red on base is judged by test name:', ...rows]),
  ]
}

export interface FixPromptArgs {
  input: GateRedRepairInput
  gate: ParsedGate
  cause: Cause
  worktree: string
  scratchBranch: string
  startPoint: string
  stem: string
  lastFailure: string
  attempt: number
}

function setupSteps(a: FixPromptArgs): string[] {
  if (a.attempt > 1) {
    return [
      `1. When \`${a.worktree}\` exists and is on branch \`${a.scratchBranch}\`, RESET it to the unpatched tip:`,
      `   \`git -C ${a.worktree} reset --hard ${a.startPoint}\` then \`git -C ${a.worktree} clean -fd\`.`,
      `   When it does not exist, create it as a first attempt would: \`git -C ${a.input.repo} worktree add -B ${a.scratchBranch} ${a.worktree} ${a.startPoint}\`.`,
      `   Report \`tipSha\` = \`git -C ${a.input.repo} rev-parse ${a.startPoint}\`. The previous attempt is discarded; never touch the card branch.`,
    ]
  }
  return [
    `1. \`${a.worktree}\` must NOT exist (\`test -e\`); when it does, stop with \`status: blocked\`. Never work in an`,
    `   existing worktree. Check \`git -C ${a.input.repo} rev-parse --verify ${a.startPoint}\`; missing → \`blocked\`.`,
    `   Then \`git -C ${a.input.repo} worktree add -b ${a.scratchBranch} ${a.worktree} ${a.startPoint}\` and work there.`,
    '   Record `git rev-parse HEAD` as `tipSha`. Create the report directory if it is missing.',
    '   The card branch is never checked out, reset, rebased or committed to by you; never `git stash`; never push.',
  ]
}

function redGreenSteps(a: FixPromptArgs): string[] {
  const cmds = a.cause.files.map((f) => `   - \`${fillFile(a.input.testCommand, f)}\``)
  return [
    '2. RED FIRST, on the UNPATCHED tip: run each red file ALONE, one at a time (admission before each), logging to',
    `   \`${a.input.reportDir}/${a.stem}-red-<n>.log\`:`,
    ...cmds,
    '   When every file is green on this branch alone, the failure needs the other batch commits: write ONE new',
    '   focused test that fails for the diagnosed cause and log its red run the same way. None possible → `blocked`.',
    '3. Fix the ROOT cause with the smallest change. Never weaken, skip or delete an assertion; never add',
    '   `eslint-disable`, `@ts-expect-error` or an exception list.',
    `4. GREEN: rerun the same commands one at a time (admission before each), logging to \`${a.input.reportDir}/${a.stem}-green-<n>.log\`.`,
    ...greenRule(a.cause),
  ]
}

function commitSteps(a: FixPromptArgs): string[] {
  const quality = a.input.qualityCommand === null
    ? '5. No quality command was given: run none and set `qualityExit` to null (the run reports quality as not run).'
    : `5. Run \`${a.input.qualityCommand}\` in the worktree by exit code; put it in \`qualityExit\`.`
  return [
    quality,
    `6. Write the message to \`${a.input.reportDir}/${a.stem}-msg.txt\` (subject: what was fixed; body: "merge gate red`,
    `   on ${a.gate.ref}"${a.input.commitNote === '' ? '' : ' and the commit note'}), \`git add\` the files you changed and`,
    '   `git commit -S -F <that file>` on the scratch branch — signed, a new commit.',
    `7. \`git diff <tipSha>..HEAD > ${a.input.reportDir}/${a.stem}.patch\` and`,
    `   \`git log --show-signature -1 > ${a.input.reportDir}/${a.stem}-signature.txt\`; return both paths.`,
  ]
}

function previousFailure(lastFailure: string): string[] {
  if (lastFailure === '') return []
  return ['## The previous attempt was REJECTED', untrusted('why', lastFailure)]
}

export function fixPrompt(a: FixPromptArgs): string {
  return [
    '## Role',
    `Fixer for ONE cause of a merge-gate red. Branch of origin: \`${a.cause.branch}\`; you work on a scratch branch off it.`,
    '## Context',
    `- Repository: \`${a.input.repo}\`. Batch tip checkout (read-only for you): \`${a.input.refTree}\`.`,
    `- Faulty module: \`${a.cause.causeModule}\`. Red files: ${a.cause.files.map((f) => `\`${f}\``).join(', ')}.`,
    causeBlock(a.input, a.cause),
    a.input.commitNote === '' ? '' : untrusted('commit note', a.input.commitNote),
    ...previousFailure(a.lastFailure),
    detachedRunRule(),
    '## Admission',
    ...admissionRule(a.input),
    '## Steps',
    ...setupSteps(a), ...redGreenSteps(a), ...commitSteps(a),
    '## Output',
    '- `status`: `fixed` only when every file is green by step 4\'s rule and step 6 committed; `testFirst`: step 2 showed red on the tip.',
    `- \`worktree\` and \`scratchBranch\`: exactly \`${a.worktree}\` and \`${a.scratchBranch}\`; \`tipSha\`: the UNPATCHED tip, never your commit.`,
    '- `admissionRefused`: true when admission refused 10 times (then `status: blocked`).',
    OUT_RULE,
  ].join('\n')
}

export function checkPrompt(input: GateRedRepairInput, cause: Cause, fix: FixClaims, recheck: string): string {
  return [
    '## Role',
    'Independent, refute-first checker of ONE fix. Assume it is wrong until the files prove otherwise. You only read.',
    '## Context',
    causeBlock(input, cause),
    untrusted('fixer claims (NOT evidence)', json(fix)),
    ...cause.files.map((f) => logLine(`Failing gate log for ${f}`, input.perFileLogs[f])),
    recheck === '' ? '' : untrusted('your previous pass could not verify', recheck),
    '## Instructions',
    '- Read the patch file, the signature file and every red and green log; judge from those files, never the claims.',
    `- Signature file: its \`commit\` line is \`${fix.commitSha}\` and it shows a GOOD signature; the patch is the diff`,
    `  from \`${fix.tipSha}\` to that commit.`,
    '- Red logs: last line `EXIT=` non-zero, failing for the diagnosed reason (or a new focused test for it).',
    '- Green logs: the tests that failed before now pass by name, under this rule:',
    ...greenRule(cause),
    '- Patch: changes the diagnosed cause (or explains why elsewhere); weakens, skips or deletes no assertion;',
    '  adds no `eslint-disable`, `@ts-expect-error` or exception list.',
    '- `reject` with a precise `failureSummary` the fixer can act on; `could-not-verify` only when a file is missing.',
    '## Output',
    '- `perFile`: one row per red file, `addressed` true only with evidence you read.',
    OUT_RULE,
  ].join('\n')
}

/** The fixer result fields the checker prompt shows (structurally the FIX_SCHEMA result). */
export interface FixClaims { commitSha: string; tipSha: string; [key: string]: unknown }

export interface RerunPromptArgs {
  input: GateRedRepairInput
  gate: ParsedGate
  accepted: Array<{ branch: string; commit: string }>
  files: string[]
  lenient: Array<{ file: string; failures: string[] }>
  worktree: string
  log: string
}

function rowRule(a: RerunPromptArgs): string[] {
  const rows = a.lenient.map((l) => `   - \`${l.file}\` was red on base: \`green\` when ${l.failures.map((f) => `\`${f}\``).join(', ')} pass by name and no failing test is absent from \`${a.input.baseLogs[l.file] ?? 'its base log'}\`.`)
  return ['   Every other file: `green` only when it passed whole.', ...rows]
}

function landSteps(a: RerunPromptArgs): string[] {
  if (a.accepted.length === 0) return ['8. No accepted fix: land nothing (`landed: []`).']
  return [
    '8. ONLY when step 3 ran and EVERY `perFile` row is green, LAND each accepted commit on its card branch,',
    '   fast-forward only, never in someone\'s worktree (otherwise `landed: []`):',
    ...a.accepted.map((x) => `   - branch \`${x.branch}\` → \`${x.commit}\``),
    `   For each: when \`git -C ${a.input.repo} worktree list --porcelain\` shows the branch checked out, do not land`,
    `   (\`landed: false\`, say where). Else \`old=$(git -C ${a.input.repo} rev-parse refs/heads/<branch>)\`;`,
    `   \`git -C ${a.input.repo} merge-base --is-ancestor $old <commit>\` must succeed (else \`landed: false\`), then`,
    `   \`git -C ${a.input.repo} update-ref refs/heads/<branch> <commit> $old\`. Record each outcome.`,
  ]
}

function runSteps(a: RerunPromptArgs): string[] {
  return [
    `2. \`${a.worktree}\` must NOT exist; then \`git -C ${a.input.repo} worktree add --detach ${a.worktree} ${a.gate.ref}\`.`,
    '3. Merge each accepted commit, in order, ALONE, and read its output (record each in `merged`):',
    ...a.accepted.map((x) => `   - \`git -C ${a.worktree} merge --no-ff --no-edit ${x.commit}\``),
    '   Conflict → `git merge --abort`, `mergeOk: false`, quote it in `mergeOutput`, skip to step 7.',
    `4. ONE detached job over every red file, logging to \`${a.log}\`:`,
    `   \`${fillFiles(a.input.rerunCommand, a.files)}\``,
    '5. Read per-file results from that log: one `perFile` row per red file, no other row.',
    ...rowRule(a),
    '6. `exitCode`: the `EXIT=` value of step 4.',
    `7. \`git -C ${a.input.repo} worktree remove --force ${a.worktree}\`; set \`worktreeRemoved\`.`,
  ]
}

export function rerunPrompt(a: RerunPromptArgs): string {
  const admit = a.input.admitCommand === null
    ? '1. No admission command: `admitted: true`, `admitOutput: "none"`.'
    : `1. Run \`${a.input.admitCommand}\` (retry after \`sleep 60\`, at most 10 times). Still refused → \`admitted: false\`, \`ran: false\`, \`exitCode: -1\`, \`landed: []\`, skip to the output.`
  return [
    '## Role',
    'Runner of ONE host rerun: a fresh merge of the accepted fixes at the gate ref, one job over all red files, then',
    'landing on the card branches only when every file is green.',
    detachedRunRule(),
    '## Steps',
    admit,
    ...runSteps(a),
    ...landSteps(a),
    '## Output',
    '- `exitCode`: -1 when step 4 did not run. `mergedHead`: HEAD after step 3.',
    OUT_RULE,
  ].join('\n')
}
