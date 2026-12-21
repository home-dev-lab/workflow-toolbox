// wt-push-scope-check must authorize exactly the commits a push would put where they were not:
//   - a NEW destination ref: commits not reachable from any branch or tag the remote advertises;
//   - an EXISTING destination ref: commits not reachable from that ref's current tip (the remote
//     sha git hands the pre-push hook), whatever the remote holds elsewhere.
//
// Measured 2026-09-25 and 2026-09-26: pushing a new card branch to `public` was refused with 40+
// "UNAUTHORIZED COMMIT" lines, every one of them already on the remote through another live card
// branch, because the guard measured against `<remote>/main` only. The first fix excluded every
// advertised commit for every push, which let `git push public card/x:main` land a live card
// branch's history on main with an empty scope (review, round 2). Both directions are locked here.
//
// Unit: every case runs the COMPLETE entry in process (helpers/in-process-cli.mjs) with a scripted
// `execFileSync`. The double answers what real git answers for the repository each case describes
// (the original fixture: main -> A, other -> A-B, a deleted `gone` -> A-D, foreign -> A-E, card ->
// A-B-C) and records every call; each case asserts the exact ordered git argv, stdin and options,
// so a call to anything else (a local remote-tracking ref, a missing --no-replace-objects) is red.
// What real git does with a replace graft is locked by push-scope-check.integration.test.ts.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { inProcessCli } from './helpers/in-process-cli.mjs'

const GUARD = new URL('../../../../plugin/bin/wt-push-scope-check.mjs', import.meta.url)
const ZERO = '0'.repeat(40)
const sha = (pair: string) => pair.repeat(20)
const A = sha('a1')
const B = sha('b2')
const C = sha('c3')
const D = sha('d4')
const E = sha('e5')
const M = sha('f6')
const N = sha('9a')
const P = sha('8b')
const TREE = sha('7c')
const BARE = '/fixture/remote.git'
const PUSH_ONLY = '/fixture/push-only.git'
const ENV = { WT_FIXTURE_MARK: 'kept' }
const LISTING = `${A}\trefs/heads/main\n${B}\trefs/heads/other\n${E}\trefs/heads/foreign\n`
const CAT_INPUT = `${A}\n${B}\n${E}\n`
const CAT_REPLY = `${A} commit\n${B} commit\n${E} missing\n`

type Reply = string | Error
type Call = { command: string; args: string[]; options: Record<string, unknown> }
type Opts = { remote?: string; remoteSha?: string; url?: string; branch?: string }

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

const key = (args: string[], input = '') => `${JSON.stringify(args)}|${input}`
const failure = (text: string) => Object.assign(new Error(text), { status: 128 })

/** One scripted git: replies by exact argv + stdin; anything unscripted throws like a failed git. */
function gitDouble(replies: Map<string, Reply>) {
  const calls: Call[] = []
  const run = (command: string, args: string[], options: Record<string, unknown>) => {
    calls.push({ command, args: [...args], options: { ...options } })
    const reply = replies.get(key(args.slice(1), String(options['input'])))
    if (reply === undefined) throw failure(`unscripted git call: ${JSON.stringify(args)}`)
    if (reply instanceof Error) throw reply
    return reply
  }
  return { run, calls }
}

// Expected calls are literals: the options every guard git call must carry.
function call(args: string[], input = ''): Call {
  return { command: 'git', args: ['--no-replace-objects', ...args],
    options: { encoding: 'utf8', maxBuffer: 268435456, stdio: ['pipe', 'pipe', 'pipe'], input } }
}

function lsCall(url: string): Call {
  const base = call(['ls-remote', '--heads', '--tags', url])
  return { ...base, options: { ...base.options, timeout: 60000, env: { WT_FIXTURE_MARK: 'kept', GIT_TERMINAL_PROMPT: '0' } } }
}

