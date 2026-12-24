// What reaches the main session when agents fall silent, poll after poll and across restarts of the watch.
import { fs } from './helpers/arc-watch-memory-program.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { about, agent, agentFile, at, CHILD, childOf, childStuck, endTurn, PILOT, SESSION, sleepingPair, told, useWatchFolder,
  wakePilotAt, watch, write } from './helpers/arc-watch-memory-program.js'

useWatchFolder(beforeEach, afterEach)

describe('a silence kept back', () => {
  it('stays off the channel while the pilot sleeps on its command, then is sent once', async () => {
    sleepingPair()
    const polls = await watch({ from: 5, polls: 30, every: 5 })
    expect(about(polls.slice(0, 23), PILOT).flat()).toEqual([])
    expect(about(polls.slice(0, 23), CHILD).flat()).toEqual([])
    expect(about(polls, PILOT).flat()).toEqual([expect.stringContaining('waits on its background command bwait1, started 2 h 0 min ago')])
    expect(about(polls, CHILD).flat()).toHaveLength(1)
  })
  it('survives a restart of the watch: still quiet while the proof holds, sent once it fails', async () => {
    sleepingPair()
    await watch({ from: 5, polls: 10 })
    const polls = await watch({ from: 20, polls: 6, before: (poll) => { if (poll === 3) wakePilotAt(22) } })
    expect(about(polls.slice(0, 2), CHILD).flat()).toEqual([])
    expect(about(polls, PILOT).flat()).toEqual([])
    expect(about((await watch({ from: 26, polls: 12 })), CHILD).flat()).toEqual([expect.stringContaining('its parent agent-apilot0001 is not proven at work')])
  })
  it('is sent when its proof expired while no watch was running', async () => {
    sleepingPair()
    await watch({ from: 5, polls: 10 })
    const polls = await watch({ from: 500, polls: 3 })
    expect(about(polls, CHILD).flat()).toHaveLength(1)
    expect(about(polls, PILOT).flat()).toHaveLength(1)
  })
})

describe('when the watch cannot tell', () => {
  it('does not take a heartbeat in the pilot transcript for work', async () => {
    agent(PILOT, [told(0, 'go'), endTurn(1), { type: 'observer-ref', timestamp: at(11).toISOString() }])
    agent(CHILD, childStuck, childOf)
    expect(about(await watch({ from: 5, polls: 10 }), CHILD).flat()).toEqual([expect.stringContaining('not proven at work')])
  })
  it('does not trust a pilot transcript with a malformed line', async () => {
    sleepingPair()
    const text = fs.readFileSync(agentFile(PILOT), 'utf8')
    write(agentFile(PILOT), String(text).replace('\n', '\n{ broken\n'))
    fs.utimesSync(agentFile(PILOT), at(1), at(1))
    expect(about(await watch({ from: 5, polls: 10 }), CHILD).flat()).toEqual([expect.stringContaining('not proven at work')])
  })
})

describe('one line per silence', () => {
  it('sends at the next poll the lines that the per-poll limit refused', async () => {
    for (let i = 0; i < 25; i++) agent(`asilent${String(i).padStart(4, '0')}`, childStuck)
    const polls = await watch({ from: 5, polls: 10 })
    const silent = polls.map((lines) => lines.filter((line) => line.includes(`${SESSION}/agent-asilent`)).length)
    expect(silent.filter(Boolean)).toHaveLength(2)
    expect(silent.reduce((sum, count) => sum + count, 0)).toBe(25)
  })
})
