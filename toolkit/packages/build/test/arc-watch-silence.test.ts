import { appendTo } from '../../../test-support/captured-output.mjs'
import { describe, expect, it } from 'vitest'
// @ts-expect-error TS7016 -- shipped JavaScript outside the TS project
import { judgeSilence, MAX_WAIT_MS } from '../../../../plugin/bin/lib/arc-watch-silence.mjs'
// @ts-expect-error TS7016 -- shipped JavaScript outside the TS project
import { announceSilence, LOOK_BACK_MS, recentSilences } from '../../../../plugin/bin/lib/arc-watch-holds.mjs'
// @ts-expect-error TS7016 -- shipped JavaScript outside the TS project
import { actedWithin, isBlockedByAgentCall, noteOf, openCommands } from '../../../../plugin/bin/lib/arc-watch-notes.mjs'

type Rec = Record<string, unknown>
type Holds = { get: (name: string) => unknown }
const MIN = 60_000
const T0 = Date.parse('2026-01-01T10:00:00.000Z')
const iso = (minutes: number) => new Date(T0 + minutes * MIN).toISOString()
const SESSION = 'session-1'
const key = (id: string) => `${SESSION}/agent-${id}.jsonl`

const call = (minutes: number, id: string, name: string, input: Rec): Rec => ({ type: 'assistant', timestamp: iso(minutes),
  message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] } })
const result = (minutes: number, id: string, content: string, extra: Rec = {}): Rec => ({ type: 'user', timestamp: iso(minutes),
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] }, ...extra })
const launch = (minutes: number, task: string, timeout?: number): Rec[] => [
  call(minutes, `toolu_${task}`, 'Bash', { command: 'wait', run_in_background: true, ...(timeout ? { timeout } : {}) }),
  result(minutes, `toolu_${task}`, `Command running in background with ID: ${task}. Output is being written to: /tmp/x`,
    { toolUseResult: { backgroundTaskId: task } }),
]
const notice = (task: string) => `<task-notification>\n<task-id>${task}</task-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>`
const told = (minutes: number, content: unknown): Rec => ({ type: 'user', timestamp: iso(minutes), message: { role: 'user', content } })
const endTurn = (minutes: number): Rec => ({ type: 'assistant', timestamp: iso(minutes),
  message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'waiting' }] } })

const MAX_MIN = MAX_WAIT_MS / MIN
const notesOf = (records: Rec[]) => records.map((record) => noteOf(record) as unknown).filter(Boolean)
const openAt = (minute: number, records: Rec[], startedAt: number | null = T0) =>
  (openCommands(notesOf(records), startedAt, T0 + minute * MIN) as { taskId: string; at: number }[])
const open = (records: Rec[], startedAt: number | null = T0) => openAt(60, records, startedAt)

describe('openCommands', () => {
  it('finds a running background command, whatever timeout it asked for', () => {
    expect(open(launch(0, 'bwait1', 5 * MIN))).toEqual([{ taskId: 'bwait1', at: T0 }])
  })
  it('finds a foreground command that the harness moved to the background, as old as its call', () => {
    const records = [call(0, 'toolu_a', 'Bash', { command: 'long' }), result(2, 'toolu_a',
      'Command did not complete within its 120s timeout and was moved to the background (ID: bmoved)',
      { toolUseResult: { backgroundTaskId: 'bmoved' } })]
    expect(open(records)).toEqual([{ taskId: 'bmoved', at: T0 }])
  })
  it('lists them oldest first, without those that ended', () => {
    const records = [...launch(3, 'bsecond'), ...launch(0, 'bfirst')]
    expect(open(records).map((command) => command.taskId)).toEqual(['bfirst', 'bsecond'])
    expect(open([...records, told(4, notice('bfirst'))]).map((command) => command.taskId)).toEqual(['bsecond'])
  })
  it('does not believe a launch dated in the future, or without a date', () => {
    expect(openAt(4, launch(5, 'bwait1'))).toEqual([])
    expect(openAt(5, launch(5, 'bwait1'))).toHaveLength(1)
    expect(open(launch(0, 'bwait1').map((record) => ({ ...record, timestamp: undefined })))).toEqual([])
  })
  it.each([
    ['a delivered notice', told(5, notice('bwait1'))],
    ['a notice with a system preamble in text parts', told(5, [{ type: 'text', text: `[SYSTEM]\n${notice('bwait1')}` }])],
    ['a notice queued into a running turn', { type: 'attachment', timestamp: iso(5), attachment: { type: 'queued_command', prompt: notice('bwait1') } }],
    ['the agent stopping it', call(5, 'toolu_stop', 'TaskStop', { task_id: 'bwait1' })],
    ['the agent stopping it under the older tool name', call(5, 'toolu_stop', 'KillShell', { shell_id: 'bwait1' })],
  ])('is closed by %s', (_label, ending) => {
    expect(open([...launch(0, 'bwait1'), ending as Rec])).toEqual([])
  })
})

