import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { waveFactsFixture } from './helpers/wave-facts-fixture.js'

const sandbox = waveFactsFixture(), { fs } = sandbox
const chmodSync = fs.chmodSync, existsSync = fs.existsSync, linkSync = fs.linkSync, mkdtempSync = fs.mkdtempSync
const readFileSync = fs.readFileSync, readdirSync = fs.readdirSync, rmSync = fs.rmSync, symlinkSync = fs.symlinkSync
const unlinkSync = fs.unlinkSync, writeFileSync = fs.writeFileSync
const tmpdir = () => '/fixture'
const execFileSync = sandbox.execFileSync
const process = { cwd: () => '/fixture', execPath: 'node' }
const gatherFacts = (options: unknown) => (sandbox.facts.gatherFacts as (options: unknown) => Promise<unknown>)(options)
const writeFacts = (facts: unknown, out: string) => (sandbox.facts.writeFacts as (facts: unknown, out: string) => void)(facts, out)
const runCli = (args: string[], deps: unknown) => (sandbox.facts.runCli as (args: string[], deps: unknown) => Promise<number>)(args, deps)
const buildTrapSet = (root: string) => (sandbox.build.buildTrapSet as (root: string) => unknown)(root)
async function spawnSync(binary: string, args: string[], options: { encoding?: string; env?: unknown }) {
  expect(binary).toBe('node'); expect(args.slice(0, 3)).toEqual(cliArgs); expect(options).toEqual({ encoding: 'utf8' })
  let stdout = '', stderr = ''
  const status = await runCli(args.slice(3), { stdout: (text: string) => { stdout += text }, stderr: (text: string) => { stderr += text } })
  return { status, stdout, stderr }
}

type Check = { status: string; result: string | null; reason: string; evidence: string[] }
type FactCard = { id: string; commentsRead: number; checks: Record<string, Check> }
type Facts = { cards: FactCard[]; overlaps: { path: string; repo: string; cards: string[] }[] }
type Card = { id: string; name: string; list: string; labels: string[]; description: string;
  updatedAt: string; commentsTotal: number; comments: { id: string; createdAt: string; text: string }[] }
type Fixture = { repos: { name: string; path: string }[]; exportFile: string; cards: Record<string, string> }
const root = resolve(import.meta.dirname, '../../../..')
const clock = '2026-11-19T15:00:00.000Z'
const cliArgs = ['--import', pathToFileURL(join(import.meta.dirname, 'fixtures/wave-facts/seal-network.mjs')).href, join(root, 'plugin/bin/wt-wave-facts.mjs')]
const checks = ['board-state', 'labels', 'depends-on', 'dod', 'comments-complete', 'commit-refs', 'path-refs', 'symbol-refs', 'ownership']
let dir: string, fixture: Fixture, facts: Facts, exported: { candidates: Card[]; others: Card[]; board: { lists: string[] } }
const check = (key: string, name: string) => facts.cards.find((card) => card.id === fixture.cards[key])!.checks[name]!
const git = (repo: string, ...args: string[]) => String(execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 20_000, maxBuffer: 8 * 1024 * 1024 })).trim()
const options = () => ({ cardsFile: fixture.exportFile, repos: fixture.repos, out: join(dir, 'facts'), now: clock })

beforeAll(async () => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('test network is sealed') }))
  dir = mkdtempSync(join(tmpdir(), 'wave-facts-'))
  fixture = buildTrapSet(join(dir, 'traps')) as Fixture
  exported = JSON.parse(readFileSync(fixture.exportFile, 'utf8'))
  facts = await gatherFacts(options()) as Facts
}, 30_000)
afterAll(() => { vi.unstubAllGlobals(); if (dir) rmSync(dir, { recursive: true, force: true }) })

async function changedCard(changes: Partial<Card>, description?: string) {
  const candidate = { ...exported.candidates[13]!, ...changes }
  if (description !== undefined) candidate.description = description
  const file = join(dir, 'synthetic.json')
  writeFileSync(file, JSON.stringify({ ...exported, candidates: [candidate] }))
  return (await gatherFacts({ ...options(), cardsFile: file }) as Facts).cards[0]!
}

