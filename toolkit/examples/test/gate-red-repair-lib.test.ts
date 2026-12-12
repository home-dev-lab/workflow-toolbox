// gate-red-repair-lib.test.ts — locks the pure half of the gate-red-repair workflow:
// gate-line parsing, diagnose targets, sha matching, cause grouping, the agent cap,
// fix prechecks, rejection context, rerun assessment and the ref-tree assertion.

import { describe, it, expect } from 'vitest'
import {
  assertWithinCap, diagnoseTargets, findCommit, gateProblems, groupCauses, normalizeModule,
  parseGateLines, projectAgents, selectTargets, shaMatches, VERIFY_AGENTS_PER_PART,
} from '../process/gate-red-repair-lib.js'
import type { AttributionMap, BatchCommit, CausePart, Diagnosis } from '../process/gate-red-repair-lib.js'
import { assertRefTree, assessRerun, precheckFix, rejectionContext, rerunWarnings } from '../process/gate-red-repair-assess.js'
import { existsSync } from 'node:fs'
import { FakeRuntime } from '@workflow-toolbox/runtime'
import wf from '../process/gate-red-repair.workflow.js'
import { parseInput, ROLE_ALLOWED_TYPES } from '../process/gate-red-repair-input.js'
import { ROLES } from '../process/gate-red-repair-lib.js'
import { attributeParts, pickCommit, planAttribution } from '../process/gate-red-repair-attribution.js'
import { withVerification } from '../process/gate-red-repair-verify.js'
import { verifyClaimPrompt } from '../process/gate-red-repair-prompts.js'

const BASE = '591c078608f660fd925b1ac27b3555d1fefc94b8'
const REF = '84a8f7d84323cba4de0e59d39e56aedb5bc12385'
const VERDICT = `VERDICT=red base=${BASE} ref=${REF} tree=3f18 selected=9 ran=9 red=4 known=0`

const LINES = [
  'RED scripts/a.test.mjs (imports scripts/x.mjs; also red on rerun)',
  'RED scripts/b.test.mjs (imports scripts/x.mjs; also red on rerun)',
  'RED scripts/c.test.mjs (imports scripts/x.mjs; also red on rerun)',
  'RED scripts/d.test.mjs (intermittent: green on rerun)',
  'BASE-COMPARE batch-broke scripts/a.test.mjs (green on base)',
  'BASE-COMPARE batch-broke scripts/b.test.mjs (green on base)',
  'BASE-COMPARE different-failure scripts/c.test.mjs (failure differs from full-run evidence)',
  'BASE-COMPARE not-reproduced scripts/d.test.mjs (not reproduced alone: rerun the full gate)',
  'VERDICT=red base=old ref=old red=4',
  VERDICT,
]

describe('parseGateLines', () => {
  it('keeps batch-broke and different-failure apart from verdicts that are not this batch', () => {
    const g = parseGateLines(LINES)
    expect(g.ref).toBe(REF)
    expect(g.base).toBe(BASE)
    expect(g.redCount).toBe(4)
    expect(g.batchBroke).toEqual(['scripts/a.test.mjs', 'scripts/b.test.mjs'])
    expect(g.differentFailure).toEqual(['scripts/c.test.mjs'])
    expect(g.notThisBatch.map((c) => c.file)).toEqual(['scripts/d.test.mjs'])
    expect(gateProblems(g)).toEqual([])
  })

  it('names a malformed line and a RED count that disagrees with the verdict', () => {
    const g = parseGateLines(['RED', 'RED scripts/a.test.mjs (x)', VERDICT])
    expect(g.malformed).toEqual(['RED'])
    const problems = gateProblems(g)
    expect(problems.some((p) => p.includes('malformed'))).toBe(true)
    expect(problems.some((p) => p.includes('red=4'))).toBe(true)
  })

  it('refuses lines with no verdict', () => {
    expect(() => parseGateLines(['RED scripts/a.test.mjs (x)'])).toThrow(/VERDICT/)
  })
})

describe('diagnoseTargets', () => {
  it('diagnoses different-failure files only when a base log is supplied', () => {
    const g = parseGateLines(LINES)
    const without = diagnoseTargets(g, {})
    expect(without.targets.map((t) => t.file)).toEqual(['scripts/a.test.mjs', 'scripts/b.test.mjs'])
    expect(without.needsBaseEvidence).toEqual(['scripts/c.test.mjs'])
    const withBase = diagnoseTargets(g, { 'scripts/c.test.mjs': '/logs/base-c.log' })
    expect(withBase.targets.map((t) => `${t.kind}:${t.file}`)).toContain('different-failure:scripts/c.test.mjs')
    expect(selectTargets(withBase.targets, 1, 1).selected.map((t) => t.file)).toEqual(['scripts/b.test.mjs'])
  })
})