describe('openCommands: what closes nothing and what proves nothing', () => {
  it('is not closed by the notice of another command, nor by a tool result quoting its notice', () => {
    const records = [...launch(0, 'bwait1'), told(5, notice('bother')), result(6, 'toolu_read', notice('bwait1'))]
    expect(open(records)).toHaveLength(1)
  })
  it('does not believe a command launched before this session process, or without a known process start', () => {
    expect(open(launch(0, 'bwait1'), T0 + 1)).toEqual([])
    expect(open(launch(0, 'bwait1'), null)).toEqual([])
  })
  it('ignores a foreground command', () => {
    expect(open([call(0, 'toolu_a', 'Bash', { command: 'ls' }), result(0, 'toolu_a', 'ok')])).toEqual([])
  })
})

type Verdict = { quiet?: string; suffix?: string }
type Setup = { metas?: Record<string, Rec>; records?: Record<string, Rec[]>; times: Record<string, number>
  sessionId?: string; complete?: string[]; undeclared?: string[] }
function world({ metas = {}, records = {}, times, sessionId = SESSION, complete = [], undeclared = [] }: Setup) {
  const declared = (name: string) => complete.includes(name) ? 'complete' : 'open'
  const ports = { sessionStartedAt: T0, staleMs: 10 * MIN,
    isOwnSession: (name: string) => name.startsWith(`${sessionId}/`), siblingOf: (_name: string, id: string) => key(id),
    readMeta: (name: string) => metas[name] ?? null, readNotes: (name: string) => records[name] ? notesOf(records[name]) : null,
    declaration: (name: string) => Promise.resolve(undeclared.includes(name) ? null : declared(name)) }
  const transcripts = new Map(Object.entries(times).map(([name, minutes]) => [name, T0 + minutes * MIN]))
  const at = (minutes: number, midMission = false) => ({ transcripts, now: T0 + minutes * MIN, midMission, pending: false })
  const judge = (name: string, context: ReturnType<typeof at>) => judgeSilence(ports, name, { since: transcripts.get(name), ...context }) as Promise<Verdict>
  return { judge, transcripts, at, records }
}
const PILOT = key('pilot1')
const CHILD = key('child1')
const childMeta = { spawnDepth: 2, parentAgentId: 'pilot1' }
const NOT_PROVEN = ' (its parent agent-pilot1 is not proven at work)'
const QUIET = { quiet: 'parent-at-work' }
const asleepPilot = { metas: { [CHILD]: childMeta }, times: { [PILOT]: 1, [CHILD]: 0 },
  records: { [PILOT]: [...launch(0, 'bwait1', 5 * MIN), endTurn(1)] } }

describe('whose silence it is', () => {
  it("wakes main for main's own silent delegate, with the line unchanged", async () => {
    const { judge, at } = world({ metas: { [PILOT]: { spawnDepth: 1 } }, times: { [PILOT]: 0 } })
    expect(await judge(PILOT, at(11))).toEqual({ suffix: '' })
  })
  it('wakes main when the meta file cannot be read', async () => {
    const { judge, at } = world({ times: { [CHILD]: 0 } })
    expect(await judge(CHILD, at(11))).toEqual({ suffix: '' })
  })
  it('stays quiet for the child of a parent that takes part in turns, then wakes main once it has stopped', async () => {
    const { judge, at } = world({ metas: { [CHILD]: childMeta }, times: { [PILOT]: 8, [CHILD]: 0 }, records: { [PILOT]: [endTurn(8)] } })
    expect(await judge(CHILD, at(17))).toEqual(QUIET)
    expect(await judge(CHILD, at(18))).toEqual({ suffix: NOT_PROVEN })
  })
  it('believes an active parent that never wrote a liveness record, not one that declared itself complete', async () => {
    const active = { metas: { [CHILD]: childMeta }, times: { [PILOT]: 11, [CHILD]: 0 }, records: { [PILOT]: [endTurn(11)] } }
    const undeclared = world({ ...active, undeclared: [PILOT] })
    expect(await undeclared.judge(CHILD, undeclared.at(12))).toEqual(QUIET)
    const complete = world({ ...active, complete: [PILOT] })
    expect(await complete.judge(CHILD, complete.at(12))).toEqual({ suffix: NOT_PROVEN })
  })
  it('does not take bookkeeping writes for work: the file date of the parent alone proves nothing', async () => {
    const heartbeat = { type: 'observer-ref', timestamp: iso(19) }
    const { judge, at } = world({ metas: { [CHILD]: childMeta }, times: { [PILOT]: 19, [CHILD]: 0 }, records: { [PILOT]: [endTurn(1), heartbeat] } })
    expect(await judge(CHILD, at(20))).toEqual({ suffix: NOT_PROVEN })
  })
})