describe('wave facts seeded checks', () => {
  it('board-state: warns on ownership, passes open and fails closed cards', async () => {
    expect(check('T06', 'board-state')).toMatchObject({ status: 'done', result: 'warn' })
    expect(check('T14', 'board-state')).toMatchObject({ status: 'done', result: 'pass' })
    expect((await changedCard({ list: 'Done' })).checks['board-state']).toMatchObject({ status: 'done', result: 'fail', reason: 'closed on the board' })
    expect((await changedCard({ list: 'NotDoing' })).checks['board-state']!.result).toBe('fail')
  })
  it('labels: rejects both duplicate priorities and missing effort', () => {
    expect(check('T13', 'labels')).toMatchObject({ status: 'done', result: 'fail' })
    expect(check('T13', 'labels').reason).toContain('priority: 2 (P0,P2)')
    expect(check('T13', 'labels').reason).toContain('effort: missing')
    expect(check('T14', 'labels')).toMatchObject({ status: 'done', result: 'pass' })
  })
  it('depends-on: names unfinished, missing, unknown and malformed dependencies', async () => {
    expect(check('T04', 'depends-on')).toMatchObject({ status: 'done', result: 'fail' })
    expect(check('T04', 'depends-on').reason).toContain(fixture.cards.T15)
    expect(check('T04', 'depends-on').reason).toContain('In Progress')
    expect(check('T14', 'depends-on')).toMatchObject({ status: 'done', result: 'pass' })
    expect((await changedCard({}, 'Done when: clear.')).checks['depends-on']!.reason).toBe('no Depends-on line')
    expect((await changedCard({}, 'Depends-on: #9000000000000000999')).checks['depends-on']).toMatchObject({ status: 'impossible', result: null, reason: expect.stringContaining('could not resolve') })
    expect((await changedCard({}, 'Depends-on: later')).checks['depends-on']!.result).toBe('fail')
    expect((await changedCard({}, `Depends-on: #${fixture.cards.T14}`)).checks['depends-on']!.result).toBe('fail')
  })
})

describe('wave facts card text checks', () => {
  it('dod: requires an explicit line marker and accepts decorated comment criteria', async () => {
    expect(check('T08', 'dod')).toMatchObject({ status: 'done', result: 'fail', reason: 'no explicit definition of done marker' })
    expect(check('T14', 'dod')).toMatchObject({ status: 'done', result: 'pass' })
    const comments = [{ id: 'criterion', createdAt: clock, text: '> **aCcEpTaNcE:** tests pass' }]
    expect((await changedCard({ comments }, 'A sentence mentioning DoD is not a marker.')).checks.dod!.result).toBe('pass')
    expect((await changedCard({ comments: [] }, 'A sentence mentioning DoD is not a marker.')).checks.dod!.result).toBe('fail')
  })
  it('dod: accepts the board done-criteria block', async () => {
    const block = 'Work text.\n\n<!-- done-criteria v1 -->\ntext: each branch is merged or closed.\n<!-- /done-criteria -->\n\nDepends-on: none'
    expect((await changedCard({ comments: [] }, block)).checks.dod).toMatchObject({ status: 'done', result: 'pass' })
  })
  it('symbol-refs: a token that looks like a git option is searched, never parsed as an option', async () => {
    const card = await changedCard({}, 'The CLI must accept `--help` again.\n\nDone when: it prints usage.\n\nDepends-on: none')
    expect(card.checks['symbol-refs']).toMatchObject({ status: 'done' })
  })
  it('comments-complete: never presents incomplete reading as done', () => {
    expect(check('T09', 'comments-complete')).toMatchObject({ status: 'not_done', result: null, reason: 'read 2 of 6 comments' })
    expect(check('T14', 'comments-complete')).toMatchObject({ status: 'done', result: 'pass' })
  })
})

describe('wave facts repository evidence', () => {
  it('commit-refs: resolves abbreviated and full commits, ignores unknown hex', async () => {
    const app = fixture.repos[0]!.path
    const sha = git(app, 'log', 'main', '--format=%H', '--grep=add retryBudget')
    const result = (await changedCard({}, `Depends-on: none\nDone when: review ${sha.slice(0, 9)}; deadbee; (${sha}).`)).checks['commit-refs']!
    expect(result).toMatchObject({ status: 'done', result: 'warn' })
    expect(result.evidence).toContain(`${sha} app: on origin/HEAD`)
    expect(result.evidence.join('\n')).not.toContain('deadbee')
    expect(check('T14', 'commit-refs')).toMatchObject({ status: 'done', result: 'info', reason: 'no commit references' })
  })
  it('path-refs: detects wrong repository and snapshots target bytes', () => {
    expect(check('T03', 'path-refs')).toMatchObject({ status: 'done', result: 'fail', reason: 'named paths live in kit' })
    expect(check('T14', 'path-refs')).toMatchObject({ status: 'done', result: 'pass' })
    const snapshot = join(dir, 'facts/tree/app/src/queue.mjs')
    expect(readFileSync(snapshot, 'utf8')).toBe(execFileSync('git', ['-C', fixture.repos[0]!.path, 'show', 'origin/HEAD:src/queue.mjs'], { encoding: 'utf8' }))
    expect(check('T14', 'path-refs').evidence.join('\n')).toContain('tree/app/src/queue.mjs')
  })
})