const COMMITS: BatchCommit[] = [
  { sha: 'aaa9fc5f2', subject: 'one', branch: 'card/1-gate', files: ['scripts/x.mjs'] },
  { sha: 'ffa2d6f8d0000000000000000000000000000000', subject: 'two', branch: 'card/1-gate', files: ['scripts/x.mjs'] },
  { sha: 'edbe06bfd', subject: 'three', branch: 'card/2-bound', files: ['scripts/lib/y.mjs'] },
]

describe('sha matching', () => {
  it('matches a short sha in args against a full sha from a diagnosis, and the reverse', () => {
    expect(findCommit(COMMITS, 'aaa9fc5f2aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')?.subject).toBe('one')
    expect(findCommit(COMMITS, 'FFA2D6F8D')?.subject).toBe('two')
    expect(shaMatches('abc1234', 'abc1234def')).toBe(true)
  })

  it('refuses a prefix shorter than seven characters or a non-hex value', () => {
    expect(findCommit(COMMITS, 'aaa9fc')).toBeUndefined()
    expect(shaMatches('unknown', 'unknown')).toBe(false)
  })
})

function part(over: Partial<CausePart>): CausePart {
  return { failures: ['t1'], causeModule: 'scripts/x.mjs', causeLine: 10, summary: 's', importChain: [], attributionEvidence: 'e', ...over }
}

/** What git attributed each part to (`<file>#<index>` → sha); a sha outside COMMITS stands for "git found none". */
function gitSays(entries: Record<string, string>): AttributionMap {
  return new Map(Object.entries(entries).map(([key, sha]) => {
    const commit = findCommit(COMMITS, sha) ?? null
    return [key, { commit, reason: commit === null ? 'git found no batch commit' : '' }]
  }))
}

function diag(over: Partial<CausePart>, top: Partial<Diagnosis> = {}): Diagnosis {
  return { outcome: 'diagnosed', failingTests: ['t1'], newFailures: ['t1'], causes: [part(over)], couldNotVerify: 'none', ...top }
}

describe('groupCauses', () => {
  it('joins two commits of one branch touching one module into ONE cause', () => {
    const { causes, unattributed } = groupCauses([
      { file: 'scripts/a.test.mjs', kind: 'batch-broke', diagnosis: diag({}) },
      { file: 'scripts/b.test.mjs', kind: 'batch-broke', diagnosis: diag({ causeModule: './scripts/x.mjs:42' }) },
      { file: 'scripts/e.test.mjs', kind: 'batch-broke', diagnosis: diag({ causeModule: '/r/tree/scripts/lib/y.mjs' }) },
    ], '/r/tree', gitSays({ 'scripts/a.test.mjs#0': 'aaa9fc5f2', 'scripts/b.test.mjs#0': 'ffa2d6f8d', 'scripts/e.test.mjs#0': 'edbe06bfd' }))
    expect(unattributed).toEqual([])
    expect(causes.map((c) => `${c.branch}|${c.causeModule}|${c.files.length}`)).toEqual([
      'card/1-gate|scripts/x.mjs|2', 'card/2-bound|scripts/lib/y.mjs|1',
    ])
    expect(causes[0]?.commits.length).toBe(2)
  })

  it('leaves a different-failure file with no failure absent on base unattributed', () => {
    const { causes, unattributed } = groupCauses([
      { file: 'scripts/c.test.mjs', kind: 'different-failure', diagnosis: diag({}, { newFailures: [] }) },
      { file: 'scripts/f.test.mjs', kind: 'batch-broke', diagnosis: diag({}) },
      { file: 'scripts/g.test.mjs', kind: 'batch-broke', diagnosis: null },
    ], '/r/tree', gitSays({ 'scripts/c.test.mjs#0': 'aaa9fc5f2', 'scripts/f.test.mjs#0': '0000000' }))
    expect(causes).toEqual([])
    expect(unattributed.map((u) => u.file)).toEqual(['scripts/c.test.mjs', 'scripts/f.test.mjs', 'scripts/g.test.mjs'])
  })

})

describe('groupCauses with several causes in one file', () => {
  it('splits one different-failure file whose new failures come from two branches into two causes', () => {
    const twoBranches = diag({}, { causes: [
      part({ failures: ['n1'], causeModule: 'scripts/launcher-notify.mjs' }),
      part({ failures: ['n2'], causeModule: 'scripts/lib/flock.mjs' }),
      part({ failures: ['n3'], causeModule: 'scripts/z.mjs' }),
    ] })
    const { causes, unattributed } = groupCauses([
      { file: 'scripts/c.test.mjs', kind: 'different-failure', diagnosis: twoBranches },
    ], '/r/tree', gitSays({ 'scripts/c.test.mjs#0': 'aaa9fc5f2', 'scripts/c.test.mjs#1': 'edbe06bfd', 'scripts/c.test.mjs#2': '0000000' }))
    expect(causes.map((c) => `${c.branch}|${c.causeModule}|${c.files.join(',')}`)).toEqual([
      'card/1-gate|scripts/launcher-notify.mjs|scripts/c.test.mjs', 'card/2-bound|scripts/lib/flock.mjs|scripts/c.test.mjs',
    ])
    expect(causes[1]?.diagnoses[0]?.part.failures).toEqual(['n2'])
    expect(unattributed.map((u) => u.file)).toEqual(['scripts/c.test.mjs'])
    expect(groupCauses([{ file: 'scripts/d.test.mjs', kind: 'batch-broke', diagnosis: diag({}, { causes: [] }) }], '/r', new Map()).unattributed.length).toBe(1)
  })

})

