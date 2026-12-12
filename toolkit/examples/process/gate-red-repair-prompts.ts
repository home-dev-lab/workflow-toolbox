// gate-red-repair-prompts.ts — prompt builders, one per role. Structured markdown
// (composition rule 6); caller text (log lines, commit subjects, agent claims) is fenced
// with untrusted() (composition rule 8).

import { untrusted } from '@workflow-toolbox/patterns'
import type { BatchCommit, Cause, DiagnoseTarget, GateRedRepairInput, ParsedGate } from './gate-red-repair-lib.js'
import { fillFile, fillFiles } from './gate-red-repair-lib.js'
import type { FixResult } from './gate-red-repair-schemas.js'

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

export function diagnosePrompt(input: GateRedRepairInput, gate: ParsedGate, target: DiagnoseTarget): string {
  return [
    '## Role',
    'Read-only diagnostician for ONE test file that a merge gate found red on the batch tip.',
    '## Context',
    `- Red test file (repository-relative): \`${target.file}\`; gate classification: \`${target.kind}\`.`,
    `- Checkout of the batch tip (ref \`${gate.ref}\`, base \`${gate.base}\`): \`${input.refTree}\`. Read files there.`,
    logLine('Per-file test log of the failing run', input.perFileLogs[target.file]),
    ...baseRule(target, input),
    '- The commits this batch merged, each with its card branch and the files it changed:',
    commitBlock(input.commits),
    '## Instructions',
    '- List the failing test names (`not ok` lines). None failed by name (load error, crash, timeout) →',
    '  `outcome: file-level-error`, quote the error, and use the file itself as the failing test.',
    '- Follow the test file\'s imports to the FAULTY code. `causeModule` is the repository-relative path of the',
    '  module whose code is wrong (not the test file, unless the test file itself is what the batch broke);',
    '  `causeLine` its line (0 only when no line can be named).',
    '- `originatingCommit`: the sha, copied from the list, of the commit whose changed files include the faulty',
    '  code; `unknown` when no listed commit is supported. `attributionEvidence`: the file:line tying them.',
    '- You can only read. A diagnosis that needs a run you cannot do → `could-not-diagnose`, saying why.',
    '## Output',
    OUT_RULE,
  ].join('\n')
}

function causeBlock(cause: Cause): string {
  return untrusted('diagnoses', json(cause.diagnoses.map((d) => ({ file: d.file, kind: d.kind, ...d.diagnosis }))))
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
  prior: FixResult | null
}

function setupSteps(a: FixPromptArgs): string[] {
  if (a.prior !== null) {
    return [
      `1. Work in your worktree \`${a.prior.worktree}\` (branch \`${a.scratchBranch}\`). RESET it to the unpatched tip:`,
      `   \`git -C ${a.prior.worktree} reset --hard ${a.prior.tipSha}\` then \`git -C ${a.prior.worktree} clean -fd\`.`,
      `   Report \`tipSha\` = \`${a.prior.tipSha}\`. The previous attempt is discarded; never touch the card branch.`,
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
    `4. GREEN: rerun the same commands one at a time (admission before each), logging to \`${a.input.reportDir}/${a.stem}-green-<n>.log\`;`,
    '   every last line must read `EXIT=0`.',
  ]
}

function commitSteps(a: FixPromptArgs): string[] {
  const quality = a.input.qualityCommand === null
    ? '5. No quality command was given: set `qualityExit` to -1.'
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
    causeBlock(a.cause),
    a.input.commitNote === '' ? '' : untrusted('commit note', a.input.commitNote),
    ...previousFailure(a.lastFailure),
    detachedRunRule(),
    '## Admission',
    ...admissionRule(a.input),
    '## Steps',
    ...setupSteps(a), ...redGreenSteps(a), ...commitSteps(a),
    '## Output',
    '- `status`: `fixed` only when step 4 is all `EXIT=0` and step 6 committed; `testFirst`: step 2 showed red on the tip.',
    '- `admissionRefused`: true when admission refused 10 times (then `status: blocked`).',
    OUT_RULE,
  ].join('\n')
}