const REV = (ref: string) => ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]
const GET_URL = ['remote', 'get-url', '--push', 'fake']
const LS = (url: string) => ['ls-remote', '--heads', '--tags', url]
const CAT = ['cat-file', '--batch-check=%(objectname) %(objecttype)']
const LOG = ['log', '--no-walk=unsorted', '--no-show-signature', '--format=%H%x09%s', '--stdin']

function flags(o: Opts): string[] {
  const out: string[] = []
  if (o.branch !== undefined && o.remoteSha === undefined) out.push('--branch', o.branch)
  if (o.remoteSha !== undefined) out.push('--remote-sha', o.remoteSha)
  if (o.url !== undefined) out.push('--url', o.url)
  return out
}

function refusePrePush(): never { throw new Error('pre-push mode is not exercised here') }

function run(scope: unknown, ref: string, o: Opts, replies: Array<[string[], Reply, string?]>) {
  const dir = mkdtempSync(join(tmpdir(), 'wt-push-scope-unit-'))
  made.push(dir)
  const auth = join(dir, 'auth.json')
  writeFileSync(auth, JSON.stringify(scope))
  const git = gitDouble(new Map(replies.map(([args, reply, input]) => [key(args, input), reply])))
  const lines: string[] = []
  const console = { log: (text: string) => lines.push(`out:${text}`), error: (text: string) => lines.push(`err:${text}`) }
  const result = inProcessCli(GUARD, {
    args: ['--remote', o.remote ?? 'fake', '--ref', ref, '--authorized', auth, ...flags(o)], env: { ...ENV },
    modules: { 'node:child_process': { execFileSync: git.run }, 'node:fs': { readFileSync },
      './lib/host/push-guard-runtime.mjs': { runPrePush: refusePrePush } },
    globals: { console },
  })
  return { status: result.status, out: lines.join('\n'), lines, calls: git.calls, auth }
}

/** The replies of the new-destination path for `local`, with `known` as what rev-list excludes. */
function newRef(ref: string, local: string, outgoing: string, url = BARE): Array<[string[], Reply, string?]> {
  return [[REV(ref), `${local}\n`], [GET_URL, `${url}\n`], [LS(url), LISTING], [CAT, CAT_REPLY, CAT_INPUT],
    [['rev-list', '--stdin', local], outgoing, `^${A}\n^${B}\n`]]
}

function newRefCalls(ref: string, local: string, url = BARE): Call[] {
  return [call(REV(ref)), call(GET_URL), lsCall(url), call(CAT, CAT_INPUT), call(['rev-list', '--stdin', local], `^${A}\n^${B}\n`)]
}

const subjects = (...pairs: Array<[string, string]>) => pairs.map(([sha, s]) => `${sha}\t${s}\n`).join('')
const logReply = (shas: string[], ...pairs: Array<[string, string]>): [string[], Reply, string] =>
  [LOG, subjects(...pairs), `${shas.join('\n')}\n`]

describe('wt-push-scope-check: a NEW destination ref carries what the remote does not already hold', () => {
  it('passes when the scope names only the commit new to the remote, although another commit is absent from <remote>/main', () => {
    const r = run({ commits: [C] }, 'card', { remoteSha: ZERO, branch: 'main' }, newRef('card', C, `${C}\n`))
    expect(r.out).not.toContain(`UNAUTHORIZED COMMIT: ${B.slice(0, 7)}`)
    expect(r.status, r.out).toBe(0)
    expect(r.lines).toEqual(['out:wt-push-scope-check: all 1 commit(s) covered by authorized scope — OK'])
    expect(r.calls).toEqual(newRefCalls('card', C))
  })

  it('refuses a genuinely new commit that the scope does not name, and names only that commit', () => {
    const r = run({ commits: [] }, 'card', { remoteSha: ZERO, branch: 'main' },
      [...newRef('card', C, `${C}\n`), logReply([C], [C, 'C'])])
    expect(r.status, r.out).toBe(1)
    expect(r.out).toContain(`UNAUTHORIZED COMMIT: ${C.slice(0, 7)}`)
    expect(r.out).not.toContain(B.slice(0, 7))
    expect(r.out).toContain('1 unauthorized commit(s) out of 1')
    expect(r.lines).toEqual([`err:UNAUTHORIZED COMMIT: ${C.slice(0, 12)} C`,
      'err:wt-push-scope-check: 1 unauthorized commit(s) out of 1 new to fake about to be pushed (ref=card)'])
    expect(r.calls).toEqual([...newRefCalls('card', C), call(LOG, `${C}\n`)])
  })
})

