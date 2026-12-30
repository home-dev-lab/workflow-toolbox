// Unit: gate decisions use explicit record, filesystem, environment and Git responses.
import { readFileSync } from 'node:fs'
import { lotMemoryFiles } from './helpers/lot10-memory-files.js'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { gateEvidenceUnit } from './helpers/gate-evidence-unit.js'
import { gateEvidenceRuntime } from './helpers/gate-evidence-runtime.js'
import { gatedCommand } from './helpers/word-gate-registrations.js'

const roots: string[] = []
const fs = lotMemoryFiles()
const { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } = fs
const tmpdir = () => '/fixture/tmp'
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'gate-evidence-unit-'))
  roots.push(root)
  return gateEvidenceRuntime(root, fs)
}
function output(result: { stdout: string }) { return JSON.parse(result.stdout).hookSpecificOutput }

describe('gate record decisions without git or machine state', () => {
  const gate = { name: 'test' }
  const green = { version: 2, exit: 0, tree: 'tree', head: 'commit', dirty: false }
  it.each([
    [null, 'MISSING'],
    [{ ...green, exit: 7 }, 'RED (exit 7)'],
    [{ ...green, version: 1 }, 'STALE (record predates version 2)'],
    [{ ...green, head: 'other' }, 'STALE (recorded tree does not match pushed commit)'],
    [{ ...green, dirty: true }, 'STALE (recorded tree does not match pushed commit)'],
  ])('classifies pushed record %j', (record, status) => {
    const unit = gateEvidenceUnit(record)
    expect(unit.problems('/selected', { gates: [gate] }, { pushedCommit: 'commit' })).toEqual([{ gate, status }])
    expect(unit.reads).toHaveLength(1)
  })
  it('accepts the exact clean pushed commit without querying the index', () => {
    expect(gateEvidenceUnit(green).problems('/selected', { gates: [gate] }, { pushedCommit: 'commit' })).toEqual([])
  })
  it('accepts an equal tree with no staged paths', () => {
    expect(gateEvidenceUnit(green).problems('/selected', { gates: [gate] }, { signature: 'tree' })).toEqual([])
  })
  it('refuses a different tree even with no staged paths', () => {
    expect(gateEvidenceUnit(green).problems('/selected', { gates: [gate] }, { signature: 'other' }))
      .toEqual([{ gate, status: 'STALE (signature differs or staged file changed after gate)' }])
  })
})

it('accepts an unchanged staged set with over 40,000 characters of literal pathspecs in batches', () => {
  const root = '/selected'
  const paths = Array.from({ length: 600 }, (_, index) => `plugin/${String(index).padStart(4, '0')}-${'long-filename-'.repeat(5)}.mjs`)
  expect(paths.map((file) => `:(literal)${file}`).join('').length).toBeGreaterThan(40_000)
  const signature = 'gated-tree'
  const calls: string[][] = []
  const unit = gateEvidenceUnit({ version: 2, exit: 0, tree: signature })
  const problems = unit.problems(root, { gates: [{ name: 'test' }] }, {
    signature,
    paths,
    gitRunner: (cwd: string, args: string[], options: { env: Record<string, string> }) => {
      expect(cwd).toBe('/selected')
      expect(options).toEqual({ env: {} })
      const batch = Math.floor(calls.length / 2)
      const prefix = calls.length % 2 === 0 ? ['ls-files', '-v', '-z'] : ['diff', '--no-ext-diff', '--no-textconv', '--binary']
      expect(args).toEqual([...prefix, '--', ...paths.slice(batch * 100, (batch + 1) * 100).map((file) => `:(literal)${file}`)])
      calls.push(args)
      return args[0] === 'ls-files' ? paths.slice(batch * 100, (batch + 1) * 100).map((file) => `H ${file}\0`).join('') : ''
    },
  })
  expect(problems).toEqual([])
  expect(calls.length).toBeGreaterThan(1)
  expect(calls.every((args) => args.slice(args.indexOf('--') + 1).length <= 100)).toBe(true)
  expect(calls).toHaveLength(12)
})

