// gate-red-repair-prompts.ts — prompt builders, one per role. Structured markdown
// (composition rule 6); caller text (log lines, commit subjects, paths the caller
// supplied) is fenced with untrusted() (composition rule 8).

import { untrusted } from '@workflow-toolbox/patterns'
import type { BatchCommit, Cause, GateRedRepairInput, ParsedGate } from './gate-red-repair-lib.js'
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

export function loadPrompt(input: GateRedRepairInput): string {
  return [
    '## Role',
    'Verbatim line extractor. You change nothing.',
    '## Instructions',
    `- Read the gate log at \`${input.gateLogPath}\`.`,
    '- Return, in file order and byte-for-byte, every line that starts with `RED `, `BASE-COMPARE ` or `VERDICT=`.',
    '- Return no other line, and never rephrase or merge lines.',
    '## Output',
    '- `lines`: the matching lines.',
    OUT_RULE,
  ].join('\n')
}

function commitBlock(commits: readonly BatchCommit[]): string {
  return untrusted('batch commits', json(commits.map((c) => ({ sha: c.sha, subject: c.subject, files: c.files }))))
}

function perFileLogLine(input: GateRedRepairInput, file: string): string {
  const log = input.perFileLogs[file]
  return log === undefined
    ? '- No per-file log was supplied for this file: use the gate log only, and name that gap in `couldNotVerify`.'
    : `- Per-file test log (the failing run): \`${log}\`.`
}

export function diagnosePrompt(input: GateRedRepairInput, gate: ParsedGate, file: string): string {
  return [
    '## Role',
    'Read-only diagnostician for ONE test file that a merge gate found red on the batch tip and green on its base.',
    '## Context',
    `- Red test file (repository-relative): \`${file}\`.`,
    `- Checkout of the batch tip (ref \`${gate.ref}\`, base \`${gate.base}\`): \`${input.refTree}\`. Read files there.`,
    perFileLogLine(input, file),
    `- Gate log: \`${input.gateLogPath}\`.`,
    '- The commits this batch merged, each with the files it touched:',
    commitBlock(input.commits),
    '## Instructions',
    '- From the per-file log, list the failing test names (`not ok` lines). When none failed by name, the file',
    '  failed as a whole (load error, crash, timeout): set `outcome` to `file-level-error` and quote the error.',
    '- Open the test file in the checkout, follow its imports, and find the line that causes the failure.',
    '- Give the cause as a repository-relative `causeFile` and a `causeLine` (0 only when no line can be named).',
    '- `originatingCommit`: the full sha, copied from the list above, of the commit whose change to the imported',
    '  modules introduced the cause; `unknown` when no listed commit is supported by the evidence.',
    '- `attributionEvidence`: the file:line you read that ties the cause to that commit.',
    '- You can only read. If the diagnosis needs a run you cannot do, use `could-not-diagnose` and say why.',
    '## Output',
    OUT_RULE,
  ].join('\n')
}

function causeBlock(cause: Cause): string {
  return untrusted('diagnoses', json(cause.diagnoses.map((d) => ({ file: d.file, ...d.diagnosis }))))
}

function fixSetupSteps(input: GateRedRepairInput, cause: Cause, worktree: string): string[] {
  return [
    `1. Run \`git -C ${input.repo} worktree list --porcelain\`. When branch \`${cause.commit.branch}\` is already`,
    '   checked out in a worktree, work there and report its path. Otherwise run',
    `   \`git -C ${input.repo} worktree add ${worktree} ${cause.commit.branch}\` and work in \`${worktree}\`.`,
    '   When the branch does not exist, stop with `status: blocked` and say so in `note`.',
    `   Create \`${input.reportDir}\` if it is missing. Record \`git rev-parse HEAD\` BEFORE any edit as \`branchHead\`.`,
    '   Never create, reset, rebase or merge a branch; never `git stash`; never push.',
  ]
}

function fixRedGreenSteps(input: GateRedRepairInput, cause: Cause, stem: string): string[] {
  const cmds = cause.files.map((f) => `   - \`${fillFile(input.testCommand, f)}\``)
  return [
    '2. RED FIRST — run each red file ALONE in the worktree, one at a time, logging to',
    `   \`${input.reportDir}/${stem}-red-<n>.log\`:`,
    ...cmds,
    '   When every file is green on the branch alone, the failure needs the other batch commits: write ONE new',
    '   focused test on this branch that fails for the diagnosed cause, and log its red run the same way. If no',
    '   such test can be written, stop with `status: blocked` and say so in `note`.',
    '3. Fix the ROOT cause with the smallest change. Never weaken, skip or delete an assertion; never add',
    '   `eslint-disable`, `@ts-expect-error` or an exception list.',
    `4. GREEN — rerun the same commands one at a time, logging to \`${input.reportDir}/${stem}-green-<n>.log\`;`,
    '   every last line must read `EXIT=0`.',
  ]
}