describe('normalizeModule', () => {
  it('normalises a module path from any spelling to repository-relative', () => {
    expect(normalizeModule('.\\scripts\\x.mjs:12:3', '/r/tree')).toBe('scripts/x.mjs')
    expect(normalizeModule('/r/tree/scripts//x.mjs', '/r/tree')).toBe('scripts/x.mjs')
  })
})

describe('agent cap', () => {
  it('counts the mandatory load and rerun agents and three per fix iteration', () => {
    expect(projectAgents({ stopAfter: 'verify', maxCauses: 4, maxIterations: 2 }, 7)).toEqual({
      fence: 3, load: 1, diagnose: 7, verify: 1 + 21 * 2, attribute: 1, fixAndCheck: 24, rerun: 1, total: 80,
    })
    expect(projectAgents({ stopAfter: 'diagnose', maxCauses: 4, maxIterations: 2 }, 2).total).toBe(3 + 1 + 2 + 13 + 1)
    expect(projectAgents({ stopAfter: 'parse', maxCauses: 4, maxIterations: 2 }, 2)).toMatchObject({ verify: 0, attribute: 0, total: 4 })
  })

  it('bounds causes by three per diagnosed file, not one', () => {
    expect(projectAgents({ stopAfter: 'verify', maxCauses: 50, maxIterations: 2 }, 7).total).toBe(3 + 1 + 7 + 43 + 1 + 21 * 6 + 1)
    expect(projectAgents({ stopAfter: 'fix', maxCauses: 50, maxIterations: 1 }, 1).fixAndCheck).toBe(9)
  })

  it('refuses a run whose worst case exceeds 1000 agents and admits one at the limit', () => {
    expect(() => assertWithinCap(projectAgents({ stopAfter: 'verify', maxCauses: 400, maxIterations: 3 }, 400))).toThrow(/1000/)
    // fence 3 + load 1 + 58 diagnose + (1 + 58*3*2) verify + 1 attribute + 98 causes * 2 iterations * 3 = 1000 exactly.
    expect(() => assertWithinCap(projectAgents({ stopAfter: 'fix', maxCauses: 98, maxIterations: 2 }, 58))).not.toThrow()
    expect(() => assertWithinCap(projectAgents({ stopAfter: 'fix', maxCauses: 98, maxIterations: 2 }, 59))).toThrow(/1000/)
  })
})

describe('fix assessment', () => {
  const fix = {
    status: 'fixed', commitSha: 'abc1234', tipSha: 'def5678', worktree: '/w/a', scratchBranch: 's/a',
    testFirst: true, qualityExit: 0, redLogFiles: ['r'], greenLogFiles: ['g'],
  }
  const strict = { qualityRequired: true, worktree: '/w/a', scratchBranch: 's/a' }
  const lax = { ...strict, qualityRequired: false }
  it('rejects a claimed fix without red proof, commit or clean quality before any checker runs', () => {
    expect(precheckFix(fix, strict)).toBeNull()
    expect(precheckFix({ ...fix, testFirst: false }, lax)).toMatch(/red/)
    expect(precheckFix({ ...fix, commitSha: '' }, lax)).toMatch(/commit/)
    expect(precheckFix({ ...fix, qualityExit: 1 }, strict)).toMatch(/quality/)
    expect(precheckFix({ ...fix, qualityExit: 1 }, lax)).toBeNull()
  })

  it('rejects a fix whose tip is its own commit or that worked outside its assigned worktree or branch', () => {
    expect(precheckFix({ ...fix, tipSha: 'ABC1234' }, lax)).toMatch(/tip/)
    expect(precheckFix({ ...fix, tipSha: '' }, lax)).toMatch(/tip/)
    expect(precheckFix({ ...fix, worktree: '/repo' }, lax)).toMatch(/worktree/)
    expect(precheckFix({ ...fix, scratchBranch: 'card/1-gate' }, lax)).toMatch(/branch/)
  })

  it('keeps rejection context when the summary is empty', () => {
    const ctx = rejectionContext({
      verdict: 'reject', failureSummary: '  ', couldNotVerify: 'none',
      perFile: [{ file: 'scripts/a.test.mjs', addressed: false, evidence: 'still fails t1' }],
    })
    expect(ctx).toContain('scripts/a.test.mjs')
    expect(ctx).toContain('still fails t1')
  })
})