it('is registered as a PreToolUse Bash hook with its timeout', () => {
  const manifest = JSON.parse(readFileSync(fileURLToPath(new URL('../../../../plugin/.claude-plugin/plugin.json', import.meta.url)), 'utf8'))
  const group = (manifest.hooks?.PreToolUse ?? []).find((entry: { hooks?: Array<{ command?: string }> }) =>
    (entry.hooks ?? []).some((hook) => hook.command?.includes('wt-release-push-evidence-guard-hook.mjs')),
  )
  expect(group?.matcher).toBe('Bash')
  expect(group?.hooks).toContainEqual(expect.objectContaining({
    command: gatedCommand({ hook: 'wt-release-push-evidence-guard-hook.mjs', words: ['push'] }), timeout: 5,
  }))
})

it.each(['S ', 'h ', 's '])('refuses incomparable index flags %s', flags => {
  const unit = gateEvidenceUnit({ version: 2, exit: 0, tree: 'tree' })
  const calls: string[][] = []
  expect(unit.problems('/selected', { gates: [{ name: 'test' }] }, {
    signature: 'tree', paths: ['plugin/thing.mjs'],
    gitRunner: (_cwd: string, args: string[]) => { calls.push(args); return `${flags}plugin/thing.mjs\0` },
  })).toEqual([{ gate: { name: 'test' }, status: 'STALE (signature differs or staged file changed after gate)' }])
  expect(calls).toHaveLength(1)
})

it.each(['index bytes differ', 'index mode differs', 'index read fails'])('fails closed when %s', reason => {
  const unit = gateEvidenceUnit({ version: 2, exit: 0, tree: 'tree' })
  expect(unit.problems('/selected', { gates: [{ name: 'test' }] }, {
    signature: 'tree', paths: ['plugin/thing.mjs'],
    gitRunner: (_cwd: string, args: string[]) => {
      if (args[0] === 'ls-files') return 'H plugin/thing.mjs\0'
      if (reason === 'index read fails') throw new Error('controlled unreadable index')
      return reason
    },
  })).toEqual([{ gate: { name: 'test' }, status: 'STALE (signature differs or staged file changed after gate)' }])
})

it('is silent without a declaration or when staged files are outside declared paths', () => {
  const undeclared = fixture()
  undeclared.state.declaration = null
  expect(undeclared.run().stdout).toBe('')
  const outside = fixture()
  outside.state.paths = ['outside.txt']
  expect(outside.run().stdout).toBe('')
})

it('refuses on the twentieth firing and ignores prose heredocs mentioning git commit', () => {
  const unit = fixture()
  for (let i = 0; i < 19; i++) {
    const notice = output(unit.run())
    expect(notice.additionalContext).toContain(`Probation: ${19 - i} firing(s) remain before refusal.`)
    expect(notice.permissionDecision).toBeUndefined()
  }
  expect(output(unit.run()).permissionDecision).toBe('deny')
  expect(output(unit.run()).permissionDecision).toBe('deny')
  expect(unit.events).toHaveLength(21)
  expect(unit.events.slice(0, 19).every(event => event.decision === 'warned' && event.class === 'gate-evidence-missing')).toBe(true)
  expect(unit.events.slice(19).every(event => event.decision === 'blocked' && event.class === 'gate-evidence-missing')).toBe(true)
  expect(unit.run(false, "cat <<'EOF'\ngit commit -m x\nEOF").stdout).toBe('')
})

it('emits a schema-valid denial from isolated seeded probation state', () => {
  const unit = fixture()
  unit.state.firings = 19
  const result = unit.run()
  expect(result.status).toBe(0)
  expect(result.stderr).toBe('')
  expect(output(result).permissionDecision).toBe('deny')
  expect(output(result).permissionDecisionReason).toContain('test: MISSING')
})