export function checkPrompt(input: GateRedRepairInput, cause: Cause, fix: FixResult, recheck: string): string {
  return [
    '## Role',
    'Independent, refute-first checker of ONE fix. Assume it is wrong until the files prove otherwise. You only read.',
    '## Context',
    causeBlock(cause),
    untrusted('fixer claims (NOT evidence)', json(fix)),
    ...cause.files.map((f) => logLine(`Failing gate log for ${f}`, input.perFileLogs[f])),
    recheck === '' ? '' : untrusted('your previous pass could not verify', recheck),
    '## Instructions',
    '- Read the patch file, the signature file and every red and green log; judge from those files, never the claims.',
    `- Signature file: its \`commit\` line is \`${fix.commitSha}\` and it shows a GOOD signature; the patch is the diff`,
    `  from \`${fix.tipSha}\` to that commit.`,
    '- Red logs: last line `EXIT=` non-zero, failing for the diagnosed reason (or a new focused test for it).',
    '- Green logs: last line `EXIT=0`, and the tests that failed before now pass by name.',
    '- Patch: changes the diagnosed cause (or explains why elsewhere); weakens, skips or deletes no assertion;',
    '  adds no `eslint-disable`, `@ts-expect-error` or exception list.',
    '- `reject` with a precise `failureSummary` the fixer can act on; `could-not-verify` only when a file is missing.',
    '## Output',
    '- `perFile`: one row per red file, `addressed` true only with evidence you read.',
    OUT_RULE,
  ].join('\n')
}

export interface RerunPromptArgs {
  input: GateRedRepairInput
  gate: ParsedGate
  accepted: Array<{ branch: string; commit: string }>
  files: string[]
  worktree: string
  log: string
}

function landSteps(a: RerunPromptArgs): string[] {
  if (a.accepted.length === 0) return ['1. No accepted fix: land nothing (`landed: []`).']
  return [
    '1. LAND each checker-accepted commit on its card branch, fast-forward only, never in someone\'s worktree:',
    ...a.accepted.map((x) => `   - branch \`${x.branch}\` → \`${x.commit}\``),
    `   For each: when \`git -C ${a.input.repo} worktree list --porcelain\` shows the branch checked out, do not land`,
    `   (\`landed: false\`, say where). Else \`old=$(git -C ${a.input.repo} rev-parse refs/heads/<branch>)\`;`,
    `   \`git -C ${a.input.repo} merge-base --is-ancestor $old <commit>\` must succeed (else \`landed: false\`), then`,
    `   \`git -C ${a.input.repo} update-ref refs/heads/<branch> <commit> $old\`. Record each outcome.`,
  ]
}

function runSteps(a: RerunPromptArgs): string[] {
  return [
    `3. \`${a.worktree}\` must NOT exist; then \`git -C ${a.input.repo} worktree add --detach ${a.worktree} ${a.gate.ref}\`.`,
    '4. Merge each accepted commit, in order, ALONE, and read its output (record each in `merged`):',
    ...a.accepted.map((x) => `   - \`git -C ${a.worktree} merge --no-ff --no-edit ${x.commit}\``),
    '   Conflict → `git merge --abort`, `mergeOk: false`, quote it in `mergeOutput`, skip to step 7.',
    `5. ONE detached job over every red file, logging to \`${a.log}\`:`,
    `   \`${fillFiles(a.input.rerunCommand, a.files)}\``,
    '6. Read per-file results from that log: one `perFile` row per red file, no other row.',
    `7. \`git -C ${a.input.repo} worktree remove --force ${a.worktree}\`; set \`worktreeRemoved\`.`,
  ]
}

export function rerunPrompt(a: RerunPromptArgs): string {
  const admit = a.input.admitCommand === null
    ? '2. No admission command: `admitted: true`, `admitOutput: "none"`.'
    : `2. Run \`${a.input.admitCommand}\` (retry after \`sleep 60\`, at most 10 times). Still refused → \`admitted: false\`, \`ran: false\`, \`exitCode: -1\`, skip to the output.`
  return [
    '## Role',
    'Runner of ONE host rerun: land accepted fixes, then a fresh merge at the gate ref and one job over all red files.',
    detachedRunRule(),
    '## Steps',
    ...landSteps(a),
    admit,
    ...runSteps(a),
    '## Output',
    '- `exitCode`: the `EXIT=` value of step 5 (-1 when it did not run). `mergedHead`: HEAD after step 4.',
    OUT_RULE,
  ].join('\n')
}