describe('wt-push-scope-check: maxCount and the advertised refs of a NEW destination', () => {
  it('counts only the new commit against maxCount', () => {
    expect(run({ maxCount: 1 }, 'card', { remoteSha: ZERO, branch: 'main' }, newRef('card', C, `${C}\n`)).status).toBe(0)
    const refused = run({ maxCount: 0 }, 'card', { remoteSha: ZERO, branch: 'main' }, [...newRef('card', C, `${C}\n`), logReply([C], [C, 'C'])])
    expect(refused.status).toBe(1)
    expect(refused.lines[0]).toBe(`err:UNAUTHORIZED COMMIT: ${C.slice(0, 12)} C`)
  })

  it('trusts what the remote ADVERTISES, never a stale remote-tracking ref for a branch the remote deleted', () => {
    // card2 = A-D; `gone` (D) was deleted on the remote, so ls-remote does not list it. Any call
    // reading a local remote-tracking ref is unscripted and would change the recorded call list.
    const r = run({ commits: [] }, 'card2', { remoteSha: ZERO, branch: 'main' },
      [...newRef('card2', D, `${D}\n`), logReply([D], [D, 'D'])])
    expect(r.status, r.out).toBe(1)
    expect(r.out).toContain(`UNAUTHORIZED COMMIT: ${D.slice(0, 7)}`)
    expect(r.calls).toEqual([...newRefCalls('card2', D), call(LOG, `${D}\n`)])
  })

  it('passes a new card branch with an empty scope when the remote already holds every commit', () => {
    const r = run({ commits: [] }, 'other', { remoteSha: ZERO }, newRef('other', B, ''))
    expect(r.status, r.out).toBe(0)
    expect(r.out).toContain('no commits to push')
    expect(r.lines).toEqual(['out:wt-push-scope-check: no commits to push — OK'])
  })
})

describe('wt-push-scope-check: non-branch remote refs', () => {
  it('does not let a commit reachable only from a non-branch, non-tag remote ref (refs/pull/*) count as published', () => {
    // pr = A-P pushed to refs/pull/1/head: `ls-remote --heads --tags` does not advertise it.
    const r = run({ commits: [] }, 'pr', { remoteSha: ZERO }, [...newRef('pr', P, `${P}\n`), logReply([P], [P, 'P'])])
    expect(r.status, r.out).toBe(1)
    expect(r.out).toContain(`UNAUTHORIZED COMMIT: ${P.slice(0, 7)}`)
    expect(r.calls).toEqual([...newRefCalls('pr', P), call(LOG, `${P}\n`)])
  })
})

describe('wt-push-scope-check: an EXISTING destination ref carries what its current tip does not hold', () => {
  it('refuses card/x:main with an empty scope although the remote holds card/x on another branch', () => {
    const r = run({ commits: [] }, 'other', { remoteSha: A, branch: 'main' },
      [[REV('other'), `${B}\n`], [GET_URL, `${BARE}\n`], [REV(A), `${A}\n`], [['rev-list', B, `^${A}`], `${B}\n`], logReply([B], [B, 'B'])])
    expect(r.status, r.out).toBe(1)
    expect(r.out).toContain(`UNAUTHORIZED COMMIT: ${B.slice(0, 7)}`)
    expect(r.lines.at(-1)).toBe(`err:wt-push-scope-check: 1 unauthorized commit(s) out of 1 not on the destination's current tip ${A.slice(0, 12)} about to be pushed (ref=other)`)
    expect(r.calls).toEqual([call(REV('other')), call(GET_URL), call(REV(A)), call(['rev-list', B, `^${A}`]), call(LOG, `${B}\n`)])
  })

  it('resolves the destination tip from --branch when no --remote-sha is given', () => {
    const r = run({ commits: [] }, 'other', { branch: 'main' },
      [[REV('other'), `${B}\n`], [GET_URL, `${BARE}\n`], [LS(BARE), LISTING], [REV(A), `${A}\n`], [['rev-list', B, `^${A}`], `${B}\n`], logReply([B], [B, 'B'])])
    expect(r.status, r.out).toBe(1)
    expect(r.out).toContain(`UNAUTHORIZED COMMIT: ${B.slice(0, 7)}`)
    expect(r.calls).toEqual([call(REV('other')), call(GET_URL), lsCall(BARE), call(REV(A)), call(['rev-list', B, `^${A}`]), call(LOG, `${B}\n`)])
  })
})