describe('rerun assessment', () => {
  const files = ['scripts/a.test.mjs', 'scripts/b.test.mjs']
  const ok = {
    admitted: true, mergeOk: true, merged: ['abc1234'], ran: true, exitCode: 0,
    perFile: files.map((file) => ({ file, green: true })), worktreeRemoved: true, couldNotVerify: 'none',
    landed: [{ branch: 'card/1-gate', commit: 'abc1234', landed: true, output: 'ok' }],
  }
  it('reports green, red and not-admitted as distinct statuses', () => {
    expect(assessRerun(ok, files, ['abc1234'])).toEqual({ status: 'green', problems: [] })
    const red = { ...ok, exitCode: 1, landed: [], perFile: [{ file: files[0] ?? '', green: false }, { file: files[1] ?? '', green: true }] }
    expect(assessRerun(red, files, ['abc1234']).status).toBe('red')
    const refused = { ...ok, admitted: false, ran: false, exitCode: -1, perFile: [] }
    expect(assessRerun(refused, files, ['abc1234'])).toEqual({ status: 'not-admitted', problems: [] })
  })

  it('names every mismatch between exit code, per-file rows and merged commits', () => {
    const bad = { ...ok, exitCode: 0, merged: [], perFile: [{ file: files[0] ?? '', green: false }] }
    const { problems } = assessRerun(bad, files, ['abc1234'])
    expect(problems.some((p) => p.includes('scripts/b.test.mjs'))).toBe(true)
    expect(problems.some((p) => p.includes('exit'))).toBe(true)
    expect(problems.some((p) => p.includes('abc1234'))).toBe(true)
    expect(assessRerun(null, files, []).problems.length).toBe(1)
    expect(assessRerun({ ...ok, admitted: false }, files, ['abc1234']).problems.length).toBeGreaterThan(0)
  })

  it('judges a file red on base by its rows, never by the job exit code alone', () => {
    const lenient = { ...ok, exitCode: 1 }
    expect(assessRerun(lenient, files, ['abc1234'], ['scripts/b.test.mjs'])).toEqual({ status: 'green', problems: [] })
    expect(assessRerun(lenient, files, ['abc1234']).status).toBe('inconsistent')
  })

  it('refuses a landing the rerun did not earn and warns on what it left behind', () => {
    const red = { ...ok, exitCode: 1, perFile: [{ file: files[0] ?? '', green: false }, { file: files[1] ?? '', green: true }] }
    expect(assessRerun(red, files, ['abc1234']).problems.some((p) => p.includes('landed'))).toBe(true)
    const left = { ...ok, worktreeRemoved: false, couldNotVerify: 'merge output', landed: [{ branch: 'b', commit: 'c', landed: false, output: 'checked out in /w' }] }
    expect(rerunWarnings(left).length).toBe(3)
    expect(rerunWarnings(ok)).toEqual([])
  })
})

describe('assertRefTree', () => {
  it('accepts the gate ref and refuses any other head', () => {
    expect(() => assertRefTree(`${REF}\n`, REF)).not.toThrow()
    expect(() => assertRefTree('ref: refs/heads/develop', REF)).toThrow(/refTree/)
    expect(() => assertRefTree(BASE, REF)).toThrow(/refTree/)
  })
})

// ---------------------------------------------------------------------------
// Whole-run locks (FakeRuntime): attribution decided by git output, quality
// marked when it did not run, shipped default agent types.
// ---------------------------------------------------------------------------

const ROUTE_SHA = 'aaa9fc5f2' + '1'.repeat(31)
const REVIEW_SHA = 'ffa2d6f8d' + '2'.repeat(31)
/** As in sample 1: the review commit touched the faulty module (the file-list guess), the route commit added
 *  the imports that expose it (the git answer). They sit on different branches so a wrong pick is visible. */
const RUN_COMMITS = [
  { sha: ROUTE_SHA, subject: 'route', branch: 'card/A-route', files: ['scripts/fast-premerge-gate.mjs', 'scripts/launcher-notify.mjs'] },
  { sha: REVIEW_SHA, subject: 'review', branch: 'card/B-review', files: ['scripts/launcher-notify.mjs', 'scripts/suite-client-resolve.mjs'] },
]
const CHAIN = [
  { importer: 'scripts/merge-train.mjs', line: 30, specifier: './fast-premerge-gate.mjs' },
  { importer: 'scripts/fast-premerge-gate.mjs', line: 21, specifier: './launcher-notify.mjs' },
  { importer: 'scripts/launcher-notify.mjs', line: 7, specifier: './suite-client-resolve.mjs' },
]
const RUN_DIAGNOSIS = {
  outcome: 'diagnosed', failingTests: ['t1'], newFailures: ['t1'], couldNotVerify: 'none',
  causes: [{
    failures: ['t1'], causeModule: 'scripts/suite-client-resolve.mjs', causeLine: 167,
    summary: 'unguarded realpathSync(process.argv[1]) at module evaluation', importChain: CHAIN, attributionEvidence: 'chain',
  }],
}

