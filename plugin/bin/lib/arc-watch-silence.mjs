// Whose silence is it? A silent transcript concerns the main session only when nobody closer is
// going to act on it. Two proofs keep a silence out of main's channel:
//   - the agent declared itself not complete and ended its turn while a background command of its own
//     has no known end: that command's end wakes it, so main has nothing to do until then;
//   - the agent was started by another agent that took part in a turn recently, or is asleep in that
//     same way.
// An agent that was just told something, or whose executor lane is at work, gets time to answer
// (`answer-awaited`), but that never hides an overdue command of its own.
// All are judged again at every poll, and none keeps a silence back for more than two hours, however
// many messages the agent receives meanwhile.
// Anything short of a proof wakes main. The harness's `finished` meta flag is no help here: it is
// written at every end of turn, also for an agent asleep on a running command. A command's `timeout`
// is no help either: the harness lets a background command run past it. Nor is the parent's file date:
// the host writes bookkeeping records into the transcript of an agent that does nothing.
import { actedWithin, endedItsLastAct, endedItsTurn, isBlockedByAgentCall, openCommands } from './arc-watch-notes.mjs'

// How long a silence may be kept back, and a background command believed running without news.
export const MAX_WAIT_MS = 2 * 3_600_000

const clean = (text) => String(text).replace(/[\p{Cc}\p{Cf}]/gu, '?').slice(0, 80)
const parentIdOf = (meta) => typeof meta?.parentAgentId === 'string' && meta.parentAgentId.trim() ? meta.parentAgentId : null

function ageText(ms) {
  const minutes = Math.floor(ms / 60_000)
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

// The line that ends a long hold must be enough to act on: which agent, which command, how old.
function overdueText(meta, command, now) {
  const who = [meta?.agentType, meta?.description && `"${meta.description}"`].filter(Boolean).map(clean).join(' ')
  return `${who || 'agent'} waits on its background command ${clean(command.taskId)}, started ${ageText(now - command.at)} ago, no end seen`
}

// The oldest open command decides: a newer one must not hide it. The harness stops the commands of a
// sub-agent run in the foreground when it returns.
function sleepOf(ports, name, now) {
  const meta = ports.readMeta(name)
  if (meta?.requestShape === 'foreground') return null
  const notes = ports.readNotes(name)
  if (!notes || !endedItsLastAct(notes)) return null
  const [oldest] = openCommands(notes, ports.sessionStartedAt, now)
  if (!oldest) return null
  if (now - oldest.at >= MAX_WAIT_MS) return { overdue: overdueText(meta, oldest, now) }
  // A message it received and did not answer should have woken it: its sleep is no longer a proof.
  return endedItsTurn(notes) ? { running: true } : null
}

function isActive(ports, name, now) {
  const notes = ports.readNotes(name)
  return notes !== null && actedWithin(notes, ports.staleMs, now) && !isBlockedByAgentCall(notes)
}

async function judgeParent(ports, { parent, shown, silentFor }, now) {
  const declared = await ports.declaration(parent)
  const sleep = declared === 'open' ? sleepOf(ports, parent, now) : null
  if (!sleep?.running && (declared === 'complete' || !isActive(ports, parent, now))) {
    const why = sleep ? `: ${sleep.overdue}` : ''
    return { suffix: ` (its parent ${shown} is not proven at work${why})` }
  }
  if (silentFor < MAX_WAIT_MS) return { quiet: 'parent-at-work' }
  return { suffix: ` (its parent ${shown} is at work, but this agent has been silent for ${ageText(silentFor)})` }
}

function judgeSpawner(ports, name, { transcripts, now, since }) {
  const meta = ports.readMeta(name)
  const parentId = parentIdOf(meta)
  if (!parentId) return { suffix: meta?.spawnDepth > 1 ? ' (started by an agent, parent unknown)' : '' }
  const parent = ports.siblingOf(name, parentId)
  const shown = `agent-${clean(parentId)}`
  if (!transcripts.has(parent)) return { suffix: ` (parent ${shown} unreadable)` }
  return judgeParent(ports, { parent, shown, silentFor: now - since }, now)
}

/**
 * Judges one silent transcript: `{ quiet: <reason> }`, or `{ suffix }` to append to the line that
 * wakes main. A quiet answer holds for this poll only. `context` is `{ midMission, pending, transcripts, now,
 * since }`: `pending` when an answer is awaited, `since` the last time the agent itself did something.
 *
 * Ports: `sessionStartedAt`, `staleMs`, and, by transcript name, `readMeta`, `readNotes` (null when
 * the transcript cannot be read in full), `isOwnSession`, `siblingOf(name, agentId)`, and
 * `declaration`, which resolves to 'open', 'complete' or null from the agent's own liveness record.
 */
export async function judgeSilence(ports, name, context) {
  // Only this session's process start is known, and only its silences are taken back after a restart:
  // nothing is kept back for another session, or without a session id.
  if (!ports.isOwnSession(name)) return { suffix: '' }
  const own = context.midMission ? sleepOf(ports, name, context.now) : null
  if (own?.running) return { quiet: 'own-command-running' }
  if (own) return { suffix: ` (${own.overdue})` }
  if (context.pending && context.now - context.since < MAX_WAIT_MS) return { quiet: 'answer-awaited' }
  return judgeSpawner(ports, name, context)
}