describe('wt-push-scope-check: a force-push over an existing destination', () => {
  it('counts a force-push that REPLACES main with remote-held history as everything not on the old main', () => {
    const replies: Array<[string[], Reply, string?]> = [[REV('card'), `${C}\n`], [GET_URL, `${BARE}\n`], [REV(M), `${M}\n`],
      [['rev-list', C, `^${M}`], `${C}\n${B}\n`], logReply([C, B], [C, 'C'], [B, 'B'])]
    const refused = run({ commits: [] }, 'card', { remoteSha: M }, replies)
    expect(refused.status, refused.out).toBe(1)
    expect(refused.out).toContain(`UNAUTHORIZED COMMIT: ${B.slice(0, 7)}`)
    expect(refused.out).toContain(`UNAUTHORIZED COMMIT: ${C.slice(0, 7)}`)
    expect(refused.out).toContain('2 unauthorized commit(s) out of 2')
    expect(refused.lines.slice(0, 2)).toEqual([`err:UNAUTHORIZED COMMIT: ${C.slice(0, 12)} C`, `err:UNAUTHORIZED COMMIT: ${B.slice(0, 12)} B`])
    expect(run({ commits: [B, C] }, 'card', { remoteSha: M }, replies).status).toBe(0)
  })
})

describe('wt-push-scope-check: an EXISTING destination it cannot place', () => {
  it('fails closed when the destination tip is not in this clone', () => {
    const r = run({ commits: [C] }, 'card', { remoteSha: E }, [[REV('card'), `${C}\n`], [GET_URL, `${BARE}\n`], [REV(E), failure('fatal: Needed a single revision')]])
    expect(r.status, r.out).toBe(2)
    expect(r.out).toContain('not in this clone')
    expect(r.calls).toEqual([call(REV('card')), call(GET_URL), call(REV(E))])
  })

  it('requires --remote-sha or --branch', () => {
    const r = run({ commits: [C] }, 'card', {}, [])
    expect(r.status, r.out).toBe(2)
    expect(r.out).toContain('--remote-sha')
    expect(r.calls).toEqual([])
  })
})

describe('wt-push-scope-check: the URL git actually pushes to', () => {
  it('lists the PUSH url given by --url, not the fetch url of the remote name', () => {
    // push-only.git holds main only: B is not advertised there.
    const r = run({ commits: [C] }, 'card', { remoteSha: ZERO, url: PUSH_ONLY }, [[REV('card'), `${C}\n`], [LS(PUSH_ONLY), `${A}\trefs/heads/main\n`],
      [CAT, `${A} commit\n`, `${A}\n`], [['rev-list', '--stdin', C], `${C}\n${B}\n`, `^${A}\n`], logReply([B], [B, 'B'])])
    expect(r.status, r.out).toBe(1)
    expect(r.out).toContain(`UNAUTHORIZED COMMIT: ${B.slice(0, 7)}`)
    expect(r.calls).toEqual([call(REV('card')), lsCall(PUSH_ONLY), call(CAT, `${A}\n`), call(['rev-list', '--stdin', C], `^${A}\n`), call(LOG, `${B}\n`)])
  })

  it('uses the configured pushurl when --url is not given', () => {
    const r = run({ commits: [C] }, 'card', { remoteSha: ZERO }, [[REV('card'), `${C}\n`], [GET_URL, `${PUSH_ONLY}\n`], [LS(PUSH_ONLY), `${A}\trefs/heads/main\n`],
      [CAT, `${A} commit\n`, `${A}\n`], [['rev-list', '--stdin', C], `${C}\n${B}\n`, `^${A}\n`], logReply([B], [B, 'B'])])
    expect(r.status, r.out).toBe(1)
    expect(r.out).toContain(`UNAUTHORIZED COMMIT: ${B.slice(0, 7)}`)
    expect(r.calls[2]).toEqual(lsCall(PUSH_ONLY))
  })
})