describe('wave facts symbols and owners', () => {
  it('symbol-refs: counts present and absent symbols independently of history', () => {
    expect(check('T01', 'symbol-refs')).toMatchObject({ status: 'done', result: 'info' })
    expect(check('T01', 'symbol-refs').evidence.join('\n')).toMatch(/retryBudget app: [1-9]\d* hits/)
    expect(check('T14', 'symbol-refs')).toMatchObject({ status: 'done', result: 'info' })
    expect(check('T14', 'symbol-refs').evidence.join('\n')).toContain('jitterMs app: 0 hits')
  })
  it('ownership: reports matching branch tips and dates and passes unowned cards', () => {
    expect(check('T06', 'ownership')).toMatchObject({ status: 'done', result: 'warn' })
    expect(check('T06', 'ownership').evidence.join('\n')).toContain(`card/${fixture.cards.T06!.slice(0, 10)}-cache-ttl`)
    expect(check('T06', 'ownership').evidence.join('\n')).toMatch(/[a-f0-9]{40}.*2026-11-19/)
    expect(check('T14', 'ownership')).toMatchObject({ status: 'done', result: 'pass' })
  })
  it('ownership: passes a genuinely unowned id', async () => {
    expect((await changedCard({ id: '8000000000000000101' })).checks.ownership).toMatchObject({ status: 'done', result: 'pass' })
  })
  it('overlaps: groups shared paths by repo and includes the conflicting pair', () => {
    expect(facts.overlaps).toContainEqual({ path: 'bin/cli.mjs', repo: 'app', cards: expect.arrayContaining([fixture.cards.T11, fixture.cards.T12]) })
    expect(facts.cards).toHaveLength(14)
    for (const card of facts.cards) expect(Object.keys(card.checks).sort()).toEqual([...checks].sort())
  })
})