function fixCommitSteps(input: GateRedRepairInput, gate: ParsedGate, stem: string): string[] {
  const quality = input.qualityCommand === null
    ? '5. No quality command was given: set `qualityExit` to -1.'
    : `5. Run \`${input.qualityCommand.split('{worktree}').join('<worktree>')}\` by exit code; put it in \`qualityExit\`.`
  return [
    quality,
    `6. Write the message to \`${input.reportDir}/${stem}-msg.txt\` (subject: what was fixed; body: "merge gate`,
    `   red on ${gate.ref}"${input.commitNote === '' ? '' : ' and the note below'}), then \`git -C <worktree> add\` the`,
    '   files you changed and `git -C <worktree> commit -S -F <that file>` — signed, a NEW commit, never an amend.',
    `7. \`git -C <worktree> diff <branchHead>..HEAD > ${input.reportDir}/${stem}.patch\` and return that path.`,
  ]
}

function previousFailure(lastFailure: string, prior: FixResult | null): string[] {
  if (lastFailure === '') return []
  return [
    '## The independent checker REJECTED the previous attempt',
    untrusted('checker failure summary', lastFailure),
    prior === null ? '' : `- Keep working in \`${prior.worktree}\`; keep \`branchHead\` = \`${prior.branchHead}\`.`,
  ]
}

export interface FixPromptArgs {
  input: GateRedRepairInput
  gate: ParsedGate
  cause: Cause
  worktree: string
  stem: string
  lastFailure: string
  prior: FixResult | null
}

export function fixPrompt(a: FixPromptArgs): string {
  return [
    '## Role',
    `Fixer for ONE cause of a merge-gate red, on the branch of the commit that introduced it (\`${a.cause.commit.sha}\`).`,
    '## Context',
    `- Repository: \`${a.input.repo}\`. Batch tip checkout (read-only for you): \`${a.input.refTree}\`.`,
    `- Cause: \`${a.cause.causeFile}\`. Red files: ${a.cause.files.map((f) => `\`${f}\``).join(', ')}.`,
    causeBlock(a.cause),
    a.input.commitNote === '' ? '' : untrusted('commit note', a.input.commitNote),
    ...previousFailure(a.lastFailure, a.prior),
    detachedRunRule(),
    '## Steps',
    ...fixSetupSteps(a.input, a.cause, a.worktree),
    ...fixRedGreenSteps(a.input, a.cause, a.stem),
    ...fixCommitSteps(a.input, a.gate, a.stem),
    '## Output',
    '- `status`: `fixed` only when step 4 is all `EXIT=0` and step 6 committed; `testFirst`: step 2 showed red.',
    '- `redLogFiles` / `greenLogFiles`: the log paths you wrote. `commitSha`: the new HEAD, or "".',
    OUT_RULE,
  ].join('\n')
}

export function checkPrompt(input: GateRedRepairInput, cause: Cause, fix: FixResult): string {
  return [
    '## Role',
    'Independent, refute-first checker of ONE fix. Assume it is wrong until the files prove otherwise.',
    '## Context',
    causeBlock(cause),
    untrusted('fixer claims (NOT evidence)', json(fix)),
    ...cause.files.map((f) => perFileLogLine(input, f)),
    '## Instructions',
    '- Read the patch file and every red and green log it names; judge from those files, never from the claims.',
    '- Red logs: last line `EXIT=` non-zero, failing for the diagnosed reason (or a new focused test for it).',
    '- Green logs: last line `EXIT=0`, and the tests that failed before now pass by name.',
    '- Patch: changes the diagnosed cause (or explains why elsewhere); weakens, skips or deletes no assertion;',
    '  adds no `eslint-disable`, `@ts-expect-error` or exception list.',
    '- `reject` with a precise `failureSummary` the fixer can act on; `could-not-verify` when a file is missing.',
    '## Output',
    '- `perFile`: one row per red file, `addressed` true only with evidence you read.',
    OUT_RULE,
  ].join('\n')
}

export interface RerunPromptArgs {
  input: GateRedRepairInput
  gate: ParsedGate
  commits: string[]
  files: string[]
  worktree: string
  log: string
}

export function rerunPrompt(a: RerunPromptArgs): string {
  return [
    '## Role',
    'Runner of ONE host rerun: a fresh merge of the batch tip with the fix commits, then one job over all red files.',
    detachedRunRule(),
    '## Steps',
    `1. \`git -C ${a.input.repo} worktree add --detach ${a.worktree} ${a.gate.ref}\`.`,
    '2. For each fix commit, in order, run the merge ALONE and read its output:',
    ...a.commits.map((c) => `   - \`git -C ${a.worktree} merge --no-ff --no-edit ${c}\``),
    '   On a conflict: `git merge --abort`, set `ran` false, quote the output in `mergeOutput`, and stop.',
    `3. ONE detached job, logging to \`${a.log}\`:`,
    `   \`${fillFiles(a.input.rerunCommand, a.files)}\``,
    '4. Read per-file results from that log; leave the worktree in place (its owner removes it).',
    '## Output',
    '- `exitCode`: the `EXIT=` value of step 3 (-1 when it did not run). `mergedHead`: HEAD after step 2.',
    OUT_RULE,
  ].join('\n')
}