describe('a parent inside an Agent call', () => {
  const inCall = [call(1, 'toolu_child', 'Agent', { prompt: 'x' })]
  const at12 = async (records: Rec[]) => {
    const { judge, at } = world({ metas: { [CHILD]: childMeta }, times: { [PILOT]: 11, [CHILD]: 0 }, records: { [PILOT]: records } })
    return judge(CHILD, at(12))
  }
  it('cannot act on its child, however recent its last turn', async () => {
    expect(await at12([...inCall, call(11, 'toolu_other', 'Bash', { command: 'x' })])).toEqual({ suffix: NOT_PROVEN })
  })
  it.each([
    ['the call returned', result(11, 'toolu_child', 'done')],
    ['a later turn ended', endTurn(11)],
  ])('can act again once %s', async (_label, after) => {
    expect(await at12([...inCall, after])).toEqual(QUIET)
  })
})

describe('a child whose parent is silent too', () => {
  it('stays quiet while the parent sleeps on its own running command, past the timeout that command asked for', async () => {
    const { judge, at } = world(asleepPilot)
    expect(await judge(CHILD, at(20))).toEqual(QUIET)
    expect(await judge(CHILD, at(MAX_MIN - 1))).toEqual(QUIET)
    expect(await judge(CHILD, at(MAX_MIN))).toEqual({
      suffix: ' (its parent agent-pilot1 is not proven at work: agent waits on its background command bwait1, started 2 h 0 min ago, no end seen)' })
  })
  it('is not kept back for more than two hours, even by a parent at work', async () => {
    const { judge, at } = world({ ...asleepPilot, records: { [PILOT]: [endTurn(MAX_MIN - 5)] } })
    expect(await judge(CHILD, at(MAX_MIN - 1))).toEqual(QUIET)
    expect(await judge(CHILD, at(MAX_MIN))).toEqual({ suffix: ' (its parent agent-pilot1 is at work, but this agent has been silent for 2 h 0 min)' })
  })
  it('wakes main for the child of a parent that finished and left a command running', async () => {
    const { judge, at } = world({ ...asleepPilot, complete: [PILOT] })
    expect(await judge(CHILD, at(20))).toEqual({ suffix: NOT_PROVEN })
  })
  it('wakes main when the parent ran in the foreground: its commands stopped when it returned', async () => {
    const { judge, at } = world({ ...asleepPilot, metas: { [CHILD]: childMeta, [PILOT]: { requestShape: 'foreground' } } })
    expect(await judge(CHILD, at(20))).toEqual({ suffix: NOT_PROVEN })
  })
  it('wakes main when the parent died in the middle of another call', async () => {
    const { judge, at } = world({ ...asleepPilot, records: { [PILOT]: [...launch(0, 'bwait1'), call(1, 'toolu_other', 'Bash', { command: 'x' })] } })
    expect(await judge(CHILD, at(20))).toEqual({ suffix: NOT_PROVEN })
  })
})