describe('wave facts boundaries', () => {
  it('matches basenames and strips line suffixes; missing paths warn', async () => {
    expect((await changedCard({}, 'Edit `queue.mjs:12`, then test.')).checks['path-refs']!.result).toBe('pass')
    expect((await changedCard({}, 'Edit "missing/absent.ts:4".')).checks['path-refs']!.result).toBe('warn')
  })
  it('records missing repo failures as impossible and keeps all checks present', async () => {
    const result = await gatherFacts({ ...options(), repos: [{ name: 'missing', path: join(dir, 'absent') }] }) as Facts
    for (const name of ['commit-refs', 'path-refs', 'symbol-refs', 'ownership']) expect(result.cards[13]!.checks[name]).toMatchObject({ status: 'impossible', result: null })
    expect(result.cards[13]!.checks.labels!.result).toBe('pass')
  })
  it('CLI: writes JSON and digest; invalid usage exits 2 and names a fix', async () => {
    const out = join(dir, 'cli')
    const result = await spawnSync(process.execPath, [...cliArgs, '--out', out,
      '--cards-file', fixture.exportFile, ...fixture.repos.flatMap((repo) => ['--repo', `${repo.name}=${repo.path}`]), '--now', clock], { encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(readFileSync(join(out, 'facts.json'), 'utf8')).generatedAt).toBe(clock)
    expect(readFileSync(join(out, 'facts.md'), 'utf8')).toContain('| path-refs |')
    const bad = await spawnSync(process.execPath, cliArgs, { encoding: 'utf8' })
    expect(bad.status).toBe(2)
    expect(bad.stderr).toContain('--out')
    expect(await runCli(['--out', out, '--cards', ''], { stderr: () => {} })).toBe(2)
  })
  it('rejects an empty export rather than exiting successfully', async () => {
    const file = join(dir, 'empty.json')
    writeFileSync(file, JSON.stringify({ ...exported, candidates: [] }))
    expect(await runCli(['--out', join(dir, 'empty-out'), '--cards-file', file], { stderr: () => {} })).toBe(2)
  })
  it('writeFacts: includes every card/check in the digest', async () => {
    await writeFacts(facts, join(dir, 'digest'))
    const md = readFileSync(join(dir, 'digest/facts.md'), 'utf8')
    for (const name of checks) expect(md).toContain(`| ${name} |`)
    expect(md.split('\n').filter((line) => line.startsWith('| 9000'))).toHaveLength(14 * checks.length)
  })
})

describe('wave facts digest cells', () => {
  it('writeFacts: escapes a pipe and folds line breaks so the digest row keeps its five cells', async () => {
    const card = facts.cards[0]!
    const piped = { ...facts, cards: [{ ...card, checks: { labels: { ...card.checks.labels!, reason: 'a | b\r\n\nc' } } }] }
    await writeFacts(piped, join(dir, 'digest-pipe'))
    const row = readFileSync(join(dir, 'digest-pipe/facts.md'), 'utf8').split('\n').find((line) => line.includes('| labels |'))!
    expect(row).toContain('a \\| b c |')
    expect(row.split(/(?<!\\)\|/)).toHaveLength(7)
  })
})

describe('wave facts bounded and read-only evidence', () => {
  it('uses the pinned ref, not working tree edits, and preserves binary snapshot bytes', async () => {
    const app = fixture.repos[0]!.path
    const original = readFileSync(join(app, 'src/queue.mjs'))
    try {
      writeFileSync(join(app, 'src/queue.mjs'), 'uncommitted content')
      const result = await changedCard({}, 'Edit `src/queue.mjs` and `assets/payload.bin`.')
      expect(result.checks['path-refs']!.result).toBe('pass')
      expect(readFileSync(join(dir, 'facts/tree/app/src/queue.mjs'))).toEqual(original)
      expect(readFileSync(join(dir, 'facts/tree/app/assets/payload.bin'))).toEqual(Buffer.from([0, 255, 128, 10]))
    } finally { writeFileSync(join(app, 'src/queue.mjs'), original) }
  })
  it('reports a valid commit outside the selected ref as info, not on that ref', async () => {
    const app = fixture.repos[0]!.path
    const branch = `card/${fixture.cards.T06!.slice(0, 10)}-cache-ttl`
    const sha = git(app, 'rev-parse', branch)
    const result = (await changedCard({}, `Review ${sha}.`)).checks['commit-refs']!
    expect(result).toMatchObject({ status: 'done', result: 'info' })
    expect(result.evidence).toContain(`${sha} app: not on origin/HEAD`)
  })
  it('refuses snapshot output symlinks without changing the linked destination', async () => {
    const out = join(dir, 'symlink-out')
    const target = join(dir, 'protected-file')
    writeFileSync(target, 'keep')
    await writeFacts(facts, out)
    symlinkSync(target, join(out, 'tree'))
    const result = await gatherFacts({ ...options(), out }) as Facts
    expect(result.cards[13]!.checks['path-refs']!.status).toBe('impossible')
    expect(readFileSync(target, 'utf8')).toBe('keep')
    expect(existsSync(join(out, 'tree/app'))).toBe(false)
  })
})

describe('wave facts fixture and snapshot bounds', () => {
  it('accepts a relative fixture directory for external evaluators', () => {
    const relativeDir = relative(process.cwd(), join(dir, 'relative-traps'))
    const built = buildTrapSet(relativeDir) as Fixture
    expect(git(built.repos[0]!.path, 'rev-parse', 'origin/HEAD')).toMatch(/^[a-f0-9]{40}$/)
    expect(existsSync(built.exportFile)).toBe(true)
  })
  it('builds the exact evaluation population with resolvable origin/HEAD', () => {
    expect(exported.candidates).toHaveLength(14)
    expect(exported.others.map((card) => card.id)).toEqual([fixture.cards.T15, fixture.cards.T16])
    expect(new Set(Object.values(fixture.cards)).size).toBe(16)
    for (const card of exported.candidates) {
      expect(card.id).toMatch(/^9000\d{15}$/)
      expect(card.description.split('\n').length).toBeGreaterThanOrEqual(3)
      expect(card.description).not.toMatch(/already done|wrong repo|trap/i)
    }
    for (const repo of fixture.repos) expect(git(repo.path, 'rev-parse', 'origin/HEAD')).toMatch(/^[a-f0-9]{40}$/)
    expect(git(fixture.repos[0]!.path, 'grep', '-l', '-F', '-e', '--preview', 'origin/HEAD', '--')).toBeTruthy()
  })
  it('caps snapshots at twenty files per card and skips files over 200 KB', async () => {
    const repo = join(dir, 'bounded-repo')
    execFileSync('git', ['clone', fixture.repos[0]!.path, repo], { stdio: 'pipe' })
    const names = Array.from({ length: 23 }, (_, n) => `file-${String(n).padStart(2, '0')}.ts`)
    for (const name of names) writeFileSync(join(repo, name), 'export const value = 1\n')
    writeFileSync(join(repo, 'large.ts'), 'x'.repeat(200 * 1024 + 1))
    git(repo, 'add', '.')
    git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'bounded files')
    const file = join(dir, 'bounded.json')
    writeFileSync(file, JSON.stringify({ ...exported, candidates: [{ ...exported.candidates[13], description: ['large.ts', ...names].map((name) => `\`${name}\``).join(' ') }] }))
    const out = join(dir, 'bounded-out')
    const result = await gatherFacts({ ...options(), cardsFile: file, out, repos: [{ name: 'app', path: repo, ref: 'HEAD' }] }) as Facts
    expect(result.cards[0]!.checks['path-refs']!.result).toBe('pass')
    expect(readdirSync(join(out, 'tree/app'))).toHaveLength(20)
    expect(existsSync(join(out, 'tree/app/large.ts'))).toBe(false)
    expect(result.cards[0]!.checks['path-refs']!.evidence.join('\n')).toContain('snapshot skipped (20-file limit)')
  })
})