type GitAnswer = (command: string) => string[]

/** A fake shell for the attribution agent: answers each marked command of the script in its prompt. */
function fakeGit(prompt: string, answer: GitAnswer): string {
  const lines = prompt.split('\n').map((l) => l.trim())
  const out: string[] = []
  lines.forEach((line, i) => {
    const m = /^echo '@@Q (\S+) BEGIN'$/.exec(line)
    if (m?.[1] !== undefined) out.push(`@@Q ${m[1]} BEGIN`, ...answer(lines[i + 1] ?? ''), `@@Q ${m[1]} EXIT=0`)
  })
  return out.join('\n')
}

/** The real repository's answers for sample 1: both new edges came with the route commit, the cause line predates the batch. */
const SAMPLE1_GIT: GitAnswer = (cmd) => {
  if (cmd.includes(' show -s ')) return [`${ROUTE_SHA} 1797028694`, `${REVIEW_SHA} 1797028696`]
  if (cmd.includes('-S./launcher-notify.mjs') || cmd.includes('-S./suite-client-resolve.mjs')) return [ROUTE_SHA]
  return []
}

const FIX_CLAIM = {
  status: 'fixed', worktree: '/r/wt/gate-red-repair-t1-cause-1', scratchBranch: 'gate-red-repair/t1/cause-1',
  tipSha: 'def5678def5678', commitSha: 'abc1234abc1234', patchFile: '/r/rep/p', signatureFile: '/r/rep/s',
  admissionRefused: false, redLogFiles: ['/r/rep/red'], greenLogFiles: ['/r/rep/green'], qualityExit: null,
  testFirst: true, note: '', couldNotVerify: 'none',
}

function runArgs(over: Record<string, unknown>): string {
  return JSON.stringify({
    repo: '/r/repo', refTree: '/r/tree', gateLogPath: '/r/gate.log', worktreeRoot: '/r/wt', reportDir: '/r/rep', runTag: 't1',
    gateLines: ['RED scripts/merge-train.test.mjs', 'BASE-COMPARE batch-broke scripts/merge-train.test.mjs (green on base)', `VERDICT=red base=${BASE} ref=${REF} red=1`],
    commits: RUN_COMMITS, stopAfter: 'diagnose', ...over,
  })
}

type VerifierAnswer = { verdict: string; reason: string } | null
const CONFIRMED: VerifierAnswer = { verdict: 'confirmed', reason: 'read scripts/suite-client-resolve.mjs:167 and every edge line' }

/** Which role a recorded call plays: our own labels carry it; the pattern's verifier and the fence probe are named by theirs. */
function callRole(label: string, prompt: string): string {
  if (prompt.includes('PROBE_OK')) return 'probe'
  if (label.startsWith('adversarialVerification')) return 'verify'
  return label.split(':')[1] ?? ''
}

type AgentCallArg = { prompt: string; opts?: { label?: string } | undefined }

/** The scripted answer of every role; a test may wrap it to vary one role per call. */
function answers(git: GitAnswer, fix: Record<string, unknown> = FIX_CLAIM, verifier: VerifierAnswer = CONFIRMED) {
  return ({ prompt, opts }: AgentCallArg): unknown => {
    const role = callRole(opts?.label ?? '', prompt)
    if (role === 'probe') return 'PROBE_OK'
    if (role === 'verify') return verifier
    if (role === 'load') return { lines: [], refTreeHead: REF, couldNotVerify: 'none' }
    if (role === 'diagnose') return RUN_DIAGNOSIS
    if (role === 'attribute') return { output: fakeGit(prompt, git), couldNotVerify: 'none' }
    if (role === 'fix') return fix
    if (role === 'check') return { verdict: 'accept', perFile: [], failureSummary: '', couldNotVerify: 'none' }
    return null
  }
}

function fakeRun(git: GitAnswer, fix: Record<string, unknown> = FIX_CLAIM, verifier: VerifierAnswer = CONFIRMED): FakeRuntime {
  return new FakeRuntime({ onAgent: answers(git, fix, verifier) })
}

interface RunView {
  attribution?: { parts: Array<{ part: string; commit: string | null }> }
  routing?: { leafFence: { resolvedAgentType: string | null } }
  causeVerification?: Array<{ part: string; verdict: string; reason: string }>
  causes: Array<{ branch: string; commits: string[] }>
  unattributed: Array<{ file: string; reason: string }>
  fixes: Array<{ status: string; quality?: string }>
  qualityNotRun?: boolean
  qualityNotRunReason?: string
}

async function runView(rt: FakeRuntime, args: string): Promise<RunView> {
  return (await wf.run(rt, args)) as unknown as RunView
}