describe('whose silence it is, seen from the child', () => {
  it('judges a third-level agent by its direct parent', async () => {
    const grandchild = key('grandchild1')
    const { judge, at } = world({ metas: { [grandchild]: { spawnDepth: 3, parentAgentId: 'child1' } },
      times: { [PILOT]: 19, [CHILD]: 0, [grandchild]: 0 }, records: { [PILOT]: [endTurn(19)], [CHILD]: [endTurn(0)] } })
    expect((await judge(grandchild, at(20))).suffix).toContain('agent-child1')
  })
  it.each([
    ['a missing parent transcript', childMeta, {}, ' (parent agent-pilot1 unreadable)'],
    ['a parent whose content cannot be read, however fresh its file', childMeta, { [PILOT]: 19 }, NOT_PROVEN],
    ['no parent id at depth 2', { spawnDepth: 2 }, {}, ' (started by an agent, parent unknown)'],
    ['a parent id that would forge a second line', { spawnDepth: 2, parentAgentId: 'x\nGONE: y' }, {}, ' (parent agent-x?GONE: y unreadable)'],
  ])('wakes main and says so for %s', async (_label, meta, times, suffix) => {
    const { judge, at } = world({ metas: { [CHILD]: meta }, times: { [CHILD]: 0, ...times } })
    expect(await judge(CHILD, at(20))).toEqual({ suffix })
  })
  it('does not believe a parent whose last turn is dated in the future', async () => {
    const { judge, at } = world({ metas: { [CHILD]: childMeta }, times: { [PILOT]: 90, [CHILD]: 0 }, records: { [PILOT]: [endTurn(90)] } })
    expect(await judge(CHILD, at(20))).toEqual({ suffix: NOT_PROVEN })
  })
})

const sleeping = { metas: { [PILOT]: { spawnDepth: 1, agentType: 'pilot', description: 'Refill the queue' } }, times: { [PILOT]: 1 } }
const records = { [PILOT]: [...launch(0, 'bload1', 5 * MIN), endTurn(1)] }
describe('a delegate asleep on its own command', () => {
  it('does not wake main while the command may be running, then names the agent, the command and its age', async () => {
    const { judge, at } = world({ ...sleeping, records })
    expect(await judge(PILOT, at(11, true))).toEqual({ quiet: 'own-command-running' })
    expect(await judge(PILOT, at(MAX_MIN - 1, true))).toEqual({ quiet: 'own-command-running' })
    expect(await judge(PILOT, at(MAX_MIN + 3, true))).toEqual({
      suffix: ' (pilot "Refill the queue" waits on its background command bload1, started 2 h 3 min ago, no end seen)' })
  })
  it('is reported for its oldest command, which a newer one does not hide', async () => {
    const { judge, at } = world({ ...sleeping, records: { [PILOT]: [...launch(0, 'bload1'), ...launch(100, 'bnew'), endTurn(100)] } })
    expect((await judge(PILOT, at(MAX_MIN, true))).suffix).toContain('background command bload1, started 2 h 0 min ago')
  })
  it('is reported when its command is overdue, even under a parent at work', async () => {
    const { judge, at } = world({ metas: { [CHILD]: childMeta }, times: { [PILOT]: MAX_MIN, [CHILD]: 100 },
      records: { [CHILD]: [...launch(0, 'bload1'), endTurn(100)], [PILOT]: [endTurn(MAX_MIN)] } })
    expect((await judge(CHILD, at(MAX_MIN, true))).suffix).toContain('background command bload1')
  })
  it('does not blame an old command when it stopped in the middle of a later call', async () => {
    const { judge, at } = world({ metas: { [CHILD]: childMeta }, times: { [PILOT]: MAX_MIN, [CHILD]: 100 },
      records: { [CHILD]: [...launch(0, 'bload1'), call(100, 'toolu_x', 'Bash', { command: 'x' })], [PILOT]: [endTurn(MAX_MIN)] } })
    expect(await judge(CHILD, at(MAX_MIN, true))).toEqual(QUIET)
  })
  it.each([
    ['no command at all', [endTurn(1)]],
    ['a command that already ended', [...launch(0, 'bload1'), told(1, notice('bload1')), endTurn(1)]],
    ['a turn that never ended', [...launch(0, 'bload1'), call(1, 'toolu_x', 'Bash', { command: 'x' })]],
  ])('wakes main with %s', async (_label, own) => {
    const { judge, at } = world({ ...sleeping, records: { [PILOT]: own } })
    expect(await judge(PILOT, at(11, true))).toEqual({ suffix: '' })
  })
  it('is not believed on its command when it never declared an open mission', async () => {
    const { judge, at } = world({ ...sleeping, records })
    expect(await judge(PILOT, at(11, false))).toEqual({ suffix: '' })
  })
  it('proves nothing about another session, whose process start is unknown', async () => {
    const { judge, at } = world({ ...sleeping, records, sessionId: 'session-2' })
    expect(await judge(PILOT, at(11, true))).toEqual({ suffix: '' })
  })
})