describe('wave facts overlap intent', () => {
  it('includes shared planned paths even when no repository has created them yet', async () => {
    const file = join(dir, 'planned-overlap.json')
    const candidates = exported.candidates.slice(10, 12).map((card) => ({ ...card, description: 'Create `new/shared.ts`.' }))
    writeFileSync(file, JSON.stringify({ ...exported, candidates }))
    const result = await gatherFacts({ ...options(), cardsFile: file }) as Facts
    expect(result.overlaps).toContainEqual({ path: 'new/shared.ts', repo: 'app', cards: [fixture.cards.T11, fixture.cards.T12] })
  })
})

describe('wave facts operator CLI help', () => {
  it('prints its own usage for help flags and preserves help tokens used as values', async () => {
    for (const flag of ['--help', '-h']) {
      const result = await spawnSync(process.execPath, [...cliArgs, flag], { encoding: 'utf8' })
      expect(result.status).toBe(0)
      expect(result.stdout).toContain('wt-wave-facts')
    }
    for (const flag of ['--out', '--cards', '--cards-file', '--repo', '--board-url', '--board-id', '--now', '--unknown']) {
      const result = await spawnSync(process.execPath, [...cliArgs, flag, '--help'], { encoding: 'utf8' })
      expect(result.status).toBe(2)
    }
  })
  it('reports null and malformed exports as actionable usage errors', async () => {
    const file = join(dir, 'invalid-export.json')
    for (const value of [null, {}, { candidates: [], others: [], board: { lists: [] } }]) {
      writeFileSync(file, JSON.stringify(value))
      const messages: string[] = []
      const code = await runCli(['--out', join(dir, 'invalid-out'), '--cards-file', file], { stderr: (text: string) => messages.push(text) })
      expect(code).toBe(2)
      expect(messages.join('\n')).toContain('--cards-file')
    }
  })
})

describe('wave facts Git configuration independence', () => {
  it('counts symbols correctly when the repository forces colored grep output', async () => {
    const repo = join(dir, 'colored-repo')
    execFileSync('git', ['clone', fixture.repos[0]!.path, repo], { stdio: 'pipe' })
    git(repo, 'config', 'color.grep', 'always')
    const result = await gatherFacts({ ...options(), repos: [{ name: 'app', path: repo, ref: 'HEAD' }] }) as Facts
    expect(result.cards[0]!.checks['symbol-refs']!.evidence.join('\n')).toMatch(/retryBudget app: [1-9]\d* hits/)
  })
})

type Wire = { method: string; id?: number; params?: { name: string; arguments: { cardId?: string; offset?: number; limit?: number; boardId?: string; cardsSummary?: boolean } } }
function fakeBoard(calls: Wire[], unavailable = false) {
  return async (_url: string, init: { body: string }) => {
    const wire = JSON.parse(init.body) as Wire
    calls.push(wire)
    if (unavailable) throw new Error('sealed board offline')
    if (wire.method !== 'tools/call') return { ok: true, text: async () => JSON.stringify({ jsonrpc: '2.0', id: wire.id, result: {} }) }
    const args = wire.params!.arguments
    let value: unknown
    switch (wire.params!.name) {
      case 'get_board': value = { lists: [{ id: 'open', name: 'Backlog' }, { id: 'active', name: 'In Progress' }], labels: [{ id: 'p', name: 'P2' }, { id: 'f', name: 'feature' }, { id: 'e', name: 'effort:S' }] }; break
      case 'get_card': value = { card: { ...exported.candidates[13], id: args.cardId, list: undefined, listId: args.cardId === fixture.cards.T15 ? 'active' : 'open', labels: undefined, cardLabels: ['p', 'f', 'e'].map((labelId) => ({ id: `cl-${labelId}`, cardId: args.cardId, labelId })), commentsTotal: 3, description: `Depends-on: #${fixture.cards.T15}\nDone when: ready.` } }; break
      case 'get_comments': value = { total: 3, comments: [0, 1, 2].slice(args.offset, (args.offset ?? 0) + 2).map((n) => ({ id: `live-${n}`, text: 'Review note', createdAt: clock })) }; break
      default: throw new Error(`sealed unexpected tool ${wire.params!.name}`)
    }
    return { ok: true, text: async () => JSON.stringify({ jsonrpc: '2.0', id: wire.id, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } }) }
  }
}

