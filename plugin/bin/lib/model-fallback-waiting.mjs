// The agents that stopped (or started) while the parent transcript was only partly read. Whether the
// session had fallen back to their model is not known yet, so each one is kept here with what that
// question needs, and is judged by the first later hook call of the session that reads the parent to
// its end.
//
// If no such call comes, because the session starts and stops no other agent, the warning is never
// given: nothing else runs this code. The file is then removed with the old cache entries, after 14 days.
//
// One file per agent, in the cache directory: two hooks that add at the same moment never overwrite
// each other. At most WAITING_LIMIT agents wait per session; add() answers false for one more, and for
// anything it could not store, so that the caller can say it.
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { cacheFiles } from './host/model-fallback-cache-files.mjs'

export const WAITING_LIMIT = 256
const MAX_AGENT_BYTES = 64 * 1024

const sha256 = (text) => createHash('sha256').update(text).digest('hex')
const isRun = (run) => typeof run?.model === 'string'
const isAgent = (agent) => typeof agent?.name === 'string' && Array.isArray(agent.runs) && agent.runs.every(isRun)

export function waitingAgents(parent, { dir, files = cacheFiles }) {
  const prefix = `${sha256(resolve(parent))}.waiting-`
  const names = () => {
    try { return files.names(dir).filter((name) => name.startsWith(prefix) && name.endsWith('.json')) } catch { return [] }
  }
  function store(kind, { name, requested, runs }) {
    // An agent that stops again replaces its own file: its first run does not change.
    const file = `${prefix}${sha256(JSON.stringify([kind, name, runs[0]?.time ?? null]))}.json`
    const text = JSON.stringify({ name, requested, runs: runs.map(({ model, time }) => ({ model, time })) })
    const waiting = names()
    if (Buffer.byteLength(text) > MAX_AGENT_BYTES || (waiting.length >= WAITING_LIMIT && !waiting.includes(file))) return false
    files.writeAtomic(join(dir, file), text)
    return true
  }
  function read(file) {
    try {
      const agent = JSON.parse(files.read(join(dir, file), MAX_AGENT_BYTES))
      return isAgent(agent) ? [agent] : []
    } catch { return [] }
  }
  return {
    add(kind, agent) { try { return store(kind, agent) } catch { return false } },
    // The agents, and how to forget them. Forget only after their warnings are written: a call cut off in
    // between repeats a warning instead of losing it.
    take() {
      const taken = names()
      const forget = () => { for (const file of taken) try { files.remove(join(dir, file)) } catch { /* judged again by the next call */ } }
      return { agents: taken.flatMap(read), forget }
    },
  }
}
