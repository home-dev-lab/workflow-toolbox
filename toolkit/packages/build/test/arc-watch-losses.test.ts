import { fs, fsp } from './helpers/arc-watch-memory-program.js'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { about, agent, agentFile, at, CHILD, childOf, childStuck, declare, endTurn, inFolder,
  PILOT, pilotAsleep, SESSION, useWatchFolder, watch, write } from './helpers/arc-watch-memory-program.js'

useWatchFolder(beforeEach, afterEach)
const pilot = () => { agent(PILOT, pilotAsleep); declare(PILOT) }
const minutes = (polls: string[][], id: string, from: number) => about(polls, id)
  .flatMap((lines, index) => lines.map(() => index + from))
const broken = () => join(dirname(dirname(dirname(agentFile(PILOT)))), 'other-session')

it('retains a restarted command hold when its declaration is missing for one poll', async () => {
  pilot()
  await watch({ from: 5, polls: 16 })
  fs.rmSync(inFolder('liveness', `${PILOT}.json`))
  const polls = await watch({ from: 30, polls: 96, before: (poll) => { if (poll === 2) declare(PILOT) } })
  expect(minutes(polls, PILOT, 30)).toEqual([120])
  expect(about(polls, PILOT).flat()[0]).toMatch(/^IDLE-MID-MISSION:/)
})

it('retains a restarted command hold when only its first declaration read fails', async () => {
  pilot()
  await watch({ from: 5, polls: 16 })
  let reads = 0
  const readFile = (async (...args: Parameters<typeof fsp.readFile>) => {
    if (String(args[0]) === inFolder('liveness', `${PILOT}.json`) && reads++ === 0) throw new Error('synthetic read failure')
    return fsp.readFile(...args)
  }) as typeof fsp.readFile
  const polls = await watch({ from: 30, polls: 96, readFile })
  expect(minutes(polls, PILOT, 30)).toEqual([120])
})

it('retains a startup child that reappears during an outage after the first complete scan', async () => {
  pilot(); agent(CHILD, childStuck, childOf)
  await watch({ from: 5, polls: 16 })
  agent(PILOT, [endTurn(22)]); fs.rmSync(inFolder('liveness', `${PILOT}.json`))
  write(join(broken(), 'subagents'), 'not a directory')
  fs.renameSync(agentFile(CHILD), inFolder('hidden'))
  const polls = await watch({ from: 30, polls: 16, before: (poll) => {
    if (poll === 3) fs.rmSync(broken(), { recursive: true })
    if (poll === 4) write(inFolder('config', '.wt-service-degraded.json'), JSON.stringify({ expiresAt: at(40).toISOString() }))
    if (poll === 5) fs.renameSync(inFolder('hidden'), agentFile(CHILD))
  } })
  expect(minutes(polls, CHILD, 30)).toEqual([40])
})

it('retries a held GONE refused by the budget without recording it as delivered', async () => {
  for (let i = 0; i < 21; i++) { agent(`await${i}`, pilotAsleep); declare(`await${i}`) }
  const polls = await watch({ from: 5, polls: 20, before: (poll) => {
    if (poll === 10) for (let i = 0; i < 21; i++) fs.rmSync(agentFile(`await${i}`))
  } })
  const gone = polls.map((lines) => lines.filter((line) => line.startsWith('GONE:')))
  expect(gone[9]).toHaveLength(20)
  expect(gone[10]).toHaveLength(1)
  expect(new Set(gone.flat()).size).toBe(21)
})

it('does not hold a foreign session child under its working parent', async () => {
  agent(PILOT, [endTurn(5)])
  agent(CHILD, childStuck, childOf)
  write(agentFile(PILOT).replace(SESSION, 'foreign-session'), '')
  const polls = await watch({ from: 5, polls: 10, session: 'foreign-session', before: (poll) => {
    agent(PILOT, Array.from({ length: poll }, (_, i) => endTurn(i + 5)))
  } })
  expect(minutes(polls, CHILD, 5)).toEqual([11])
  expect(about(polls, CHILD).flat()[0]).toMatch(/^STALE:/)
})

it('keeps a newly visible startup child while the scan remains partial', async () => {
  agent(PILOT, [endTurn(1)])
  write(join(broken(), 'subagents'), 'not a directory')
  const polls = await watch({ from: 30, polls: 16, before: (poll) => {
    if (poll === 2) {
      agent(CHILD, childStuck)
      write(inFolder('config', '.wt-service-degraded.json'), JSON.stringify({ expiresAt: at(40).toISOString() }))
    }
  } })
  expect(minutes(polls, CHILD, 30)).toEqual([40])
})

it('leaves clean finishes silent at restart and emits one dated unfinished silence', async () => {
  agent(PILOT, [endTurn(1)])
  agent(CHILD, childStuck)
  const polls = await watch({ from: 30, polls: 20 })
  expect(about(polls, PILOT).flat()).toEqual([])
  expect(about(polls, CHILD).flat()).toHaveLength(1)
})

it('holds a child under a working parent until two hours of silence', async () => {
  agent(PILOT, [endTurn(5)]); agent(CHILD, childStuck, childOf)
  const polls = await watch({ from: 5, polls: 120, before: (poll) => {
    agent(PILOT, Array.from({ length: poll }, (_, i) => endTurn(i + 5)))
  } })
  expect(minutes(polls, CHILD, 5)).toEqual([121])
})