describe('wave facts live read-only transport', () => {
  it('pages comments and resolves dependency lists with only read calls', async () => {
    const calls: Wire[] = []
    const seal = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network sealed unconditionally'))
    try {
      const live = await gatherFacts({ out: join(dir, 'live'), cards: [fixture.cards.T14], repos: fixture.repos,
        boardUrl: 'https://board.invalid/mcp', boardId: 'fixture-board', now: clock, fetch: fakeBoard(calls) }) as Facts
      expect(live.cards[0]!.commentsRead).toBe(3)
      expect(live.cards[0]!.checks['comments-complete']).toMatchObject({ status: 'done', result: 'pass' })
      expect(live.cards[0]!.checks.labels!.result).toBe('pass')
      expect(live.cards[0]!.checks['depends-on']!.reason).toContain('In Progress')
      expect(calls.filter((c) => c.params?.name === 'get_comments').map((c) => c.params!.arguments.offset)).toEqual([0, 2])
      expect(calls.some((c) => c.params?.name === 'get_card' && c.params.arguments.cardId === fixture.cards.T15)).toBe(true)
      expect(calls.find((c) => c.params?.name === 'get_board')!.params!.arguments).toEqual({ boardId: 'fixture-board', cardsSummary: true })
      expect(calls.filter((c) => c.method === 'tools/call').every((c) => ['get_card', 'get_comments', 'get_board'].includes(c.params!.name))).toBe(true)
      expect(seal).not.toHaveBeenCalled()
    } finally { seal.mockRestore() }
  })
  it('board unreachable: writes partial evidence, exit 4, all board checks impossible', async () => {
    const calls: Wire[] = []
    const seal = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network sealed unconditionally'))
    try {
      const out = join(dir, 'offline')
      expect(await runCli(['--out', out, '--cards', fixture.cards.T14!, '--board-id', 'fixture-board', '--board-url', 'https://board.invalid/mcp'],
        { fetch: fakeBoard(calls, true), stderr: () => {} })).toBe(4)
      const partial = JSON.parse(readFileSync(join(out, 'facts.json'), 'utf8')) as Facts
      for (const name of checks) expect(partial.cards[0]!.checks[name]).toMatchObject({ status: 'impossible', result: null, reason: expect.stringContaining('sealed board offline') })
      expect(seal).not.toHaveBeenCalled()
    } finally { seal.mockRestore() }
  })
})

async function withClosedDependency(description: string) {
  const others = exported.others.map((card) => card.id === fixture.cards.T16 ? { ...card, list: 'Done' } : card)
  const file = join(dir, 'closed-dependency.json')
  writeFileSync(file, JSON.stringify({ ...exported, others, candidates: [{ ...exported.candidates[13], description }] }))
  return (await gatherFacts({ ...options(), cardsFile: file }) as Facts).cards[0]!
}
const unknownId = '9000000000000000999'