it('preserves no-stage and merge exemptions, eligibility, observe mode and fail-open', () => {
  const unit = fixture()
  unit.state.paths = []
  expect(unit.run().stdout).toBe('')
  unit.state.paths = ['plugin/thing.mjs']
  for (const payload of [{ tool_name: 'Read' }, { hook_event_name: 'PostToolUse' }, { agent_id: 'child' }, { tool_input: {} }]) {
    expect(unit.run(false, undefined, {}, payload).stdout).toBe('')
  }
  expect(unit.run(false, 'git status').stdout).toBe('')
  expect(unit.run(false, undefined, { WT_GUARD_MODE: 'observe' }).stdout).toBe('')
  const invalid = unit.run(false, undefined, {}, '{')
  expect(invalid).toMatchObject({ status: 0, stdout: '' })
  expect(invalid.stderr).toContain('FAILED OPEN')
  mkdirSync(join(roots.at(-1)!, '.git'))
  writeFileSync(unit.mergeHead, unit.state.head)
  expect(unit.run().stdout).toBe('')
})

it('allows a release push without a gate declaration', () => {
  const unit = fixture()
  unit.state.declaration = null
  const notice = output(unit.run(true))
  expect(notice.additionalContext).toContain('no .wt-gates.json declaration')
  expect(notice.permissionDecision).toBeUndefined()
})

it.each(['git push', 'git push public HEAD:feature', 'git push public missing-object:main'])('warns once for unresolved push %s', command => {
  const unit = fixture()
  unit.state.remoteDefault = null
  const notice = output(unit.run(true, command))
  expect(notice.additionalContext).toContain('Could not resolve the release branch')
  expect(notice.permissionDecision).toBeUndefined()
  expect(unit.run(true, command).stdout).toBe('')
})

it.each(['main', 'master'])('uses literal %s fallback and refuses missing/red evidence without a skipped-trailer exemption', branch => {
  const unit = fixture()
  unit.state.remoteDefault = null
  const command = `git push public HEAD:${branch}`
  const missing = output(unit.run(true, command))
  expect(missing.permissionDecision).toBe('deny')
  expect(missing.permissionDecisionReason).toContain('literal main/master fallback')
  expect(missing.permissionDecisionReason).toContain('test: MISSING')
  expect(missing.permissionDecisionReason).toContain('does not accept a gates: skipped trailer')
  unit.state.problems[0]!.status = 'RED (exit 7)'
  const red = output(unit.run(true, command))
  expect(red.permissionDecision).toBe('deny')
  expect(red.permissionDecisionReason).toContain('test: RED (exit 7)')
})

it.each(['git push public HEAD:main', 'git push public --delete main', 'git push public --all', 'git status && git push public HEAD:main'])(
  'delivers delegate refusals for %s and records muted refusals as silent', command => {
    const unit = fixture()
    const denied = unit.run(true, command, {}, { agent_id: 'child' })
    expect(denied.status).toBe(0)
    expect(output(denied).permissionDecision).toBe('deny')
    expect(unit.run(true, command, { WT_GUARD_MODE: 'observe' }, { agent_id: 'child' }).stdout).toBe('')
    expect(unit.events.map(entry => entry.decision)).toEqual(['blocked', 'silent'])
  },
)

it('is silent for a push to a non-release ref', () => {
  expect(fixture().run(true, 'git push public HEAD:develop')).toMatchObject({ status: 0, stderr: '', stdout: '' })
})

it.each(['-u', '--set-upstream', '--force-if-includes'])('recognizes the corrected %s flag form', flag => {
  const result = fixture().run(true, `git push ${flag} public HEAD:main`)
  expect(result.status).toBe(0)
  expect(result.stderr).toBe('')
  expect(output(result).permissionDecision).toBe('deny')
})

it.each(['git push --repo public HEAD:main', 'git push --repo=public HEAD:main', 'git push --signed public HEAD:main'])(
  'does not lose the remote or refspec for option-bearing form %s', command => {
    const notice = output(fixture().run(true, command))
    expect(notice.permissionDecision).toBe('deny')
    expect(notice.permissionDecisionReason).toContain('test: MISSING')
  },
)

it.each([
  ['git push public --all', '--all'], ['git push public --mirror', '--mirror'],
  ['git push public :', "matching refspec ':'"], ['git push public refs/heads/*:refs/heads/*', 'wildcard refspec'],
])('refuses release-capable non-literal form %s', (command, form) => {
  const notice = output(fixture().run(true, command))
  expect(notice.permissionDecision).toBe('deny')
  expect(notice.permissionDecisionReason).toContain(form)
  expect(notice.permissionDecisionReason).toContain("release branch 'main'")
})