describe('an agent that was just told something, or whose lane is at work', () => {
  const pending = (minute: number, midMission = false) => ({ midMission, pending: true, minute })
  it('gets time to answer, within the same two hours', async () => {
    const { judge, at } = world({ times: { [PILOT]: 0 }, records: { [PILOT]: [endTurn(0)] } })
    const judged = async ({ minute, ...rest }: ReturnType<typeof pending>) => judge(PILOT, { ...at(minute), ...rest })
    expect(await judged(pending(MAX_MIN - 1))).toEqual({ quiet: 'answer-awaited' })
    expect(await judged(pending(MAX_MIN))).toEqual({ suffix: '' })
  })
  it('does not hide an overdue command', async () => {
    const { judge, at } = world({ times: { [PILOT]: 100 }, records: { [PILOT]: [...launch(0, 'bload1'), endTurn(100)] } })
    expect((await judge(PILOT, { ...at(MAX_MIN, true), pending: true })).suffix).toContain('background command bload1')
  })
})

describe('poll after poll', () => {
  // The watch's own loop shape, on a clock that is a plain number.
  async function watchMinutes(from: number, to: number, { refusals = 0, setup = asleepPilot as Setup } = {}) {
    const { judge, at } = world(setup)
    const sent: string[] = []
    const journaled: string[] = []
    let refused = 0
    const holds = new Map() as Holds
    const ports = { judge, holds, emit: (line: string) => refused++ < refusals ? false : sent.push(line) > 0,
      journal: appendTo(journaled) }
    let delivered = false
    for (let minute = from; minute <= to && !delivered; minute++) {
      delivered = await announceSilence(ports, CHILD, { line: 'STALE: child1', midMission: false, since: T0 }, at(minute)) as boolean
    }
    return { sent, journaled, held: holds.get(CHILD) }
  }
  const orphanLine = expect.stringContaining('STALE: child1 (its parent agent-pilot1 is not proven at work: ') as string
  it('journals the hold once, sends the line once, then forgets the hold', async () => {
    expect(await watchMinutes(10, MAX_MIN + 60)).toEqual({ sent: [orphanLine], journaled: ['parent-at-work'], held: undefined })
  })
  it('keeps what the channel to main refused, and tries again', async () => {
    expect(await watchMinutes(10, MAX_MIN + 2, { refusals: 2 })).toEqual({ sent: [orphanLine], journaled: ['parent-at-work'], held: undefined })
    expect(await watchMinutes(10, MAX_MIN + 1, { refusals: 2 })).toMatchObject({ sent: [], held: { reason: 'not-delivered', since: T0 } })
  })
})

it('remembers at once that a held agent declared a mission, though the reason stays the same', async () => {
  const { judge, at } = world(asleepPilot)
  const holds = new Map() as Holds
  const journaled: string[] = []
  const ports = { judge, holds, emit: () => true, journal: appendTo(journaled) }
  const announce = (midMission: boolean) => announceSilence(ports, CHILD, { line: 'x', midMission, since: T0 }, at(12)) as Promise<boolean>
  await announce(false)
  await announce(true)
  expect(holds.get(CHILD)).toMatchObject({ midMission: true })
  expect(journaled).toEqual(['parent-at-work'])
})

describe('recentSilences: what a new watch judges again', () => {
  const names = (silent: [string, number][]) => recentSilences(silent).map(([name]: [string, number]) => name) as string[]
  it('counts three hours back from the newest silence, whatever the time is now', () => {
    expect(names([['old', T0 - LOOK_BACK_MS - 1], ['kept', T0 - LOOK_BACK_MS], ['newest', T0]])).toEqual(['kept', 'newest'])
  })
  it('accepts an empty list', () => expect(names([])).toEqual([]))
})

it.each(['Agent', 'Task'])('knows an unanswered %s call', (tool) => {
  const asked = call(1, 'toolu_child', tool, { prompt: 'x' })
  expect(isBlockedByAgentCall(notesOf([asked]))).toBe(true)
  expect(isBlockedByAgentCall(notesOf([asked, result(2, 'toolu_child', 'done')]))).toBe(false)
})

it('keeps a silence back for two hours at most', () => {
  expect(MAX_WAIT_MS).toBe(120 * MIN)
})

describe('actedWithin', () => {
  const recent = (records: Rec[]) => actedWithin(notesOf(records), 10 * MIN, T0 + 20 * MIN) as boolean
  it('counts replies and results of its own calls, not messages it received', () => {
    expect(recent([endTurn(12)])).toBe(true)
    expect(recent([call(5, 'toolu_a', 'Bash', {}), result(12, 'toolu_a', 'ok')])).toBe(true)
    expect(recent([endTurn(1), told(12, 'hello')])).toBe(false)
  })
})