describe('attribution comes from git, not from the changed-file lists', () => {
  it('attributes the sample-1 red to the commit that added the imports, not the one that touched the faulty module', async () => {
    const out = await runView(fakeRun(SAMPLE1_GIT), runArgs({}))
    expect(out.unattributed).toEqual([])
    expect(out.causes.map((c) => `${c.branch}|${c.commits.join(',')}`)).toEqual([`card/A-route|${ROUTE_SHA}`])
  })

  it('leaves the cause unattributed, with the reason, when git finds no batch commit for any edge', async () => {
    const out = await runView(fakeRun((cmd) => (cmd.includes(' show -s ') ? [`${ROUTE_SHA} 1`, `${REVIEW_SHA} 2`] : [])), runArgs({}))
    expect(out.causes).toEqual([])
    expect(out.unattributed.map((u) => u.file)).toEqual(['scripts/merge-train.test.mjs'])
    expect(out.unattributed[0]?.reason).toMatch(/git found no batch commit/)
  })
})

describe('a quality command that did not run is said, never a silent -1', () => {
  it('marks the run and every fix when no qualityCommand was given', async () => {
    const out = await runView(fakeRun(SAMPLE1_GIT), runArgs({ stopAfter: 'fix' }))
    expect(out.fixes.map((f) => `${f.status}|${f.quality}`)).toEqual(['accepted|not-run'])
    expect(out.qualityNotRun).toBe(true)
    expect(out.qualityNotRunReason).toMatch(/qualityCommand/)
  })

  it('marks a fix whose quality command exited 0 as passed, and the run as quality-run', async () => {
    const out = await runView(fakeRun(SAMPLE1_GIT, { ...FIX_CLAIM, qualityExit: 0 }), runArgs({ stopAfter: 'fix', qualityCommand: 'pnpm quality' }))
    expect(out.fixes.map((f) => `${f.status}|${f.quality}`)).toEqual(['accepted|passed'])
    expect(out.qualityNotRun).toBe(false)
  })
})

const SHIPPED_AGENTS = new URL('../../../plugin/agents/', import.meta.url)

describe('default agent types are shipped ones', () => {
  it('routes every role, by default, to an agent type the public plugin ships', () => {
    const routing = parseInput(JSON.parse(runArgs({})) as unknown).routing
    for (const role of ROLES) {
      const type = routing[role].agentType
      const name = /^workflow-toolbox:(.+)$/.exec(type)?.[1] ?? ''
      expect(name !== '' && existsSync(new URL(`${name}.md`, SHIPPED_AGENTS)), `${role} defaults to ${type}`).toBe(true)
    }
  })

  it('still accepts this machine\'s private types through args.agentTypes', () => {
    const routing = parseInput({ ...(JSON.parse(runArgs({})) as object), agentTypes: { fix: 'o-implementer', rerun: 'lean-helper' } }).routing
    expect([routing.fix.agentType, routing.rerun.agentType]).toEqual(['o-implementer', 'lean-helper'])
  })
})

describe('the attribution picker reads git output, never the agent', () => {
  const A = { sha: 'a'.repeat(40), branch: 'card/a', subject: 'a', files: [] }
  const B = { sha: 'b'.repeat(40), branch: 'card/b', subject: 'b', files: [] }
  const OUT_OF_BATCH = 'c'.repeat(40)
  const ok = (...lines: string[]) => ({ exit: 0, lines })
  const TIMES = ok(`${A.sha} 100`, `${B.sha} 200`)

  it('takes the oldest commit per edge, then the newest introducer across edges', () => {
    // q1: B changed the edge later, A introduced it (git prints newest first); q2: B introduced the other edge.
    const results = new Map([['q1', ok(B.sha, A.sha)], ['q2', ok(B.sha)], ['times', TIMES]])
    expect(pickCommit(['q1', 'q2'], results, [A, B]).commit?.sha).toBe(B.sha)
    expect(pickCommit(['q1'], results, [A, B]).commit?.sha).toBe(A.sha)
  })

  it('refuses a sha outside the batch, a failed query and an empty part, each with its reason', () => {
    expect(pickCommit(['q1'], new Map([['q1', ok(OUT_OF_BATCH)]]), [A, B]).reason).toMatch(/not in args.commits/)
    expect(pickCommit(['q1'], new Map([['q1', { exit: 128, lines: [] }]]), [A, B]).reason).toMatch(/git query failed/)
    expect(pickCommit(['q1'], new Map(), [A, B]).reason).toMatch(/git query failed/)
    expect(pickCommit([], new Map(), [A, B]).reason).toMatch(/no import edge/)
  })

  it('composes quoted read-only commands over base..ref and refuses a base that is not a sha', () => {
    const diagnosed = [{ file: 't.test.mjs', kind: 'batch-broke' as const, diagnosis: diag({ causeModule: '/r/tree/x.mjs', causeLine: 4, importChain: [{ importer: 'y.mjs', line: 2, specifier: "./x'.mjs" }] }) }]
    const plan = planAttribution({ repo: '/r', base: 'a'.repeat(40), ref: 'b'.repeat(40), refTree: '/r/tree' }, diagnosed, [A, B])
    expect(plan.queries.map((q) => q.command)).toEqual([
      `git -C '/r' log --format=%H '-S./x'\\''.mjs' ${'a'.repeat(40)}..${'b'.repeat(40)} -- 'y.mjs'`,
      `git -C '/r' log --format=%H --no-patch '-L4,4:x.mjs' ${'a'.repeat(40)}..${'b'.repeat(40)}`,
    ])
    const refused = planAttribution({ repo: '/r', base: 'HEAD; rm -rf /', ref: 'b'.repeat(40), refTree: '/r/tree' }, diagnosed, [A, B])
    expect(attributeParts(refused, '', [A, B]).get('t.test.mjs#0')?.reason).toMatch(/not a sha/)
  })
})