it.each([';', '&&', '||', '|', '\n'])('refuses a release push sharing a command across %s', separator => {
  const notice = output(fixture().run(true, `true ${separator} git push public HEAD:main`))
  expect(notice.permissionDecision).toBe('deny')
  expect(notice.permissionDecisionReason).toContain('must be the whole Bash command')
})

it('does not treat a quoted separator as a second shell segment', () => {
  expect(fixture().run(true, 'git push public "HEAD:feature;one"')).toMatchObject({ status: 0, stderr: '', stdout: '' })
})

it.each(['git push public :main', 'git push --delete public main'])('refuses release deletion and states guard composition for %s', command => {
  const notice = output(fixture().run(true, command))
  expect(notice.permissionDecision).toBe('deny')
  expect(notice.permissionDecisionReason).toContain("Refused deletion of release branch 'main'")
  expect(notice.permissionDecisionReason).toContain('main guard independently refuses remote deletion')
})

it('release pushes with repeated release refspecs must serialize one JSON document', () => {
  const unit = fixture()
  unit.state.declaration = null
  const result = unit.run(true, 'git push public HEAD:main HEAD:main')
  expect(result).toMatchObject({ status: 0, stderr: '' })
  const single = output(unit.run(true)).additionalContext
  expect(JSON.parse(result.stdout)).toEqual({
    hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: `${single}\n${single}` },
  })
})

it.each([
  [false, 'HEAD:main :main', "Refused deletion of release branch 'main'"],
  [true, 'missing-object:main HEAD:main', 'test: MISSING'],
] as const)('release pushes discard earlier notices when a later target is refused (%s, %s)', (declared, refspecs, reason) => {
  const unit = fixture()
  if (!declared) unit.state.declaration = null
  const result = unit.run(true, `git push public ${refspecs}`)
  expect(result).toMatchObject({ status: 0, stderr: '' })
  expect(output(result)).toEqual({
    hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining(reason),
  })
})

it('release pushes combine unresolved and fresh notices in target order and still warn only once', () => {
  const unit = fixture()
  unit.state.problems = []
  const command = 'git push public HEAD:main missing-object:main HEAD:main'
  const single = output(unit.run(true)).additionalContext
  const notice = output(unit.run(true, command))
  expect(notice.hookEventName).toBe('PreToolUse')
  expect(notice.permissionDecision).toBeUndefined()
  expect(notice.additionalContext.split('\n')).toEqual([single, expect.stringContaining('Could not resolve the release branch'), single])
  expect(output(unit.run(true, command)).additionalContext).toBe(`${single}\n${single}`)
})

it('flushes one collected notice before a later target fails open', () => {
  const unit = fixture()
  unit.state.failCheck = 2
  const command = 'git push public missing-object:main missing-object:main'
  const result = unit.run(true, command)
  expect(result.status).toBe(0)
  expect(result.stderr).toContain('FAILED OPEN - later target fixture')
  expect(result.stdout, 'the collected warning must survive the later target exception').not.toBe('')
  expect(output(result).additionalContext).toContain('Could not resolve the release branch')
  expect(unit.run(true, command).stdout).toBe('')
})

it('continues to a later refusal when the warn-once state directory is unwritable', () => {
  const unit = fixture()
  unit.state.denyMarkerWrite = true
  const result = unit.run(true, 'git push public missing-object:main :main')
  expect(result.stderr).toBe('')
  expect(result.stdout, 'marker bookkeeping must not drop the later refusal').not.toBe('')
  expect(output(result).permissionDecisionReason).toContain('Refused deletion')
  expect(existsSync(unit.marker)).toBe(false)
})

it('collects the warning even when its marker cannot be written', () => {
  const unit = fixture()
  unit.state.denyMarkerWrite = true
  const result = unit.run(true, 'git push public missing-object:main')
  expect(result.stderr).toBe('')
  expect(output(result).additionalContext).toContain('Could not resolve the release branch')
})
