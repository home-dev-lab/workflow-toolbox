import { join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { lifecycleSandbox } from './helpers/lifecycle-sandbox.js'
import { lifecycleSdkFixture } from './helpers/lifecycle-sdk-fixture.js'

const sandbox = lifecycleSandbox()
type Card = { id: string; title: string; dependencyVerified: boolean }
type Board = { createRoutedCard: (finding: Record<string, unknown>) => Promise<Card>; resolveRoutedCard: (card: Card) => Promise<void> }
const fixtureModule = () => sandbox.load(resolve(import.meta.dirname, '../../../scripts/lib/sdk-parent-wake-fixture-board.mjs'))
const fixtureBoardContract = fixtureModule().fixtureBoardContract
const createFixtureBoard = (root: string) => (fixtureModule().createFixtureBoard as (root: string) => Board)(root)
const loadBoardContract = (value: unknown) => (sandbox.load(resolve(import.meta.dirname, '../../../../plugin/bin/lib/pilot-runner-core.mjs')).loadBoardContract as (value: unknown) => unknown)(value)
const { fs } = sandbox
const readFileSync = (file: string, encoding: string) => String(fs.readFileSync(file, encoding))

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })
const finding = { title: 'Fixture follow-up', l4Reason: 'different subsystem: fixture reporting', risk: 'P1', effort: 'S' }

function fixtureRoot() {
  const root = resolve(fs.mkdtempSync('/fixture/sdk-parent-wake-board-'))
  roots.push(root)
  return root
}

function routedLines(root: string): Array<Record<string, unknown>> {
  return readFileSync(join(root, 'routed-findings.jsonl'), 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line))
}

it('supplies a complete local board contract accepted by the runner', () => {
  expect(loadBoardContract(fixtureBoardContract)).toEqual(expect.objectContaining({ boardId: 'fixture-board', listId: 'fixture-list' }))
})

it('accepts route_finding with the fixture board instead of ending partial without a board contract', async () => {
  const root = fixtureRoot()
  const worktree = join(root, 'worktree')
  fs.mkdirSync(join(worktree, '.lane'), { recursive: true })
  fs.writeFileSync(join(root, '.gitignore'), '.claude/reports/\n')
  const board = createFixtureBoard(root)
  const server = sandbox.createLifecycleServer({ sdk: lifecycleSdkFixture, worktree, archiveRoot: root, route: 'FULL', models: {}, cardId: 'wake-fixture', sessionTag: 'fixture', rules: [],
    boardContract: loadBoardContract(fixtureBoardContract), routeFinding: (args: Record<string, unknown>) => board.createRoutedCard(args),
    resolveRoutedFinding: (card: Card) => board.resolveRoutedCard(card) }) as { instance: { _registeredTools: { route_finding: { handler: (args: unknown) => Promise<{ content: { text: string }[] }> } } }; state: () => { partial: unknown; phase: string } }
  const result = await server.instance._registeredTools.route_finding.handler(finding)
  expect(result.content[0]!.text).toBe('routed card fixture-routed-1 — Fixture follow-up')
  expect(server.state().partial).toBeNull()
  expect(server.state().phase).toBe('discovery')
  expect(JSON.parse(readFileSync(join(worktree, '.lane', 'lifecycle.json'), 'utf8')).routed_cards).toEqual([
    { id: 'fixture-routed-1', title: finding.title, l4Reason: finding.l4Reason, dependencyVerified: true },
  ])
  expect(routedLines(root)).toEqual([expect.objectContaining({ ...finding, id: 'fixture-routed-1', dependencyVerified: true, boardContract: fixtureBoardContract })])
})

it('keeps card ids and append-only receipts local to each board and resolves without board access', async () => {
  const root = fixtureRoot()
  const board = createFixtureBoard(root)
  const first = await board.createRoutedCard(finding)
  const second = await board.createRoutedCard({ ...finding, title: 'Second follow-up' })
  expect(first).toEqual({ id: 'fixture-routed-1', title: finding.title, dependencyVerified: true })
  expect(second).toEqual({ id: 'fixture-routed-2', title: 'Second follow-up', dependencyVerified: true })
  expect(await board.resolveRoutedCard(first)).toBeUndefined()
  expect(routedLines(root)).toEqual([{ ...finding, ...first }, { ...finding, ...second }])
  expect(await createFixtureBoard(fixtureRoot()).createRoutedCard(finding)).toEqual(first)
})