// ---------------------------------------------------------------------------
// Round 4 (Composer re-take): every spawn is pinned to a type allowed for its role, a cause is verified
// refute-first before it is attributed or fixed, and the leaf fence runs first with its report in the result.
// ---------------------------------------------------------------------------

const LEAF = 'workflow-toolbox:leaf'
const READONLY = 'workflow-toolbox:leaf-readonly'

describe('every agent the run spawns is pinned to a type allowed for its role', () => {
  it('pins load, diagnose, verify, attribute, fix and check to their default type, model and effort, and the probe to the leaf', async () => {
    const rt = fakeRun(SAMPLE1_GIT)
    await runView(rt, runArgs({ stopAfter: 'fix' }))
    const routing = parseInput(JSON.parse(runArgs({})) as unknown).routing
    const seen = rt.calls.map((c) => {
      const role = callRole(c.opts?.label ?? '', c.prompt)
      const r = routing[(role === 'probe' ? 'load' : role) as keyof typeof routing]
      const want = { agentType: role === 'probe' ? LEAF : r.agentType, model: r.model, effort: r.effort }
      const got = { agentType: c.opts?.agentType, model: c.opts?.model, effort: c.opts?.effort }
      return `${role}:${JSON.stringify(got) === JSON.stringify(want) ? 'pinned' : `UNPINNED(${JSON.stringify(got)})`}`
    })
    expect([...new Set(seen)].sort()).toEqual(
      ['attribute', 'check', 'diagnose', 'fix', 'load', 'probe', 'verify'].map((r) => `${r}:pinned`),
    )
    expect(callRole(rt.calls[0]?.opts?.label ?? '', rt.calls[0]?.prompt ?? '')).toBe('probe')
    expect(routing.verify.agentType).toBe(READONLY)
  })
})

describe('a cause is verified refute-first before it is attributed or fixed', () => {
  it('reports the verifier verdict per cause part and fixes a confirmed cause', async () => {
    const out = await runView(fakeRun(SAMPLE1_GIT), runArgs({ stopAfter: 'fix' }))
    expect(out.causeVerification?.map((v) => `${v.part}|${v.verdict}`)).toEqual(['scripts/merge-train.test.mjs#0|confirmed'])
    expect(out.fixes.map((f) => f.status)).toEqual(['accepted'])
  })

  it('neither groups nor fixes a refuted cause, says why, and still reports what git decided', async () => {
    const rt = fakeRun(SAMPLE1_GIT, FIX_CLAIM, { verdict: 'refuted', reason: 'line 167 holds no realpathSync call' })
    const out = await runView(rt, runArgs({ stopAfter: 'fix' }))
    expect(out.causes).toEqual([])
    expect(out.fixes).toEqual([])
    expect(out.unattributed[0]?.reason).toMatch(/refuted.*line 167 holds no realpathSync/)
    expect(out.attribution?.parts.map((p) => `${p.part}|${p.commit}`)).toEqual([`scripts/merge-train.test.mjs#0|${ROUTE_SHA}`])
    expect(rt.calls.some((c) => callRole(c.opts?.label ?? '', c.prompt) === 'fix')).toBe(false)
  })

  it('treats a verifier that could not verify, or returned nothing, as not verified', async () => {
    for (const answer of [{ verdict: 'unverifiable', reason: 'the per-file log is missing' }, null]) {
      const rt = fakeRun(SAMPLE1_GIT, FIX_CLAIM, answer)
      const out = await runView(rt, runArgs({ stopAfter: 'fix' }))
      expect(out.fixes).toEqual([])
      expect(out.unattributed[0]?.reason).toMatch(answer === null ? /not verified.*the verifier returned nothing/ : /not verified \(unverifiable\): the per-file log is missing/)
      // The worst spawn path (a dead vote, then its salvage) for one part stays within the per-part projection.
      const verifyCalls = rt.calls.filter((c) => callRole(c.opts?.label ?? '', c.prompt) === 'verify').length
      expect(verifyCalls).toBeLessThanOrEqual(1 + VERIFY_AGENTS_PER_PART)
    }
  })
})

