// A silence kept back is a debt to the main session. These cases try to make the watch forget one:
// bookkeeping writes, another agent's stop, a service outage, a deleted transcript, a restart.
import { fs } from './helpers/arc-watch-memory-program.js'
import * as nodePath from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { about, agent, agentFile, at, calls, CHILD, childOf, childStuck, declare, ended, endTurn, inFolder, launch, message, PILOT, pilotAsleep,
  type Rec, SESSION, sleepingPair, told, useWatchFolder, wakePilotAt, watch, write } from './helpers/arc-watch-memory-program.js'

useWatchFolder(beforeEach, afterEach)

const heartbeat = (id: string, minute: number) => {
  fs.appendFileSync(agentFile(id), `${JSON.stringify({ type: 'observer-ref', timestamp: at(minute).toISOString() })}\n`)
  fs.utimesSync(agentFile(id), at(minute), at(minute))
}
/** Polls every minute from `from`; `events` maps a minute to what happens just before its poll. */
const timeline = (from: number, to: number, events: Record<number, () => void> = {}) =>
  watch({ from, polls: to - from + 1, before: (poll) => { events[from + poll - 1]?.() } })
const every = (step: number, from: number, to: number, action: (minute: number) => void) => {
  const events: Record<number, () => void> = {}
  for (let minute = from; minute <= to; minute += step) events[minute] = () => { action(minute) }
  return events
}
const outage = (fromMinute: number, toMinute: number) => ({ [fromMinute]: () => {
  write(inFolder('config', '.wt-service-degraded.json'), JSON.stringify({ expiresAt: at(toMinute).toISOString() })) } })
const remove = (id: string) => { fs.rmSync(agentFile(id)); fs.rmSync(agentFile(id, 'meta.json')) }
/** Another session folder that cannot be listed: every scan is incomplete while it exists. */
const brokenFolder = () => nodePath.join(nodePath.dirname(nodePath.dirname(nodePath.dirname(agentFile(PILOT)))), 'other-session')
const breakScans = () => { write(nodePath.join(brokenFolder(), 'subagents'), 'not a folder') }
const repairScans = () => { fs.rmSync(brokenFolder(), { recursive: true }) }
const pilotAlone = () => { agent(PILOT, pilotAsleep); declare(PILOT) }
const stopped = (fields: Rec) => { write(inFolder('guard', `${SESSION}.jsonl`), `${JSON.stringify({ t: 'stop', at: at(50).toISOString(), ...fields })}\n`) }
const stopChild = () => { stopped({ agentId: CHILD }) }
const linesAt = (polls: string[][], id: string, from: number) => about(polls, id).flatMap((lines, index) => lines.map(() => index + from))
const OVERDUE = expect.stringContaining('waits on its background command bwait1, started 2 h') as string
const ORPHAN = expect.stringContaining('not proven at work') as string

describe('what must not cancel a silence kept back', () => {
  it('bookkeeping writes, which make the file look fresh', async () => {
    sleepingPair()
    const beats = every(5, 13, 140, (minute) => { heartbeat(CHILD, minute); heartbeat(PILOT, minute) })
    const polls = await timeline(5, 140, beats)
    expect(about(polls, PILOT).flat()).toEqual([OVERDUE])
    expect(about(polls, CHILD).flat()).toEqual([ORPHAN])
  })
  it('a bookkeeping write while no watch was running', async () => {
    pilotAlone()
    await timeline(5, 20)
    heartbeat(PILOT, 30)
    expect(about(await timeline(200, 203), PILOT).flat()).toHaveLength(1)
  })
  it('a liveness record that cannot be read for one poll', async () => {
    pilotAlone()
    const polls = await timeline(5, 125, { 15: () => { write(inFolder('liveness', `${PILOT}.json`), '{') }, 16: () => { declare(PILOT) } })
    expect(about(polls, PILOT).flat()).toEqual([OVERDUE])
  })
  it('a service outage when the line falls due: it is sent once the service is back', async () => {
    pilotAlone()
    const polls = await timeline(5, 140, outage(115, 130))
    expect(linesAt(polls, PILOT, 5)).toEqual([130])
  })
  it('messages that keep coming and are never answered', async () => {
    sleepingPair()
    const received: Rec[] = []
    const messages = every(9, 15, 140, (minute) => {
      received.push(told(minute, 'still there?'))
      agent(PILOT, [...pilotAsleep, ...received])
      agent(CHILD, [...childStuck, ...received], childOf)
    })
    const polls = await timeline(5, 126, messages)
    // Two hours after the command started, and after the last thing the child did itself, at minute 1.
    expect(about(polls, PILOT).flat()).toEqual([OVERDUE])
    expect(linesAt(polls, PILOT, 5)).toEqual([120])
    expect(linesAt(polls, CHILD, 5)).toEqual([121])
  })
})

