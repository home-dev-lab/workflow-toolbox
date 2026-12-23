// What the silence judge needs from a transcript record, and nothing else. Transcripts reach hundreds
// of megabytes: the watch reads each one forward, and keeps these notes instead of the records.
import { parseTaskNotification } from './delegate-wake.mjs'

const STOP_TOOLS = new Set(['TaskStop', 'KillShell'])
const AGENT_TOOLS = new Set(['Agent', 'Task'])

const contentOf = (record) => record?.message?.content
const partsOf = (record) => Array.isArray(contentOf(record)) ? contentOf(record) : []

function flatText(value) {
  if (typeof value === 'string') return value
  return Array.isArray(value) ? value.map((part) => typeof part?.text === 'string' ? part.text : '').join('\n') : ''
}

// Text delivered to the agent from outside its own calls. A tool result quoting a notice (an agent
// reading a transcript) is not a delivery.
function deliveredText(record) {
  if (record.type === 'user') return flatText(contentOf(record))
  if (record.type === 'attachment' && record.attachment?.type === 'queued_command') return flatText(record.attachment.prompt)
  return ''
}

const noticedTasks = (text) => (text.match(/<task-notification>[\s\S]*?<\/task-notification>/g) ?? [])
  .map((body) => parseTaskNotification(body)?.taskId)

function callsOf(record) {
  const uses = record.type === 'assistant' ? partsOf(record).filter((part) => part?.type === 'tool_use') : []
  return { calls: uses.map((use) => use.id),
    stopped: uses.filter((use) => STOP_TOOLS.has(use.name)).map((use) => use.input?.task_id ?? use.input?.shell_id),
    agentCalls: uses.filter((use) => AGENT_TOOLS.has(use.name)).map((use) => use.id) }
}

const answersOf = (record) => record.type === 'user'
  ? partsOf(record).filter((part) => part?.type === 'tool_result').map((part) => part.tool_use_id) : []

const endsTurnOf = (record) => record.type === 'assistant' && record.message?.stop_reason === 'end_turn'

function launchedBy(record) {
  const task = record.toolUseResult?.backgroundTaskId
  return typeof task === 'string' ? task : null
}

/** The note of one record, or null for a record that is neither a turn nor a delivery: heartbeats and
 * other bookkeeping, which the host also writes into the transcript of an agent that does nothing. */
export function noteOf(record) {
  const turn = record?.type === 'user' || record?.type === 'assistant'
  const text = record ? deliveredText(record) : ''
  if (!turn && !text) return null
  const { calls, stopped, agentCalls } = callsOf(record)
  const answered = answersOf(record)
  return { at: Date.parse(record.timestamp), turn, acted: record.type === 'assistant' || answered.length > 0, calls, agentCalls,
    endsTurn: endsTurnOf(record), answered, ended: [...noticedTasks(text), ...stopped], launched: launchedBy(record) }
}

/** The agent's background commands with no known end, oldest first. A command started before the
 * current session process died with the previous one; a launch dated in the future proves nothing.
 * The harness names the task both for a command launched in the background and for one it moved there;
 * the second has already run for a while, so its age counts from the call that started it. */
export function openCommands(notes, sessionStartedAt, now) {
  if (!Number.isFinite(sessionStartedAt)) return []
  const ended = new Set(notes.flatMap((note) => note.ended))
  const calledAt = new Map(notes.flatMap((note) => note.calls.map((id) => [id, note.at])))
  return notes.filter((note) => note.launched && !ended.has(note.launched))
    .map((note) => ({ taskId: note.launched, at: calledAt.get(note.answered[0]) ?? note.at }))
    .filter(({ at }) => at >= sessionStartedAt && at <= now).sort((a, b) => a.at - b.at)
}

export const endedItsTurn = (notes) => notes.findLast((note) => note.turn)?.endsTurn === true

/** The same, whatever it received since: a message nobody answered does not make its agent work. */
export const endedItsLastAct = (notes) => notes.findLast((note) => note.acted)?.endsTurn === true

/** True inside an Agent call that has not returned: until it does, the caller can act on nothing. */
export function isBlockedByAgentCall(notes) {
  const open = new Set()
  for (const note of notes) {
    if (note.endsTurn) open.clear()
    note.agentCalls.forEach((id) => open.add(id))
    note.answered.forEach((id) => open.delete(id))
  }
  return open.size > 0
}

const latest = (notes) => notes.reduce((last, note) => note.at > last ? note.at : last, -Infinity)

/** When the agent itself last did something: a reply, or a result of its own call. A message it received
 * and did not answer is not something it did, and a date in the future proves nothing. -Infinity when never. */
export const lastActedAt = (notes, now) => latest(notes.filter((note) => note.acted && note.at <= now))

/** Since when it has been silent: its last act, or, when it never did anything, the first message it got. */
export function silentSince(notes, now) {
  const acted = lastActedAt(notes, now)
  return Number.isFinite(acted) ? acted : notes.find((note) => note.at <= now)?.at ?? null
}

/** The latest date of anything the agent did or received. -Infinity when never. */
export const lastHeardAt = latest

/** True when the agent itself did something during the last `withinMs`. */
export const actedWithin = (notes, withinMs, now) => now - lastActedAt(notes, now) < withinMs