describe('wt-push-scope-check: replace refs never take part', () => {
  it('does not let a replace graft hide a new commit behind a published one', () => {
    // sneak = A-N. Every call carries --no-replace-objects, so git reports N as outgoing for both
    // destinations; the real-git effect of that flag is locked in the integration twin.
    const newDest = run({ commits: [] }, 'sneak', { remoteSha: ZERO }, [...newRef('sneak', N, `${N}\n`), logReply([N], [N, 'N'])])
    expect(newDest.status, newDest.out).toBe(1)
    expect(newDest.out).toContain(`UNAUTHORIZED COMMIT: ${N.slice(0, 12)}`)
    const existing = run({ commits: [] }, 'sneak', { remoteSha: B },
      [[REV('sneak'), `${N}\n`], [GET_URL, `${BARE}\n`], [REV(B), `${B}\n`], [['rev-list', N, `^${B}`], `${N}\n`], logReply([N], [N, 'N'])])
    expect(existing.status, existing.out).toBe(1)
    expect(existing.out).toContain(`UNAUTHORIZED COMMIT: ${N.slice(0, 12)}`)
    for (const recorded of [...newDest.calls, ...existing.calls]) expect(recorded.args[0]).toBe('--no-replace-objects')
  })
})

describe('wt-push-scope-check: refusals before the remote is measured', () => {
  it('refuses a ref that is not a commit', () => {
    const r = run({ commits: [] }, TREE, { remoteSha: ZERO }, [[REV(TREE), failure('')]])
    expect(r.status, r.out).toBe(2)
    expect(r.out).toContain('not a commit')
    expect(r.calls).toEqual([call(REV(TREE))])
  })

  it('rejects a scope entry too short to name one commit', () => {
    const r = run({ commits: [C.slice(0, 1)] }, 'card', { remoteSha: ZERO }, [])
    expect(r.status, r.out).toBe(2)
    expect(r.out).toContain('at least 7 hex')
    expect(r.calls).toEqual([])
  })
})

describe('wt-push-scope-check: fails closed when it cannot measure', () => {
  it('when the remote cannot be listed', () => {
    const dead = '/fixture/does-not-exist.git'
    const r = run({ commits: [C] }, 'card', { remote: 'dead', remoteSha: ZERO, branch: 'main' },
      [[REV('card'), `${C}\n`], [['remote', 'get-url', '--push', 'dead'], `${dead}\n`], [LS(dead), failure('fatal: does-not-exist.git does not appear to be a git repository')]])
    expect(r.status, r.out).toBe(2)
    expect(r.out).toContain('could not list the refs')
    expect(r.lines).toEqual([`err:could not list the refs of remote "dead" at ${dead} (fail-closed: without them the outgoing set is unknown): fatal: does-not-exist.git does not appear to be a git repository`])
  })

  it('when git cat-file fails', () => {
    const r = run({ commits: [C] }, 'card', { remoteSha: ZERO }, [[REV('card'), `${C}\n`], [GET_URL, `${BARE}\n`], [LS(BARE), LISTING], [CAT, failure('shim: cat-file refused'), CAT_INPUT]])
    expect(r.status, r.out).toBe(2)
    expect(r.out).toContain('could not check which advertised objects')
    expect(r.lines).toEqual(['err:could not check which advertised objects exist in this clone (fail-closed): shim: cat-file refused'])
  })
})