describe('what must not cancel a silence kept back: a stop record or a missing folder', () => {
  it('a stop record, for an agent that declared itself not complete, also once its declaration cannot be read', async () => {
    sleepingPair()
    const polls = await timeline(5, 40, { 15: () => { declare(CHILD) }, 20: () => { stopChild(); fs.rmSync(inFolder('liveness', `${CHILD}.json`)) }, 25: () => { wakePilotAt(25) } })
    expect(about(polls, CHILD).flat()).toEqual([ORPHAN])
  })
  it('a sessions folder that is missing for a moment when the next watch starts', async () => {
    pilotAlone()
    await timeline(5, 20)
    const sessions = inFolder('config', 'projects')
    fs.renameSync(sessions, inFolder('away'))
    const polls = await timeline(30, 125, { 33: () => { fs.renameSync(inFolder('away'), sessions) } })
    expect(about(polls, PILOT).flat()).toEqual([OVERDUE])
  })
  it('a sessions folder that is missing for a moment while the watch runs', async () => {
    pilotAlone()
    const [sessions, away] = [inFolder('config', 'projects'), inFolder('away')]
    const polls = await timeline(5, 125, { 15: () => { fs.renameSync(sessions, away) }, 17: () => { fs.renameSync(away, sessions) } })
    expect(about(polls, PILOT).flat()).toEqual([OVERDUE])
  })
  it('the stop of another agent of the same type', async () => {
    sleepingPair()
    const other = () => { stopped({ agentId: 'aother00001', name: 'pilot' }) }
    expect(about(await timeline(5, 40, { 15: other, 25: () => { wakePilotAt(25) } }), CHILD).flat()).toEqual([ORPHAN])
  })
  it('the stop of another agent of the same type, before a restart of the watch', async () => {
    sleepingPair()
    await timeline(5, 20)
    stopped({ agentId: 'aother00001', name: 'pilot' })
    expect(about(await timeline(30, 45, { 32: () => { wakePilotAt(32) } }), CHILD).flat()).toEqual([ORPHAN])
  })
})

describe('what must not cancel a silence kept back: a restart that begins on doubtful files', () => {
  it('a restart one minute after a bookkeeping write, which makes the file look fresh', async () => {
    pilotAlone()
    await timeline(5, 20)
    heartbeat(PILOT, 29)
    const polls = await timeline(30, 125, every(5, 33, 125, (minute) => { heartbeat(PILOT, minute) }))
    expect(linesAt(polls, PILOT, 30)).toEqual([120])
  })
  it('a liveness record that cannot be read when the next watch starts', async () => {
    pilotAlone()
    await timeline(5, 20)
    write(inFolder('liveness', `${PILOT}.json`), '{')
    const polls = await timeline(30, 125, { 33: () => { declare(PILOT) } })
    expect(about(polls, PILOT).flat()).toEqual([OVERDUE])
  })
  it('a first scan that does not see the agent, then an outage when it is seen again', async () => {
    agent(PILOT, [told(0, 'go'), endTurn(1)]) // the watch only starts once somebody is there
    agent(CHILD, childStuck)
    breakScans()
    const [transcript, hidden] = [agentFile(CHILD), inFolder('hidden')]
    fs.renameSync(transcript, hidden)
    const polls = await timeline(30, 45, { ...outage(33, 40), 34: () => { fs.renameSync(hidden, transcript); repairScans() } })
    expect(linesAt(polls, CHILD, 30)).toEqual([40])
  })
  it('a message, then a restart, for an agent that never did anything', async () => {
    agent(CHILD, [told(0, 'go')], childOf)
    const busy = (minute: number) => { agent(PILOT, [told(0, 'go'), ...Array.from({ length: minute }, (_, i) => endTurn(i + 1))]) }
    busy(5)
    await timeline(5, 100, { ...every(1, 6, 100, busy), 90: () => { busy(90); agent(CHILD, [told(0, 'go'), told(90, 'still there?')], childOf) } })
    const polls = await timeline(105, 125, every(1, 105, 125, busy))
    expect(linesAt(polls, CHILD, 105)).toEqual([120])
  })
})

