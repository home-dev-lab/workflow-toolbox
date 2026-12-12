// gate-red-repair-lib.test.ts — locks the pure half of the gate-red-repair workflow:
// gate-line parsing, diagnose targets, sha matching, cause grouping, the agent cap,
// fix prechecks, rejection context, rerun assessment and the ref-tree assertion.

import { describe, it, expect } from 'vitest'
import {
  assertWithinCap, diagnoseTargets, findCommit, gateProblems, groupCauses, normalizeModule,
  parseGateLines, projectAgents, selectTargets, shaMatches,
} from '../process/gate-red-repair-lib.js'
import type { BatchCommit, CausePart, Diagnosis } from '../process/gate-red-repair-lib.js'
import { assertRefTree, assessRerun, precheckFix, rejectionContext, rerunWarnings } from '../process/gate-red-repair-assess.js'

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
  return { failures: ['t1'], causeModule: 'scripts/x.mjs', causeLine: 10, summary: 's', originatingCommit: 'aaa9fc5f2', attributionEvidence: 'e', ...over }
}

function diag(over: Partial<CausePart>, top: Partial<Diagnosis> = {}): Diagnosis {
  return { outcome: 'diagnosed', failingTests: ['t1'], newFailures: ['t1'], causes: [part(over)], couldNotVerify: 'none', ...top }
}

describe('groupCauses', () => {
  it('joins two commits of one branch touching one module into ONE cause', () => {
    const { causes, unattributed } = groupCauses(COMMITS, [
      { file: 'scripts/a.test.mjs', kind: 'batch-broke', diagnosis: diag({}) },
      { file: 'scripts/b.test.mjs', kind: 'batch-broke', diagnosis: diag({ originatingCommit: 'ffa2d6f8d', causeModule: './scripts/x.mjs:42' }) },
      { file: 'scripts/e.test.mjs', kind: 'batch-broke', diagnosis: diag({ originatingCommit: 'edbe06bfd', causeModule: '/r/tree/scripts/lib/y.mjs' }) },
    ], '/r/tree')
    expect(unattributed).toEqual([])
    expect(causes.map((c) => `${c.branch}|${c.causeModule}|${c.files.length}`)).toEqual([
      'card/1-gate|scripts/x.mjs|2', 'card/2-bound|scripts/lib/y.mjs|1',
    ])
    expect(causes[0]?.commits.length).toBe(2)
  })

  it('leaves a different-failure file with no failure absent on base unattributed', () => {
    const { causes, unattributed } = groupCauses(COMMITS, [
      { file: 'scripts/c.test.mjs', kind: 'different-failure', diagnosis: diag({}, { newFailures: [] }) },
      { file: 'scripts/f.test.mjs', kind: 'batch-broke', diagnosis: diag({ originatingCommit: 'unknown' }) },
      { file: 'scripts/g.test.mjs', kind: 'batch-broke', diagnosis: null },
    ], '/r/tree')
    expect(causes).toEqual([])
    expect(unattributed.map((u) => u.file)).toEqual(['scripts/c.test.mjs', 'scripts/f.test.mjs', 'scripts/g.test.mjs'])
  })

})

describe('groupCauses with several causes in one file', () => {
  it('splits one different-failure file whose new failures come from two branches into two causes', () => {
    const twoBranches = diag({}, { causes: [
      part({ failures: ['n1'], causeModule: 'scripts/launcher-notify.mjs', originatingCommit: 'aaa9fc5f2' }),
      part({ failures: ['n2'], causeModule: 'scripts/lib/flock.mjs', originatingCommit: 'edbe06bfd' }),
      part({ failures: ['n3'], causeModule: 'scripts/z.mjs', originatingCommit: 'unknown' }),
    ] })
    const { causes, unattributed } = groupCauses(COMMITS, [
      { file: 'scripts/c.test.mjs', kind: 'different-failure', diagnosis: twoBranches },
    ], '/r/tree')
    expect(causes.map((c) => `${c.branch}|${c.causeModule}|${c.files.join(',')}`)).toEqual([
      'card/1-gate|scripts/launcher-notify.mjs|scripts/c.test.mjs', 'card/2-bound|scripts/lib/flock.mjs|scripts/c.test.mjs',
    ])
    expect(causes[1]?.diagnoses[0]?.part.failures).toEqual(['n2'])
    expect(unattributed.map((u) => u.file)).toEqual(['scripts/c.test.mjs'])
    expect(groupCauses(COMMITS, [{ file: 'scripts/d.test.mjs', kind: 'batch-broke', diagnosis: diag({}, { causes: [] }) }], '/r').unattributed.length).toBe(1)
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
      load: 1, diagnose: 7, fixAndCheck: 24, rerun: 1, total: 33,
    })
    expect(projectAgents({ stopAfter: 'diagnose', maxCauses: 4, maxIterations: 2 }, 2).total).toBe(3)
  })

  it('bounds causes by three per diagnosed file, not one', () => {
    expect(projectAgents({ stopAfter: 'verify', maxCauses: 50, maxIterations: 2 }, 7).total).toBe(1 + 7 + 21 * 6 + 1)
    expect(projectAgents({ stopAfter: 'fix', maxCauses: 50, maxIterations: 1 }, 1).fixAndCheck).toBe(9)
  })

  it('refuses a run whose worst case exceeds 1000 agents and admits one at the limit', () => {
    expect(() => assertWithinCap(projectAgents({ stopAfter: 'verify', maxCauses: 400, maxIterations: 3 }, 400))).toThrow(/1000/)
    expect(() => assertWithinCap(projectAgents({ stopAfter: 'verify', maxCauses: 142, maxIterations: 2 }, 142))).not.toThrow()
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