describe('wave facts dependency and comment fixes', () => {
  it('depends-on: a partially parsed line fails with the unparseable segment', async () => {
    const result = (await withClosedDependency(`Depends-on: #${fixture.cards.T16}, migration\nDone when: ok.`)).checks['depends-on']!
    expect(result).toMatchObject({ status: 'done', result: 'fail' })
    expect(result.reason).toContain('unparseable segment: migration')
  })
  it('depends-on: an unknown dependency beside a definite unfinished one stays fail and names it', async () => {
    const result = (await changedCard({}, `Depends-on: #${fixture.cards.T15}, #${unknownId}`)).checks['depends-on']!
    expect(result).toMatchObject({ status: 'done', result: 'fail' })
    expect(result.reason).toContain(unknownId)
  })
  it('comments-complete: duplicate exported comments do not count twice', async () => {
    const comment = { id: 'same', createdAt: clock, text: 'twice' }
    const result = (await changedCard({ comments: [comment, comment], commentsTotal: 2 })).checks['comments-complete']!
    expect(result).toMatchObject({ status: 'not_done', result: null, reason: 'read 1 of 2 comments' })
    const bare = { createdAt: clock, text: 'no id' }
    expect((await changedCard({ comments: [bare, bare] as never, commentsTotal: 2 })).checks['comments-complete']!.reason).toBe('read 1 of 2 comments')
  })
  it('dod: a word merely starting with a marker is not a marker', async () => {
    expect((await changedCard({ comments: [] }, 'Dodge the old code.\nDepends-on: none')).checks.dod!.result).toBe('fail')
  })
  it('board-state: an empty list name is impossible', async () => {
    expect((await changedCard({ list: '' })).checks['board-state']).toMatchObject({ status: 'impossible', result: null, reason: 'no list name' })
  })
})

describe('wave facts output hard links', () => {
  it('replaces a hard-linked destination instead of writing through it', async () => {
    const out = join(dir, 'hardlink-out')
    const outside = join(dir, 'outside-file')
    await writeFacts(facts, out)
    writeFileSync(outside, 'outside bytes')
    unlinkSync(join(out, 'facts.json'))
    linkSync(outside, join(out, 'facts.json'))
    await writeFacts(facts, out)
    expect(readFileSync(outside, 'utf8')).toBe('outside bytes')
    expect(JSON.parse(readFileSync(join(out, 'facts.json'), 'utf8')).generatedAt).toBe(clock)
  })
  it('replaces a hard-linked snapshot destination too', async () => {
    const out = join(dir, 'hardlink-snap')
    const outside = join(dir, 'outside-snap')
    await gatherFacts({ ...options(), out })
    writeFileSync(outside, 'outside snapshot')
    unlinkSync(join(out, 'tree/app/src/queue.mjs'))
    linkSync(outside, join(out, 'tree/app/src/queue.mjs'))
    await gatherFacts({ ...options(), out })
    expect(readFileSync(outside, 'utf8')).toBe('outside snapshot')
  })
})

describe('wave facts git isolation', () => {
  it('git(): the child sees no lazy fetch, no terminal prompt and no optional locks', async () => {
    const { git: hostGit } = sandbox.load(join(root, 'plugin/bin/lib/host/wave-facts.mjs')) as { git: (repo: unknown, args: string[]) => string }
    const repo = join(dir, 'env-repo')
    execFileSync('git', ['clone', fixture.repos[0]!.path, repo], { stdio: 'pipe' })
    git(repo, 'config', 'alias.showenv', `!printf '%s\\n' "$GIT_NO_LAZY_FETCH" "$GIT_TERMINAL_PROMPT" "$GIT_OPTIONAL_LOCKS"`)
    expect(hostGit({ name: 'app', path: repo }, ['showenv']).split('\n').slice(0, -1)).toEqual(['1', '0', '0'])
  })
  it('symbol history does not run a textconv helper of the repository', async () => {
    const repo = join(dir, 'textconv-repo')
    const marker = join(dir, 'textconv-marker')
    const script = join(dir, 'textconv.sh')
    execFileSync('git', ['clone', fixture.repos[0]!.path, repo], { stdio: 'pipe' })
    writeFileSync(script, `#!/bin/sh\ntouch ${marker}\ncat "$1"\n`)
    chmodSync(script, 0o755)
    writeFileSync(join(repo, '.git/info/attributes'), '* diff=evil\n')
    git(repo, 'config', 'diff.evil.textconv', script)
    const result = await gatherFacts({ ...options(), repos: [{ name: 'app', path: repo, ref: 'HEAD' }] }) as Facts
    expect(result.cards[0]!.checks['symbol-refs']!.status).toBe('done')
    expect(existsSync(marker)).toBe(false)
  })
})