describe('what must not cancel a silence kept back: an outage, a night or a lost journal', () => {
  it('a restart of the watch during a service outage', async () => {
    sleepingPair()
    await timeline(5, 20)
    wakePilotAt(22)
    outage(25, 40)[25]!()
    const polls = await timeline(30, 45)
    expect(linesAt(polls, CHILD, 30)).toEqual([40])
  })
  it('the session closed for a night, while other agents write as soon as it is back', async () => {
    sleepingPair()
    await timeline(5, 20)
    agent('aother00001', [told(600, 'go')])
    const polls = await timeline(601, 603)
    expect(about(polls, CHILD).flat()).toHaveLength(1)
    expect(about(polls, PILOT).flat()).toHaveLength(1)
  })
  it('the loss of the skip journal', async () => {
    sleepingPair()
    await timeline(5, 20)
    fs.rmSync(inFolder('skips', `${SESSION}.arc.jsonl`))
    expect(about(await timeline(200, 203), CHILD).flat()).toHaveLength(1)
  })
})

describe('an agent that disappears while its silence is kept back', () => {
  const GONE = [expect.stringContaining('GONE')]
  it('is reported once', async () => {
    pilotAlone()
    await timeline(5, 20)
    expect(about(await timeline(30, 40, { 33: () => { remove(PILOT) } }), PILOT).flat()).toEqual(GONE)
  })
  it('is reported when no complete scan ever saw it', async () => {
    agent('aother00001', [told(4, 'go')])
    breakScans()
    const polls = await timeline(5, 30, { 6: pilotAlone, 20: () => { remove(PILOT); repairScans() } })
    expect(about(polls, PILOT).flat()).toEqual(GONE)
  })
  it('is reported when it was still at work and only partial scans saw it', async () => {
    agent('aother00001', [told(4, 'go')])
    breakScans()
    const polls = await timeline(5, 14, { 6: pilotAlone, 10: () => { remove(PILOT); repairScans() } })
    expect(about(polls, PILOT).flat()).toEqual(GONE)
  })
  it('is reported when it was already silent before this watch, then worked again', async () => {
    agent(PILOT, [told(-40, 'go'), endTurn(-39)])
    const polls = await timeline(0, 30, { 2: () => { agent(PILOT, [told(-40, 'go'), endTurn(-39), ...launch(1, 'bwait1'), endTurn(2)]); declare(PILOT) }, 20: () => { remove(PILOT) } })
    expect(about(polls, PILOT).flat()).toEqual(GONE)
  })
})

describe('an agent waiting for the main session', () => {
  const lines = (polls: string[][], word: string) => polls.flat().filter((line) => line.startsWith(word) && line.includes(PILOT))
  it('is announced as waiting once, then as idle once', async () => {
    agent(PILOT, [told(0, 'go'), endTurn(1)])
    declare(PILOT, { waitingOn: 'spawner' })
    const polls = await timeline(3, 40)
    expect(lines(polls, 'WAITING-ON-SPAWNER')).toHaveLength(1)
    expect(linesAt(polls, PILOT, 3)).toEqual([11])
  })
  it('is announced as waiting at once while its own command runs, and as idle when that proof ends', async () => {
    pilotAlone()
    declare(PILOT, { waitingOn: 'spawner' })
    const polls = await timeline(5, 125)
    expect(lines(polls, 'WAITING-ON-SPAWNER')).toHaveLength(1)
    expect(linesAt(polls, PILOT, 5)).toEqual([120])
  })
  it('is announced as waiting even when the lines repeated by a restart fill the first poll', async () => {
    for (let i = 0; i < 25; i++) agent(`asilent${String(i).padStart(4, '0')}`, childStuck)
    agent(PILOT, [told(15, 'go'), endTurn(16)])
    declare(PILOT, { waitingOn: 'spawner' })
    expect(lines(await timeline(20, 25), 'WAITING-ON-SPAWNER')).toHaveLength(1)
  })
})