describe('the leaf fence runs first and its report is in the result', () => {
  it('reports the resolved leaf type', async () => {
    const out = await runView(fakeRun(SAMPLE1_GIT), runArgs({}))
    expect(out.routing?.leafFence.resolvedAgentType).toBe(LEAF)
  })
})

describe('verification is fail-closed per cause part', () => {
  it('keeps the git verdict only for a confirmed or partially-confirmed part', () => {
    const commit = RUN_COMMITS[0] as BatchCommit
    const git: AttributionMap = new Map(['a#0', 'a#1', 'a#2', 'a#3'].map((p) => [p, { commit, reason: '' }]))
    const out = withVerification(git, [
      { part: 'a#0', verdict: 'confirmed', reason: 'ok' },
      { part: 'a#1', verdict: 'partially-confirmed', reason: 'edge 2 off' },
      { part: 'a#2', verdict: 'refuted', reason: 'no such line' },
    ])
    expect([...out.entries()].map(([p, v]) => `${p}|${v.commit === null ? v.reason : 'kept'}`)).toEqual([
      'a#0|kept', 'a#1|kept', 'a#2|cause not verified (refuted): no such line', 'a#3|cause not verified: no verifier verdict',
    ])
  })
})

describe('review round: duplicate files, per-file verdicts, verifier routing', () => {
  it('refuses gate lines that put one file under two BASE-COMPARE verdicts (their cause parts would share keys)', () => {
    const g = parseGateLines([
      'RED scripts/a.test.mjs', 'BASE-COMPARE batch-broke scripts/a.test.mjs (green on base)',
      'BASE-COMPARE different-failure scripts/a.test.mjs (differs)', `VERDICT=red base=${BASE} ref=${REF} red=1`,
    ])
    expect(gateProblems(g).join('; ')).toMatch(/more than one BASE-COMPARE verdict: scripts\/a\.test\.mjs/)
  })

  it('keeps each file\'s verdict to its own cause part when two files share one cause', async () => {
    const lines = [
      'RED scripts/a.test.mjs', 'RED scripts/b.test.mjs',
      'BASE-COMPARE batch-broke scripts/a.test.mjs (green on base)', 'BASE-COMPARE batch-broke scripts/b.test.mjs (green on base)',
      `VERDICT=red base=${BASE} ref=${REF} red=2`,
    ]
    const rt = new FakeRuntime({
      onAgent: ({ prompt, opts }) => {
        const role = callRole(opts?.label ?? '', prompt)
        if (role === 'verify') {
          return prompt.includes('`scripts/b.test.mjs`') ? { verdict: 'refuted', reason: 'b does not reach the module' } : CONFIRMED
        }
        return answers(SAMPLE1_GIT)({ prompt, opts })
      },
    })
    const out = await runView(rt, runArgs({ stopAfter: 'diagnose', gateLines: lines }))
    expect(out.causeVerification?.map((v) => `${v.part}|${v.verdict}`)).toEqual([
      'scripts/a.test.mjs#0|confirmed', 'scripts/b.test.mjs#0|refuted',
    ])
    expect(out.causes.map((c) => (c as unknown as { files: string[] }).files)).toEqual([['scripts/a.test.mjs']])
    expect(out.unattributed.map((u) => u.file)).toEqual(['scripts/b.test.mjs'])
  })

  it('allows the verify role no external bridge type (the per-part spawn bound assumes none)', () => {
    expect(ROLE_ALLOWED_TYPES.verify.filter((t) => /opencode|codex|envelope/i.test(t))).toEqual([])
  })
})

describe('verifier prompt: what refutes, and a missing log', () => {
  const claim = { part: 'scripts/merge-train.test.mjs#0', file: 'scripts/merge-train.test.mjs', kind: 'batch-broke' as const, cause: RUN_DIAGNOSIS.causes[0] as CausePart }
  const gate = parseGateLines(JSON.parse(runArgs({})).gateLines as string[])
  /** One verdict bullet with its continuation lines, e.g. head '- `refuted`'. */
  const section = (p: string, head: string): string => p.split('\n- ').find((l) => l.startsWith(head.slice(2))) ?? ''

  it('refutes a claim whose test file does not reach the cause module, or whose log contradicts it', () => {
    const p = verifyClaimPrompt(parseInput(JSON.parse(runArgs({ perFileLogs: { 'scripts/merge-train.test.mjs': '/r/f.log' } }))), gate, claim)
    const refuted = section(p, '- `refuted`')
    expect(refuted).toMatch(/does not reach/)
    expect(refuted).toMatch(/log shows the failures passing/)
    expect(section(p, '- `partially-confirmed`')).not.toMatch(/does not reach/)
  })

  it('narrows the checks when no per-file log was given, and names no field the verifier schema lacks', () => {
    const p = verifyClaimPrompt(parseInput(JSON.parse(runArgs({}))), gate, claim)
    expect(p).toMatch(/No Per-file test log of the failing run was supplied: skip that check/)
    expect(p).not.toMatch(/couldNotVerify/)
  })
})