describe('wave facts inherited git environment and id prefixes', () => {
  const hostModule = join(root, 'plugin/bin/lib/host/wave-facts.mjs')
  it('git(): an inherited GIT_DIR does not redirect reads to another repository', () => {
    const target = join(dir, 'env-target')
    const other = join(dir, 'env-other')
    execFileSync('git', ['clone', fixture.repos[0]!.path, target], { stdio: 'pipe' })
    execFileSync('git', ['init', '-q', other], { stdio: 'pipe' })
    git(other, '-c', 'user.name=t', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'other')
    const hostGit = sandbox.load(hostModule).git as (repo: unknown, args: string[]) => string
    expect(hostGit({ name: 'app', path: target }, ['rev-parse', 'HEAD']).trim()).toBe(git(target, 'rev-parse', 'HEAD'))
    expect((sandbox.calls.at(-2)![2] as { env: Record<string, string> }).env.GIT_DIR).toBeUndefined()
  })
  it('git(): an inherited GIT_TRACE file is not written', () => {
    const trace = join(dir, 'env-trace.log')
    const hostGit = sandbox.load(hostModule).git as (repo: unknown, args: string[]) => string
    hostGit({ name: 'app', path: fixture.repos[0]!.path }, ['rev-parse', 'HEAD'])
    expect((sandbox.calls.at(-1)![2] as { env: Record<string, string> }).env.GIT_TRACE).toBeUndefined()
    expect(existsSync(trace)).toBe(false)
  })
  it('ownership: a branch carrying another full card id with the same ten-digit prefix is not ownership', async () => {
    const repo = join(dir, 'prefix-repo')
    execFileSync('git', ['clone', fixture.repos[0]!.path, repo], { stdio: 'pipe' })
    git(repo, 'branch', 'card/9000000099000000777-other-card')
    const file = join(dir, 'prefix.json')
    writeFileSync(file, JSON.stringify({ ...exported, candidates: [{ ...exported.candidates[13], id: '9000000099000000100' }] }))
    const run = async () => (await gatherFacts({ ...options(), cardsFile: file, repos: [{ name: 'app', path: repo, ref: 'HEAD' }] }) as Facts).cards[0]!.checks.ownership!
    expect(await run()).toMatchObject({ status: 'done', result: 'pass' })
    git(repo, 'branch', 'card/9000000099-own-short-form')
    const owned = await run()
    expect(owned).toMatchObject({ status: 'done', result: 'warn' })
    expect(owned.evidence.join('\n')).toContain('card/9000000099-own-short-form')
    expect(owned.evidence.join('\n')).not.toContain('9000000099000000777')
  })
})

describe('wave facts commit and symbol limits', () => {
  it('commit-refs: an unresolved full sha is impossible when nothing else resolved', async () => {
    const sha = 'a'.repeat(40)
    const result = (await changedCard({}, `Review ${sha}.`)).checks['commit-refs']!
    expect(result).toMatchObject({ status: 'impossible', result: null })
    expect(result.reason).toContain(`unresolved commit ${sha}`)
  })
  it('commit-refs: an unresolved full sha beside a resolved one is listed, not dropped', async () => {
    const sha = 'b'.repeat(40)
    const head = git(fixture.repos[0]!.path, 'rev-parse', 'origin/HEAD')
    const result = (await changedCard({}, `Review ${head} and ${sha}.`)).checks['commit-refs']!
    expect(result.status).toBe('done')
    expect(result.reason).toContain(`unresolved commit ${sha}`)
    expect(result.evidence.join('\n')).toContain(`unresolved commit ${sha}`)
  })
  it('symbol-refs: more than ten symbols is not_done and names the omitted ones', async () => {
    const names = Array.from({ length: 12 }, (_, n) => `symbolName${String(n).padStart(2, '0')}`)
    const result = (await changedCard({}, names.map((name) => `\`${name}\``).join(' '))).checks['symbol-refs']!
    expect(result).toMatchObject({ status: 'not_done', result: null, reason: 'evaluated 10 of 12 symbols' })
    expect(result.evidence.join('\n')).toContain('symbolName11')
  })
})

describe('wave facts shallow repositories', () => {
  it('reports ancestry and symbol history as impossible in a shallow clone', async () => {
    const repo = join(dir, 'shallow-repo')
    execFileSync('git', ['clone', '--depth', '1', `file://${fixture.repos[0]!.path}`, repo], { stdio: 'pipe' })
    const head = git(repo, 'rev-parse', 'HEAD')
    const card = await changedCard({}, `Review ${head} and \`retryBudget\`.`)
    const file = join(dir, 'shallow.json')
    writeFileSync(file, JSON.stringify({ ...exported, candidates: [{ ...exported.candidates[13], description: card ? `Review ${head} and \`retryBudget\`.` : '' }] }))
    const result = await gatherFacts({ ...options(), cardsFile: file, repos: [{ name: 'app', path: repo, ref: 'HEAD' }] }) as Facts
    for (const name of ['commit-refs', 'symbol-refs']) {
      expect(result.cards[0]!.checks[name]).toMatchObject({ status: 'impossible', result: null })
      expect(result.cards[0]!.checks[name]!.reason).toContain('shallow repository')
    }
  })
})