describe('a parent that only looks at work', () => {
  it('receives messages and answers none', async () => {
    agent(PILOT, [told(0, 'go'), endTurn(1)])
    agent(CHILD, childStuck, childOf)
    const messages = every(4, 5, 40, (minute) => { agent(PILOT, [told(0, 'go'), endTurn(1), told(minute, 'news')]) })
    expect(about(await timeline(3, 40, messages), CHILD).flat()).toEqual([ORPHAN])
  })
  it('stopped in the middle of writing an Agent call', async () => {
    agent(CHILD, childStuck, childOf)
    agent(PILOT, [told(0, 'go'), calls(9, 'toolu_x')])
    fs.appendFileSync(agentFile(PILOT), JSON.stringify(message(9, 'assistant', [{ type: 'tool_use', id: 'toolu_c', name: 'Agent', input: {} }])))
    fs.utimesSync(agentFile(PILOT), at(9), at(9))
    expect(about(await timeline(5, 13), CHILD).flat()).toEqual([ORPHAN])
  })
})

describe('what does end a silence kept back', () => {
  it('nothing is sent about a pilot that answers a few minutes after its command ended', async () => {
    pilotAlone()
    const polls = await timeline(5, 40, { 30: () => { agent(PILOT, [...pilotAsleep, ended(30, 'bwait1')]) },
      35: () => { agent(PILOT, [...pilotAsleep, ended(30, 'bwait1'), endTurn(35)]); declare(PILOT, { complete: true }) } })
    expect(about(polls, PILOT).flat()).toEqual([])
  })
  it('a pilot that never answers the end of its command is reported', async () => {
    pilotAlone()
    const polls = await timeline(5, 45, { 30: () => { agent(PILOT, [...pilotAsleep, ended(30, 'bwait1')]) } })
    expect(linesAt(polls, PILOT, 5)).toEqual([40])
  })
  it('a pilot that never answers a message is reported, although its command still runs', async () => {
    pilotAlone()
    const polls = await timeline(5, 45, { 20: () => { agent(PILOT, [...pilotAsleep, told(20, 'still there?')]) } })
    expect(linesAt(polls, PILOT, 5)).toEqual([30])
  })
  it('a child whose lane is at work is reported only when the lane stops', async () => {
    sleepingPair()
    const file = inFolder('lane', 'work.txt')
    const laneWrites = (minute: number) => { write(file, 'x'); fs.utimesSync(file, at(minute), at(minute)) }
    const polls = await timeline(5, 50, { 15: () => { declare(CHILD, { waitingOn: 'lane', worktree: inFolder('lane') }) },
      20: () => { wakePilotAt(20) }, ...every(5, 25, 35, laneWrites) })
    expect(linesAt(polls, CHILD, 5)).toEqual([46])
  })
  it('nothing is sent about a child that declared itself complete, once its declaration is cleaned up', async () => {
    sleepingPair()
    const polls = await timeline(5, 45, { 15: () => { heartbeat(CHILD, 15) }, 20: () => { declare(CHILD, { complete: true }) },
      22: () => { fs.rmSync(inFolder('liveness', `${CHILD}.json`)) }, 23: () => { wakePilotAt(23) } })
    expect(about(polls, CHILD).flat()).toEqual([])
  })
  it('nothing is sent about a pilot that declares itself complete', async () => {
    pilotAlone()
    expect(about(await timeline(5, 140, { 60: () => { declare(PILOT, { complete: true }) } }), PILOT).flat()).toEqual([])
  })
  it('nothing is sent about a stuck child that its parent stopped', async () => {
    sleepingPair()
    expect(about(await timeline(5, 140, { 50: stopChild }), CHILD).flat()).toEqual([])
  })
})

describe('one line per silence, also across failures', () => {
  it('sends what the per-poll limit refused after a restart of the watch', async () => {
    for (let i = 0; i < 25; i++) agent(`asilent${String(i).padStart(4, '0')}`, childStuck)
    const silent = (polls: string[][]) => polls.flat().filter((line) => line.includes(`${SESSION}/agent-asilent`)).length
    expect(silent(await timeline(5, 11))).toBe(20)
    // The five it still owes, and the twenty others once more: the new watch does not know which were sent.
    expect(silent(await timeline(20, 40))).toBe(25)
  })
  it('starts a new silence, with a new limit, when the agent worked in between', async () => {
    pilotAlone()
    const again = () => { agent(PILOT, [...pilotAsleep, ended(60, 'bwait1'), ...launch(61, 'bwait2'), endTurn(62)]) }
    const polls = await timeline(5, 185, { 62: again })
    expect(linesAt(polls, PILOT, 5)).toEqual([181])
  })
})

describe('no second line for the same silence', () => {
  it('counts the two hours again for a child that worked in between, under a parent at work', async () => {
    const busy = (minute: number) => { agent(PILOT, Array.from({ length: minute }, (_, i) => endTurn(i + 1))) }
    busy(5)
    agent(CHILD, childStuck, childOf)
    const works = { 60: () => { busy(60); agent(CHILD, [...childStuck, calls(60, 'toolu_d')], childOf) } }
    const polls = await timeline(5, 185, { ...every(1, 6, 185, busy), ...works })
    expect(linesAt(polls, CHILD, 5)).toEqual([180])
  })
  it('does not send a second line for one heartbeat, a full silence later', async () => {
    agent(PILOT, [told(0, 'go'), calls(1, 'toolu_a')])
    expect(about(await timeline(5, 40, { 15: () => { heartbeat(PILOT, 15) } }), PILOT).flat()).toHaveLength(1)
  })
  it('nor when a malformed line makes the transcript unreadable', async () => {
    agent(PILOT, [told(0, 'go'), calls(1, 'toolu_a')])
    fs.appendFileSync(agentFile(PILOT), '{broken\n')
    fs.utimesSync(agentFile(PILOT), at(1), at(1))
    expect(about(await timeline(5, 40, { 15: () => { heartbeat(PILOT, 15) } }), PILOT).flat()).toHaveLength(1)
  })
  it('sends the line of an agent that got stuck again while the watch was judging it', async () => {
    agent(PILOT, [told(0, 'go'), calls(1, 'toolu_a')])
    const again = () => { agent(PILOT, [told(0, 'go'), calls(1, 'toolu_a'), calls(12, 'toolu_b')]) }
    expect(linesAt(await timeline(5, 40, { 12: again }), PILOT, 5)).toEqual([11, 22])
  })
  it('sends the line of an unfinished agent once more after a restart, never at every poll', async () => {
    agent(PILOT, [told(0, 'go'), calls(1, 'toolu_a')])
    expect(about(await timeline(5, 20), PILOT).flat()).toHaveLength(1)
    expect(about(await timeline(30, 60), PILOT).flat()).toHaveLength(1)
  })
  it('does not repeat a line at every poll while the scans are incomplete', async () => {
    agent(PILOT, [told(0, 'go'), calls(1, 'toolu_a')])
    const polls = await timeline(3, 30, { 4: breakScans, 5: () => { agent(PILOT, [told(0, 'go'), calls(5, 'toolu_b')]) } })
    expect(about(polls, PILOT).flat()).toHaveLength(1)
  })
})

describe('what a new watch judges again', () => {
  const armed = async (minute: number) => (await timeline(minute, minute + 3)).flat()
  it('leaves alone an agent that finished, or was stopped', async () => {
    agent(PILOT, [told(0, 'go'), endTurn(1)])
    agent(CHILD, childStuck, childOf)
    stopChild()
    expect((await armed(60)).filter((line) => line.includes(`${SESSION}/`))).toEqual([])
  })
  it('leaves alone a silence older than the last three hours of activity', async () => {
    agent(PILOT, childStuck)
    agent('aother00001', [told(181, 'go'), endTurn(182)])
    expect((await armed(200)).filter((line) => line.includes(PILOT))).toEqual([])
  })
  it('judges again a silence two hours and a half older than the last activity', async () => {
    agent(PILOT, childStuck)
    agent('aother00001', [told(151, 'go'), endTurn(152)])
    expect((await armed(170)).filter((line) => line.includes(PILOT))).toHaveLength(1)
  })
  it('leaves alone an observer', async () => {
    agent(PILOT, childStuck, { isObserver: true })
    expect((await armed(60)).filter((line) => line.includes(PILOT))).toEqual([])
  })
  it('leaves everything alone without a session id', async () => {
    agent(PILOT, childStuck)
    const polls = await watch({ from: 60, polls: 3, session: '' })
    expect(about(polls, PILOT).flat()).toEqual([])
  })
})
